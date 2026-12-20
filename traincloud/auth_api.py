"""Session endpoints and authorization dependencies for the control plane."""

import os
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from threading import BoundedSemaphore
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from traincloud import registration
from traincloud.accounts import (
    Account, IdentityTaken, InvalidLink, LOGIN_WINDOW_SECONDS, SESSION_SECONDS,
    LoginThrottled, PortalMismatch,
)


Portal = Literal["admin", "user"]
PortalHeader = Annotated[Portal | None, Header(alias="X-TrainCloud-Portal")]
# Clients without a portal keep their own API session, independent of both web logins.
SESSION_COOKIES = {
    None: "traincloud_session",
    "user": "traincloud_user_session",
    "admin": "traincloud_admin_session",
}
RESEND_COOKIE = "traincloud_resend"
# Limit simultaneous verification and SMTP work independently of login.
REGISTRATION_SLOTS = BoundedSemaphore(4)
router = APIRouter()


class AccountRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Credentials(AccountRequest):
    email: str = Field(max_length=254, json_schema_extra={"format": "email"})
    password: SecretStr


class CreateUser(Credentials):
    username: str = Field(min_length=3, max_length=64)
    password: SecretStr = Field(min_length=9, max_length=128)


@dataclass(frozen=True)
class UserRow(Account):
    created_at: datetime


class Registration(AccountRequest):
    email: str = Field(max_length=254, json_schema_extra={"format": "email"})
    username: str | None = Field(default=None, max_length=64)
    password: SecretStr = Field(min_length=9, max_length=128)
    captcha_token: SecretStr = Field(min_length=1, max_length=2048)


class ResendRegistration(AccountRequest):
    email: str = Field(max_length=254, json_schema_extra={"format": "email"})


class EmailLink(AccountRequest):
    token: str = Field(pattern=r"^[a-zA-Z0-9_-]{43}$", json_schema_extra={"writeOnly": True})


class ProfileUpdate(AccountRequest):
    username: str = Field(min_length=3, max_length=64)


class EmailChange(AccountRequest):
    email: str = Field(max_length=254, json_schema_extra={"format": "email"})
    current_password: SecretStr


class PasswordChange(AccountRequest):
    current_password: SecretStr
    password: SecretStr = Field(min_length=9, max_length=128)


class ChallengeParameters(BaseModel):
    algorithm: str
    cost: int
    keyLength: int
    keyPrefix: str
    nonce: str
    salt: str
    expiresAt: int
    data: dict[str, str]


class RegistrationChallenge(BaseModel):
    parameters: ChallengeParameters
    signature: str


@contextmanager
def account_errors():
    try:
        yield
    except IdentityTaken as error:
        raise HTTPException(409, str(error)) from error
    except InvalidLink as error:
        raise HTTPException(410, "Link expired or invalid") from error
    except registration.ServiceUnavailable as error:
        raise HTTPException(503, "Email or captcha service unavailable") from error
    except LoginThrottled as error:
        raise HTTPException(429, "Too many attempts. Try again shortly.",
                            headers={"Retry-After": str(error.retry_after)}) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


def require_request_header(request: Request):
    if request.headers.get("X-TrainCloud-Request") != "1":
        raise HTTPException(403, "Missing TrainCloud request header")


def current_account(request: Request, portal: PortalHeader = None) -> Account:
    token = request.cookies.get(SESSION_COOKIES[portal], "")
    account = request.app.state.accounts.session_account(token)
    if account is None or (portal is not None and portal != account.role):
        raise HTTPException(401, "Sign in required")
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        require_request_header(request)
    return account


def download_account(request: Request, header: PortalHeader = None, portal: Portal | None = None) -> Account:
    # Native browser downloads cannot set a custom request header.
    if header is not None and portal is not None and header != portal:
        raise HTTPException(400, "Conflicting download portal")
    return current_account(request, header or portal)


SignedIn = Annotated[Account, Depends(current_account)]
DownloadAccount = Annotated[Account, Depends(download_account)]


def admin_account(account: SignedIn) -> Account:
    if account.role != "admin":
        raise HTTPException(403, "Administrator access required")
    return account


Admin = Annotated[Account, Depends(admin_account)]


@router.post("/api/auth/login", dependencies=[Depends(require_request_header)])
def login(credentials: Credentials, request: Request, response: Response,
          portal: PortalHeader = None) -> Account:
    cookie = SESSION_COOKIES[portal]
    try:
        session = request.app.state.accounts.login(credentials.email, credentials.password.get_secret_value(),
                                                   request.cookies.get(cookie, ""), portal=portal)
    except PortalMismatch as error:
        raise HTTPException(403, "Account does not match this portal") from error
    except LoginThrottled as error:
        raise HTTPException(429, "Too many sign-in attempts. Try again shortly.",
                            headers={"Retry-After": str(LOGIN_WINDOW_SECONDS)}) from error
    if session is None:
        raise HTTPException(401, "Invalid email or password")
    account, token = session
    response.set_cookie(cookie, token, max_age=SESSION_SECONDS, path="/api" if portal else "/", httponly=True,
                        secure=os.getenv("AUTH_COOKIE_SECURE", "true") != "false", samesite="strict")
    response.headers["Cache-Control"] = "no-store"
    return account


@router.get("/api/auth/me")
def me(account: SignedIn, response: Response) -> Account:
    response.headers["Cache-Control"] = "no-store"
    return account


@router.post("/api/auth/logout", status_code=204, dependencies=[Depends(require_request_header)])
def logout(request: Request, response: Response, portal: PortalHeader = None):
    cookie = SESSION_COOKIES[portal]
    request.app.state.accounts.logout(request.cookies.get(cookie, ""))
    response.delete_cookie(cookie, path="/api" if portal else "/", httponly=True,
                           secure=os.getenv("AUTH_COOKIE_SECURE", "true") != "false", samesite="strict")
    response.headers["Cache-Control"] = "no-store"


@router.get("/api/admin/users", dependencies=[Depends(admin_account)])
def list_users(request: Request) -> list[UserRow]:
    return request.app.state.accounts.users()


@router.post("/api/admin/users", status_code=201, dependencies=[Depends(admin_account)])
def create_user(credentials: CreateUser, request: Request) -> Account:
    with account_errors():
        return request.app.state.accounts.create(credentials.username, credentials.password.get_secret_value(),
                                                 "user", credentials.email)


@router.get("/api/auth/registration-challenge")
def registration_challenge(response: Response) -> RegistrationChallenge:
    response.headers["Cache-Control"] = "no-store"
    with account_errors():
        return RegistrationChallenge.model_validate(registration.registration_challenge())


@router.post("/api/auth/register", status_code=204, dependencies=[Depends(require_request_header)],
             responses={204: {"headers": {
                 "X-Registration-Expires": {"description": "本次注册的固定截止时间，重发不延期",
                                            "schema": {"type": "string", "format": "date-time"}},
                 "Set-Cookie": {"description": "traincloud_resend，HttpOnly，路径限定 /api/auth/resend",
                                "schema": {"type": "string"}},
             }}})
def register(data: Registration, request: Request, response: Response):
    with account_errors():
        if not REGISTRATION_SLOTS.acquire(blocking=False):
            raise LoginThrottled
        try:
            if not registration.verify_captcha(data.captcha_token.get_secret_value(), request.app.state.database):
                raise HTTPException(400, "Captcha verification failed")
            key, expires = request.app.state.accounts.request_link(
                data.email, data.password.get_secret_value(), username=data.username,
            )
            response.set_cookie(RESEND_COOKIE, key, expires=expires.astimezone(timezone.utc), path="/api/auth/resend", httponly=True,
                                secure=os.getenv("AUTH_COOKIE_SECURE", "true") != "false", samesite="strict")
            response.headers["X-Registration-Expires"] = expires.isoformat()
            response.headers["Cache-Control"] = "no-store"
        finally:
            REGISTRATION_SLOTS.release()


@router.post("/api/auth/resend", status_code=204, dependencies=[Depends(require_request_header)])
def resend(data: ResendRegistration, request: Request):
    with account_errors():
        if not REGISTRATION_SLOTS.acquire(blocking=False):
            raise LoginThrottled
        try:
            request.app.state.accounts.resend(data.email, request.cookies.get(RESEND_COOKIE, ""))
        finally:
            REGISTRATION_SLOTS.release()


@router.post("/api/auth/activate", status_code=201, dependencies=[Depends(require_request_header)])
def activate(data: EmailLink, request: Request, response: Response) -> Account:
    response.headers["Cache-Control"] = "no-store"
    with account_errors():
        return request.app.state.accounts.activate(data.token)


@router.patch("/api/auth/me")
def update_profile(data: ProfileUpdate, request: Request, account: SignedIn) -> Account:
    with account_errors():
        return request.app.state.accounts.rename(account, data.username)


@router.post("/api/auth/password", status_code=204)
def change_password(data: PasswordChange, request: Request, account: SignedIn):
    with account_errors():
        request.app.state.accounts.change_password(account, data.current_password.get_secret_value(),
                                                   data.password.get_secret_value())


@router.post("/api/auth/email", status_code=204)
def change_email(data: EmailChange, request: Request, account: SignedIn):
    with account_errors():
        store = request.app.state.accounts
        store.request_link(data.email, data.current_password.get_secret_value(), account=account)


@router.post("/api/auth/confirm-email", status_code=204, dependencies=[Depends(require_request_header)])
def confirm_email(data: EmailLink, request: Request):
    with account_errors():
        request.app.state.accounts.confirm_email(data.token)
