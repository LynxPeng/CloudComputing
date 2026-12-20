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

from traincloud import registration
from traincloud.registration import normalize_email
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


class PortalMismatch(Exception):
    """Valid credentials for the other web entry point."""


class InvalidLink(Exception):
    pass


class IdentityTaken(ValueError):
    pass


@dataclass(frozen=True)
class Account:
    id: UUID
    username: str
    role: Literal["admin", "user"]
    email: str | None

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


def hash_password(password: str) -> str:
    if not 15 <= len(password) <= 128:
        raise ValueError("Password must contain 15 to 128 characters")
    if not VERIFY_SLOTS.acquire(blocking=False):
        raise LoginThrottled
    try:
        return HASHER.hash(password)
    finally:
        VERIFY_SLOTS.release()


def reserve_identities(connection, email=None, username=None, owner=None):
    # Serialize the short cross-table check and write. No SMTP or hashing under the lock.
    connection.execute("SELECT pg_advisory_xact_lock(804196343)")
    connection.execute("DELETE FROM auth_email_link WHERE expires_at <= clock_timestamp()")
    if email is None and username is None:
        return
    if connection.execute(
        """SELECT 1 FROM app_account WHERE (lower(email) = %s OR username = %s) AND id IS DISTINCT FROM %s
           UNION ALL SELECT 1 FROM auth_email_link WHERE email = %s OR username = %s""",
        (email, username, owner, email, username),
    ).fetchone():
        raise IdentityTaken("Email or username is already in use")


class AccountStore:
    def __init__(self, db: Database):
        self.db = db

    @staticmethod
    def _insert(connection, username, email, password_hash, role):
        row = connection.execute(
            """INSERT INTO app_account (id, username, email, password_hash, role) VALUES (%s, %s, %s, %s, %s)
               ON CONFLICT DO NOTHING RETURNING id, username, email, role""",
            (uuid4(), username, email, password_hash, role),
        ).fetchone()
        if row is None:
            raise IdentityTaken("Email or username is already in use")
        return Account(**row)

    def create(self, username: str, password: str, role: Literal["admin", "user"], email: str) -> Account:
        username, email = normalize_username(username), normalize_email(email)
        password_hash = hash_password(password)
        with self.db.connect() as connection:
            reserve_identities(connection, email, username)
            return self._insert(connection, username, email, password_hash, role)

    def bind_email(self, username: str, email: str) -> Account:
        email = normalize_email(email)
        with self.db.connect() as connection:
            reserve_identities(connection, email=email)
            row = connection.execute(
                """UPDATE app_account SET email = %s WHERE username = %s AND email IS NULL
                   RETURNING id, username, email, role""", (email, normalize_username(username)),
            ).fetchone()
            if not row:
                raise ValueError("Account missing or already has an email")
            return Account(**row)

    def request_link(self, email: str, username: str | None = None, *,
                     account: Account | None = None, current: str = ""):
        email = normalize_email(email)
        account_id = account.id if account else None
        if account:
            password_hash = self.check_password(account, current)
        else:
            username = normalize_username(username) if username and username.strip() else "user_" + secrets.token_hex(8)
        token = secrets.token_urlsafe(32)
        digest = token_digest(token)
        send_id = uuid4()
        recipient = token_digest(email)
        with self.db.connect() as connection:
            reserve_identities(connection, email, username)
            connection.execute("DELETE FROM auth_mail_send WHERE sent_at <= now() - interval '1 hour'")
            if connection.execute(
                """SELECT 1 FROM auth_mail_send WHERE recipient_hash = %s
                   HAVING count(*) >= 5 OR max(sent_at) > now() - interval '1 minute'""", (recipient,),
            ).fetchone():
                raise LoginThrottled
            connection.execute("INSERT INTO auth_mail_send (id, recipient_hash) VALUES (%s, %s)",
                               (send_id, recipient))
            if account:
                if not connection.execute(
                    "SELECT 1 FROM app_account WHERE id = %s AND email = %s AND password_hash = %s FOR UPDATE",
                    (account.id, account.email, password_hash),
                ).fetchone():
                    raise ValueError("Incorrect current password")
                connection.execute("DELETE FROM auth_email_link WHERE account_id = %s", (account_id,))
            connection.execute(
                "INSERT INTO auth_email_link (token_hash, email, username, account_id) VALUES (%s, %s, %s, %s)",
                (digest, email, username, account_id),
            )
        try:
            registration.send_link(email, token, change=account is not None,
                                   admin=bool(account and account.role == "admin"))
        except registration.ServiceUnavailable:
            with self.db.connect() as connection:
                connection.execute("DELETE FROM auth_email_link WHERE token_hash = %s", (digest,))
                connection.execute("DELETE FROM auth_mail_send WHERE id = %s", (send_id,))
            raise

    def activate(self, token: str, password: str) -> Account:
        digest = token_digest(token)
        # Do not spend Argon2 resources on arbitrary public tokens.
        with self.db.connect() as connection:
            if not connection.execute(
                """SELECT 1 FROM auth_email_link WHERE token_hash = %s AND account_id IS NULL
                   AND expires_at > clock_timestamp()""", (digest,),
            ).fetchone():
                raise InvalidLink
        password_hash = hash_password(password)
        with self.db.connect() as connection:
            reserve_identities(connection)
            row = connection.execute(
                """DELETE FROM auth_email_link WHERE token_hash = %s AND account_id IS NULL
                   AND expires_at > clock_timestamp() RETURNING email, username""", (digest,),
            ).fetchone()
            if not row:
                raise InvalidLink
            return self._insert(connection, row["username"], row["email"], password_hash, "user")

    def confirm_email(self, token: str):
        with self.db.connect() as connection:
            reserve_identities(connection)
            row = connection.execute(
                """DELETE FROM auth_email_link WHERE token_hash = %s AND account_id IS NOT NULL
                   AND expires_at > clock_timestamp() RETURNING email, account_id""", (token_digest(token),),
            ).fetchone()
            if not row:
                raise InvalidLink
            connection.execute("UPDATE app_account SET email = %s WHERE id = %s", (row["email"], row["account_id"]))
            connection.execute("DELETE FROM auth_session WHERE account_id = %s", (row["account_id"],))

    def rename(self, account: Account, username: str) -> Account:
        username = normalize_username(username)
        with self.db.connect() as connection:
            reserve_identities(connection, username=username, owner=account.id)
            row = connection.execute(
                """UPDATE app_account SET username = %s WHERE id = %s RETURNING id, username, email, role""",
                (username, account.id),
            ).fetchone()
            return Account(**row)

    def change_password(self, account: Account, current: str, password: str):
        old = self.check_password(account, current)
        password_hash = hash_password(password)
        with self.db.connect() as connection:
            if not connection.execute(
                "UPDATE app_account SET password_hash = %s WHERE id = %s AND password_hash = %s",
                (password_hash, account.id, old),
            ).rowcount:
                raise ValueError("Incorrect current password")
            connection.execute("DELETE FROM auth_email_link WHERE account_id = %s", (account.id,))
            connection.execute("DELETE FROM auth_session WHERE account_id = %s", (account.id,))

    def check_password(self, account: Account, password: str) -> str:
        row = self._verify(account.email, password) if account.email else None
        if not row or row["id"] != account.id:
            raise ValueError("Incorrect current password")
        return row["password_hash"]

    def users(self):
        with self.db.connect() as connection:
            return connection.execute(
                "SELECT id, username, email, role, created_at FROM app_account ORDER BY username"
            ).fetchall()

    def _verify(self, email: str, password: str):
        if not 1 <= len(password) <= 128:
            return None
        with self.db.connect() as connection:
            connection.execute("DELETE FROM auth_login_window WHERE expires_at <= now()")
            window = connection.execute(
                """INSERT INTO auth_login_window (username, attempts, expires_at)
                   VALUES (%s, 1, now() + %s * interval '1 second')
                   ON CONFLICT (username) DO UPDATE SET attempts = auth_login_window.attempts + 1
                   WHERE auth_login_window.attempts < %s
                   RETURNING attempts""", (email, LOGIN_WINDOW_SECONDS, LOGIN_WINDOW_LIMIT),
            ).fetchone()
            if window is None:
                raise LoginThrottled
            row = connection.execute(
                "SELECT id, username, email, role, password_hash FROM app_account WHERE lower(email) = %s", (email,),
            ).fetchone()
        if not VERIFY_SLOTS.acquire(blocking=False):
            raise LoginThrottled
        try:
            HASHER.verify(row["password_hash"] if row else DUMMY_HASH, password)
        except (exceptions.VerificationError, exceptions.InvalidHashError):
            return None
        finally:
            VERIFY_SLOTS.release()
        return row

    def login(self, email: str, password: str, previous_token: str = "", *,
              portal: Literal["admin", "user"] | None = None) -> tuple[Account, str] | None:
        try:
            email = normalize_email(email)
        except ValueError:
            return None
        row = self._verify(email, password)
        if row is None:
            return None

        password_hash = row.pop("password_hash")
        account = Account(**row)
        # Check after password verification and before replacing an existing session.
        if portal is not None and account.role != portal:
            raise PortalMismatch
        token = secrets.token_urlsafe(32)
        with self.db.connect() as connection:
            if not connection.execute(
                "SELECT 1 FROM app_account WHERE id = %s AND email = %s AND password_hash = %s FOR UPDATE",
                (account.id, email, password_hash),
            ).fetchone():
                return None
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
                """SELECT a.id, a.username, a.email, a.role FROM auth_session AS s
                   JOIN app_account AS a ON a.id = s.account_id
                   WHERE s.token_hash = %s AND s.expires_at > now()""", (token_digest(token),),
            ).fetchone()
        return Account(**row) if row else None

    def logout(self, token: str) -> None:
        if TOKEN.fullmatch(token):
            with self.db.connect() as connection:
                connection.execute("DELETE FROM auth_session WHERE token_hash = %s", (token_digest(token),))


def main():
    parser = argparse.ArgumentParser(description="Manage TrainCloud accounts")
    parser.add_argument("command", choices=("create-admin", "bind-email"))
    parser.add_argument("username")
    parser.add_argument("email")
    args = parser.parse_args()
    db = Database(os.environ["DATABASE_URL"])
    db.initialize()
    store = AccountStore(db)
    try:
        if args.command == "bind-email":
            store.bind_email(args.username, args.email)
            print("Bound email to existing account")
            return
        if not os.isatty(0):
            parser.error("Run in a terminal to enter the password without echo")
        password = getpass.getpass("New password: ")
        if password != getpass.getpass("Confirm password: "):
            parser.error("Passwords do not match")
        account = store.create(args.username, password, "admin", args.email)
    except ValueError as error:
        parser.error(str(error))
    print(f"Created administrator {account.username}")


if __name__ == "__main__":
    main()
