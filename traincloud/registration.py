"""Mail delivery and server-side verification for self-service accounts."""

import os
import re
import smtplib
import ssl
import time
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from urllib.parse import urlsplit

from altcha import v2 as altcha

from traincloud.database import Database
from traincloud.hot_cache import cache

CHALLENGE_SECONDS = 120


class ServiceUnavailable(Exception):
    """Never expose delivery or provider diagnostics to the caller."""


def normalize_email(value: str) -> str:
    address = value.strip().lower()
    local, _, domain = address.partition("@")
    labels = domain.split(".")
    if (len(address) > 254 or not re.fullmatch(r"[a-z0-9!#$%&'*+/=?^_\x60{|}~.-]{1,64}", local)
            or local.startswith(".") or local.endswith(".") or ".." in local
            or not re.fullmatch(r"[a-z]{2,63}", labels[-1]) or len(labels) < 2
            or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels)):
        raise ValueError("Invalid email address")
    return address


def public_origin() -> str:
    origin = os.getenv("AUTH_PUBLIC_ORIGIN", "").rstrip("/")
    try:
        url = urlsplit(origin)
        local = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (not url.hostname or url.username is not None or url.path or url.query or url.fragment
                or (url.scheme != "https" and not (local and url.scheme == "http"))):
            raise ServiceUnavailable
        # Validate the port, including for IPv6 origins.
        _ = url.port
    except ValueError as error:
        raise ServiceUnavailable from error
    return origin


def captcha_secret() -> str:
    public_origin()
    secret = os.getenv("ALTCHA_HMAC_KEY", "")
    if len(secret) < 32 or not os.getenv("SMTP_HOST") or not os.getenv("SMTP_FROM"):
        raise ServiceUnavailable
    return secret


def registration_challenge() -> dict:
    return altcha.create_challenge(
        "PBKDF2/SHA-256", 1000, hmac_secret=captcha_secret(),
        expires_at=int(time.time()) + CHALLENGE_SECONDS, data={"action": "register"},
    ).to_dict()


def verify_captcha(token: str, db: Database) -> bool:
    secret = captcha_secret()
    try:
        payload = altcha.Payload.from_base64(token)
        params = payload.challenge.parameters
        if (params.data != {"action": "register"} or type(params.expires_at) is not int
                or params.expires_at <= time.time() or not altcha.verify_solution(payload, secret).verified):
            return False
    except (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
        return False

    replay = cache.key("captcha", params.nonce)
    if cache.get(replay) is True:
        return False
    # The unique constraint also covers cache expiry, eviction and failover.
    with db.connect() as connection:
        connection.execute("DELETE FROM auth_used_captcha WHERE expires_at <= clock_timestamp()")
        used = connection.execute(
            """INSERT INTO auth_used_captcha (nonce, expires_at)
               SELECT %s, to_timestamp(%s) WHERE to_timestamp(%s) > clock_timestamp()
               ON CONFLICT DO NOTHING RETURNING nonce""",
            (params.nonce, params.expires_at, params.expires_at),
        ).fetchone()
    cache.put(replay, True, params.expires_at - time.time())
    return used is not None


def send_link(email: str, token: str, *, change: bool, admin: bool = False,
              deadline: datetime | None = None) -> None:
    origin = public_origin()
    action = "确认更换登录邮箱" if change else "激活账号"
    fragment = "confirm-email" if change else "activate"
    path = "/admin" if admin else "/"
    link = f"{origin}{path}#{fragment}={token}"
    try:
        message = EmailMessage()
        message["From"] = os.environ["SMTP_FROM"]
        message["To"] = email
        message["Subject"] = f"TrainCloud · {action}"
        instruction = "打开链接确认新的登录邮箱" if change else "点击链接激活账号"
        if deadline:
            end = deadline.astimezone(timezone(timedelta(hours=8)))
            notice = f"旧链接已失效。请在 {end:%Y-%m-%d %H:%M:%S}（UTC+8）前点击新链接激活账号"
        else:
            notice = f"请在 30 分钟内{instruction}"
        message.set_content(f"{notice}。若非本人操作，请勿点击。\n\n{link}\n\n链接仅可使用一次。")
        host = os.environ["SMTP_HOST"]
        port = int(os.getenv("SMTP_PORT", "587"))
        client = smtplib.SMTP_SSL if port == 465 else smtplib.SMTP
        context = ssl.create_default_context()
        with client(host, port, timeout=10, **({"context": context} if port == 465 else {})) as smtp:
            if port != 465:
                smtp.starttls(context=context)
            if os.getenv("SMTP_USER"):
                smtp.login(os.environ["SMTP_USER"], os.environ["SMTP_PASSWORD"])
            smtp.send_message(message)
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        raise ServiceUnavailable from error
