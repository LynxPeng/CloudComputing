"""Session endpoints and authorization dependencies for the control plane."""

import os
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, SecretStr

from traincloud.accounts import Account, LOGIN_WINDOW_SECONDS, SESSION_SECONDS, LoginThrottled, UsernameTaken


COOKIE = "traincloud_session"
router = APIRouter()


class Credentials(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str
    password: SecretStr


def require_request_header(request: Request):
    if request.headers.get("X-TrainCloud-Request") != "1":
        raise HTTPException(403, "Missing TrainCloud request header")


def current_account(request: Request) -> Account:
    account = request.app.state.accounts.session_account(request.cookies.get(COOKIE, ""))
    if account is None:
        raise HTTPException(401, "Sign in required")
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        require_request_header(request)
    return account


SignedIn = Annotated[Account, Depends(current_account)]


def admin_account(account: SignedIn) -> Account:
    if account.role != "admin":
        raise HTTPException(403, "Administrator access required")
    return account


Admin = Annotated[Account, Depends(admin_account)]


@router.post("/api/auth/login", dependencies=[Depends(require_request_header)])
def login(credentials: Credentials, request: Request, response: Response) -> Account:
    try:
        session = request.app.state.accounts.login(credentials.username, credentials.password.get_secret_value(),
                                                   request.cookies.get(COOKIE, ""))
    except LoginThrottled as error:
        raise HTTPException(429, "Too many sign-in attempts. Try again shortly.",
                            headers={"Retry-After": str(LOGIN_WINDOW_SECONDS)}) from error
    if session is None:
        raise HTTPException(401, "Invalid username or password")
    account, token = session
    response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, path="/", httponly=True,
                        secure=os.getenv("AUTH_COOKIE_SECURE", "true") != "false", samesite="strict")
    response.headers["Cache-Control"] = "no-store"
    return account


@router.get("/api/auth/me")
def me(account: SignedIn, response: Response) -> Account:
    response.headers["Cache-Control"] = "no-store"
    return account


@router.post("/api/auth/logout", status_code=204, dependencies=[Depends(require_request_header)])
def logout(request: Request, response: Response):
    request.app.state.accounts.logout(request.cookies.get(COOKIE, ""))
    response.delete_cookie(COOKIE, path="/", httponly=True,
                           secure=os.getenv("AUTH_COOKIE_SECURE", "true") != "false", samesite="strict")
    response.headers["Cache-Control"] = "no-store"


@router.get("/api/admin/users", dependencies=[Depends(admin_account)])
def list_users(request: Request):
    return request.app.state.accounts.users()


@router.post("/api/admin/users", status_code=201, dependencies=[Depends(admin_account)])
def create_user(credentials: Credentials, request: Request) -> Account:
    try:
        return request.app.state.accounts.create(credentials.username, credentials.password.get_secret_value(), "user")
    except UsernameTaken as error:
        raise HTTPException(409, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
