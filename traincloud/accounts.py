"""Account credentials and revocable sessions stored in PostgreSQL."""

import argparse
import getpass
import hashlib
import os
import re
import secrets
from dataclasses import dataclass
from threading import BoundedSemaphore
from typing import Literal
from uuid import UUID, uuid4

from argon2 import PasswordHasher, exceptions

from traincloud.database import Database


SESSION_SECONDS = 8 * 60 * 60
LOGIN_WINDOW_SECONDS = 60
LOGIN_WINDOW_LIMIT = 8
USERNAME = re.compile(r"[a-z0-9][a-z0-9_.-]{2,63}")
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
HASHER = PasswordHasher()
DUMMY_HASH = HASHER.hash(secrets.token_urlsafe(32))
VERIFY_SLOTS = BoundedSemaphore(2)


class LoginThrottled(Exception):
    pass


class UsernameTaken(ValueError):
    pass


@dataclass(frozen=True)
class Account:
    id: UUID
    username: str
    role: Literal["admin", "user"]

    @property
    def owner_scope(self) -> UUID | None:
        return None if self.role == "admin" else self.id


def normalize_username(value: str) -> str:
    username = value.strip().lower()
    if not USERNAME.fullmatch(username):
        raise ValueError("Username must contain 3 to 64 letters, digits or ._- characters")
    return username


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("ascii")).hexdigest()


class AccountStore:
    def __init__(self, db: Database):
        self.db = db

    def create(self, username: str, password: str, role: Literal["admin", "user"]) -> Account:
        username = normalize_username(username)
        if not 15 <= len(password) <= 128:
            raise ValueError("Password must contain 15 to 128 characters")
        password_hash = HASHER.hash(password)
        with self.db.connect() as connection:
            row = connection.execute(
                """INSERT INTO app_account (id, username, password_hash, role) VALUES (%s, %s, %s, %s)
                   ON CONFLICT (username) DO NOTHING RETURNING id, username, role""",
                (uuid4(), username, password_hash, role),
            ).fetchone()
        if row is None:
            raise UsernameTaken("Username is already in use")
        return Account(**row)

    def users(self):
        with self.db.connect() as connection:
            return connection.execute(
                "SELECT id, username, role, created_at FROM app_account ORDER BY username"
            ).fetchall()

    def login(self, username: str, password: str, previous_token: str = "") -> tuple[Account, str] | None:
        try:
            username = normalize_username(username)
        except ValueError:
            return None
        if not 1 <= len(password) <= 128:
            return None
        if not VERIFY_SLOTS.acquire(blocking=False):
            raise LoginThrottled
        try:
            return self._verify(username, password, previous_token)
        finally:
            VERIFY_SLOTS.release()

    def _verify(self, username: str, password: str, previous_token: str) -> tuple[Account, str] | None:
        with self.db.connect() as connection:
            connection.execute("DELETE FROM auth_login_window WHERE expires_at <= now()")
            window = connection.execute(
                """INSERT INTO auth_login_window (username, attempts, expires_at)
                   VALUES (%s, 1, now() + %s * interval '1 second')
                   ON CONFLICT (username) DO UPDATE SET attempts = auth_login_window.attempts + 1
                   WHERE auth_login_window.attempts < %s
                   RETURNING attempts""", (username, LOGIN_WINDOW_SECONDS, LOGIN_WINDOW_LIMIT),
            ).fetchone()
            if window is None:
                raise LoginThrottled
            row = connection.execute(
                "SELECT id, username, role, password_hash FROM app_account WHERE username = %s", (username,),
            ).fetchone()

        try:
            HASHER.verify(row["password_hash"] if row else DUMMY_HASH, password)
        except (exceptions.VerificationError, exceptions.InvalidHashError):
            return None
        if row is None:
            return None

        password_hash = row.pop("password_hash")
        account = Account(**row)
        token = secrets.token_urlsafe(32)
        with self.db.connect() as connection:
            if HASHER.check_needs_rehash(password_hash):
                connection.execute("UPDATE app_account SET password_hash = %s WHERE id = %s AND password_hash = %s",
                                   (HASHER.hash(password), account.id, password_hash))
            connection.execute("DELETE FROM auth_session WHERE expires_at <= now()")
            if TOKEN.fullmatch(previous_token):
                connection.execute("DELETE FROM auth_session WHERE token_hash = %s", (token_digest(previous_token),))
            connection.execute(
                """INSERT INTO auth_session (token_hash, account_id, expires_at)
                   VALUES (%s, %s, now() + %s * interval '1 second')""",
                (token_digest(token), account.id, SESSION_SECONDS),
            )
        return account, token

    def session_account(self, token: str) -> Account | None:
        if not TOKEN.fullmatch(token):
            return None
        with self.db.connect() as connection:
            row = connection.execute(
                """SELECT a.id, a.username, a.role FROM auth_session AS s
                   JOIN app_account AS a ON a.id = s.account_id
                   WHERE s.token_hash = %s AND s.expires_at > now()""", (token_digest(token),),
            ).fetchone()
        return Account(**row) if row else None

    def logout(self, token: str) -> None:
        if TOKEN.fullmatch(token):
            with self.db.connect() as connection:
                connection.execute("DELETE FROM auth_session WHERE token_hash = %s", (token_digest(token),))


def main():
    parser = argparse.ArgumentParser(description="Create a TrainCloud administrator")
    parser.add_argument("command", choices=("create-admin",))
    parser.add_argument("username")
    args = parser.parse_args()
    if not os.isatty(0):
        parser.error("Run in a terminal to enter the password without echo")
    password = getpass.getpass("New password: ")
    if password != getpass.getpass("Confirm password: "):
        parser.error("Passwords do not match")
    db = Database(os.environ["DATABASE_URL"])
    db.initialize()
    try:
        account = AccountStore(db).create(args.username, password, "admin")
    except ValueError as error:
        parser.error(str(error))
    print(f"Created administrator {account.username}")


if __name__ == "__main__":
    main()
