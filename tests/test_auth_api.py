import os
import re
import secrets
import smtplib
import ssl
import unittest
from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

from altcha import v2 as altcha
import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from traincloud.api import app


TEST_DSN = os.getenv("TRAINCLOUD_TEST_DATABASE_URL")
HEADERS = {"X-TrainCloud-Request": "1"}
PASSWORD = "a test account password only"


@unittest.skipUnless(TEST_DSN, "Requires a PostgreSQL test database")
class AuthApiTests(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient

        artifacts = self.enterContext(TemporaryDirectory())
        schema = "auth_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        self.addCleanup(self.drop_schema, schema)
        dsn = make_conninfo(TEST_DSN, options=f"-c search_path={schema}")
        self.legacy_pipeline = uuid4()
        with psycopg.connect(dsn) as connection:
            connection.execute("CREATE TABLE pipeline (id UUID PRIMARY KEY, name TEXT NOT NULL, "
                               "created_at TIMESTAMPTZ NOT NULL DEFAULT now())")
            connection.execute("INSERT INTO pipeline (id, name) VALUES (%s, 'legacy')", (self.legacy_pipeline,))
        self.enterContext(patch.dict(os.environ, {"DATABASE_URL": dsn, "ARTIFACT_ROOT": artifacts,
                                                  "AUTH_COOKIE_SECURE": "false", "ALLOW_PYTHON_REWARDS": "true"}))
        self.client = self.enterContext(TestClient(app, headers=HEADERS))

    @staticmethod
    def drop_schema(schema):
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))

    def bootstrap(self):
        from traincloud.accounts import AccountStore

        return AccountStore(app.state.database).create("admin", PASSWORD, "admin", "admin@example.org")

    def login(self, username):
        response = self.client.post("/api/auth/login", json={"email": username + "@example.org", "password": PASSWORD})
        self.assertEqual(response.status_code, 200, response.text)
        return response

    def create_user(self, username, headers=None):
        response = self.client.post("/api/admin/users", headers=headers, json={"username": username, "email": username + "@example.org", "password": PASSWORD})
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json()["role"], "user")
        return response.json()

    def signup(self, email="New@Example.org", **fields):
        return self.client.post("/api/auth/register", json={"email": email, "captcha_token": "proof", "password": PASSWORD, **fields})

    def test_registration_smtp_ssl_and_activation_from_message(self):
        config = {
            "ALTCHA_HMAC_KEY": secrets.token_urlsafe(32), "AUTH_PUBLIC_ORIGIN": "https://test.example.org",
            "SMTP_HOST": "mail.example.org", "SMTP_PORT": "465", "SMTP_FROM": "sender@example.org",
            "SMTP_USER": "sender@example.org", "SMTP_PASSWORD": secrets.token_urlsafe(16),
        }

        def register():
            data = self.client.get("/api/auth/registration-challenge").json()
            challenge = altcha.Challenge.from_dict(data)
            proof = altcha.Payload(challenge, altcha.solve_challenge(challenge)).to_base64()
            return self.signup(captcha_token=proof, username="New_User")

        with patch.dict(os.environ, config), patch("traincloud.registration.smtplib.SMTP_SSL") as smtp, \
                patch("traincloud.registration.smtplib.SMTP") as plain:
            transport = smtp.return_value.__enter__.return_value
            transport.login.side_effect = smtplib.SMTPAuthenticationError(535, b"test-provider-rejection")
            denied = register()
            self.assertEqual(denied.status_code, 503)
            self.assertNotIn("test-provider-rejection", denied.text)
            self.assertNotIn(config["SMTP_PASSWORD"], denied.text)
            transport.send_message.assert_not_called()

            transport.login.side_effect = None
            result = register()
            self.assertEqual(result.status_code, 204)
            self.assertFalse(result.content)
            self.assertNotIn("traincloud_session", result.cookies)
            self.assertIn("traincloud_resend", result.cookies)
            self.assertIn("HttpOnly", result.headers["set-cookie"])
            self.assertIn("SameSite=strict", result.headers["set-cookie"])
            plain.assert_not_called()
            self.assertEqual(smtp.call_args.args, (config["SMTP_HOST"], 465))
            context = smtp.call_args.kwargs["context"]
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            transport.login.assert_called_with(config["SMTP_USER"], config["SMTP_PASSWORD"])
            transport.send_message.assert_called_once()
            message = transport.send_message.call_args.args[0]
            self.assertNotIn(PASSWORD, message.get_content())
            self.assertEqual(message["To"], "new@example.org")
            self.assertEqual(message["From"], config["SMTP_FROM"])
            link, = re.findall(r"https://\S+", message.get_content())
            url = urlsplit(link)
            self.assertEqual((url.netloc, url.path, url.query), ("test.example.org", "/", ""))
            self.assertRegex(url.fragment, r"^activate=[A-Za-z0-9_-]{43}$")
            token = url.fragment.split("=")[1]
            body = {"token": token}
            created = self.client.post("/api/auth/activate", json=body)
            self.assertEqual(created.status_code, 201)
            self.assertNotIn(token, created.text)
            self.assertEqual(created.json()["username"], "new_user")
            self.assertEqual(self.login("new").json()["id"], created.json()["id"])

    def test_registration_write_header_and_missing_configuration(self):
        with patch.dict(os.environ, {"ALTCHA_HMAC_KEY": ""}):
            self.assertEqual(self.client.get("/api/auth/registration-challenge").status_code, 503)
            self.assertEqual(self.signup().status_code, 503)
        self.client.headers.pop("X-TrainCloud-Request")
        self.assertEqual(self.signup().status_code, 403)
        token = secrets.token_urlsafe(32)
        for action, data in (("activate", {"token": token}), ("confirm-email", {"token": token})):
            result = self.client.post("/api/auth/" + action, json=data)
            self.assertEqual(result.status_code, 403)
            self.assertNotIn(token, result.text)

    def test_rejected_profile_writes_keep_credentials_and_session(self):
        self.bootstrap()
        writes = [
            ("PATCH", "/api/auth/me", {"username": "renamed"}),
            ("POST", "/api/auth/email", {"current_password": PASSWORD, "email": "new@example.org"}),
            ("POST", "/api/auth/password", {"current_password": PASSWORD, "password": PASSWORD + " new"}),
        ]
        with patch("traincloud.registration.send_link") as send:
            for method, path, body in writes:
                self.assertEqual(self.client.request(method, path, json=body).status_code, 401)
            original = self.login("admin").json()
            for method, path, body in writes:
                denied = self.client.request(method, path, json=body, headers={"X-TrainCloud-Request": "0"})
                self.assertEqual(denied.status_code, 403)
                self.assertNotIn(PASSWORD, denied.text)
            for method, path, body in writes[1:]:
                rejected = self.client.request(method, path, json={**body, "current_password": "incorrect"})
                self.assertEqual(rejected.status_code, 422)
                self.assertNotIn(PASSWORD, rejected.text)
            too_short = self.client.post("/api/auth/password", json={"current_password": PASSWORD, "password": "x"})
            self.assertEqual(too_short.status_code, 422)
            self.assertNotIn(PASSWORD, too_short.text)
            send.assert_not_called()
            self.assertEqual(self.client.get("/api/auth/me").json(), original)
            self.assertEqual(self.login("admin").json(), original)

    def test_altcha_proof_consumed_across_recipients(self):
        config = {"ALTCHA_HMAC_KEY": secrets.token_urlsafe(32), "AUTH_PUBLIC_ORIGIN": "https://test.example.org",
                  "SMTP_HOST": "smtp.example.org", "SMTP_FROM": "sender@example.org"}
        endpoint = "/api/auth/registration-challenge"
        with patch.dict(os.environ, config), patch("traincloud.registration.send_link") as send:
            response = self.client.get(endpoint)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            challenge = altcha.Challenge.from_dict(response.json())
            proof = altcha.Payload(challenge, altcha.solve_challenge(challenge)).to_base64()
            self.assertEqual(self.signup(captcha_token="not-a-proof").status_code, 400)
            self.assertEqual(self.signup(captcha_token=proof).status_code, 204)
            self.assertEqual(self.signup("another@example.org", captcha_token=proof).status_code, 400)
            send.assert_called_once()

    def resend(self, email="new@example.org"):
        return self.client.post("/api/auth/resend", json={"email": email})

    def allow_resend(self):
        with app.state.database.connect() as connection:
            connection.execute("UPDATE auth_mail_send SET sent_at = sent_at - interval '61 seconds'")

    def test_resend_rotates_link_only_after_delivery_and_keeps_deadline(self):
        from traincloud.registration import ServiceUnavailable

        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.resend().status_code, 410)
            self.assertEqual(self.signup(username="chosen").status_code, 204)
            original = send.call_args.args[1]
            with app.state.database.connect() as connection:
                before = connection.execute("SELECT * FROM auth_email_link").fetchone()
            self.assertNotIn(self.client.cookies["traincloud_resend"], str(before))
            self.assertEqual(self.resend("other@example.org").status_code, 410)
            self.assertEqual(self.client.post("/api/auth/resend", headers={"X-TrainCloud-Request": "0"},
                                              json={"email": "new@example.org"}).status_code, 403)
            denied = self.resend()
            self.assertEqual(denied.status_code, 429)
            self.assertTrue(0 < int(denied.headers["Retry-After"]) <= 60)
            send.assert_called_once()
            self.allow_resend()
            send.side_effect = ServiceUnavailable
            self.assertEqual(self.resend().status_code, 503)
            with app.state.database.connect() as connection:
                self.assertEqual(connection.execute("SELECT * FROM auth_email_link").fetchone(), before)
                self.assertEqual(connection.execute("SELECT count(*) AS n FROM auth_mail_send").fetchone()["n"], 1)
            send.side_effect = None
            self.assertEqual(self.resend("New@EXAMPLE.org").status_code, 204)
            latest = send.call_args.args[1]
            self.assertNotEqual(original, latest)
            self.assertEqual(self.resend().status_code, 429)
            with app.state.database.connect() as connection:
                after = connection.execute("SELECT * FROM auth_email_link").fetchone()
                for field in ("username", "email", "password_hash", "expires_at"):
                    self.assertEqual(before[field], after[field])
            self.assertEqual(self.client.post("/api/auth/activate", json={"token": original}).status_code, 410)
            result = self.client.post("/api/auth/activate", json={"token": latest})
            self.assertEqual(result.status_code, 201)
            self.assertEqual(self.login("new").json()["username"], "chosen")
            self.assertEqual(self.resend().status_code, 410)

    def test_resend_single_winner_expiry_and_hourly_limit(self):
        from traincloud.accounts import LoginThrottled

        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.signup().status_code, 204)
            secret = self.client.cookies["traincloud_resend"]
            self.allow_resend()
            def attempt():
                try:
                    app.state.accounts.resend("new@example.org", secret)
                    return True
                except LoginThrottled:
                    return False
            with ThreadPoolExecutor(max_workers=2) as pool:
                self.assertCountEqual(list(pool.map(lambda _: attempt(), range(2))), [True, False])
            self.assertEqual(send.call_count, 2)
            for _ in range(3):
                self.allow_resend()
                self.assertEqual(self.resend().status_code, 204)
            self.allow_resend()
            limited = self.resend()
            self.assertEqual(limited.status_code, 429)
            self.assertGreater(int(limited.headers["Retry-After"]), 60)
            with app.state.database.connect() as connection:
                connection.execute("UPDATE auth_email_link SET expires_at = now()")
            self.assertEqual(self.resend().status_code, 410)
            self.assertEqual(send.call_count, 5)

    def test_new_password_length_bounds(self):
        short, minimum = "a" * 8, "a" * 9
        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.signup(password=short).status_code, 422)
            send.assert_not_called()
            self.assertEqual(self.signup(password=minimum).status_code, 204)
            token = send.call_args.args[1]
            self.assertEqual(self.client.post("/api/auth/activate", json={"token": token}).status_code, 201)
        self.bootstrap()
        self.login("admin")
        user = {"username": "member", "email": "member@example.org"}
        for value, code in [(short, 422), (minimum, 201)]:
            self.assertEqual(self.client.post("/api/admin/users", json={**user, "password": value}).status_code, code)
        self.client.post("/api/auth/logout")
        login = {"email": "new@example.org", "password": minimum}
        self.assertEqual(self.client.post("/api/auth/login", json=login).status_code, 200)
        for value, code in [(short, 422), ("x" * 129, 422), ("y" * 9, 204)]:
            change = {"current_password": minimum, "password": value}
            self.assertEqual(self.client.post("/api/auth/password", json=change).status_code, code)

    def test_registration_mail_budget(self):
        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.signup().status_code, 204)
            with app.state.database.connect() as connection:
                connection.execute("DELETE FROM auth_email_link")
            self.assertEqual(self.signup().status_code, 429)
            for attempt in range(2, 7):
                with app.state.database.connect() as connection:
                    connection.execute("DELETE FROM auth_email_link")
                    connection.execute("UPDATE auth_mail_send SET sent_at = sent_at - interval '61 seconds'")
                self.assertEqual(self.signup().status_code, 204 if attempt <= 5 else 429)
            self.assertEqual(send.call_count, 5)

    def test_registration_failure_paths_do_not_reserve_an_identity(self):
        from traincloud.registration import ServiceUnavailable

        with patch("traincloud.registration.verify_captcha", return_value=False), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.signup().status_code, 400)
            send.assert_not_called()
        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link", side_effect=ServiceUnavailable) as send:
            for email in ("invalid", "wrong@a..org", "a@example.org\r\nBcc:b@example.org", "a..b@a.org"):
                self.assertEqual(self.signup(email).status_code, 422)
            self.assertEqual(self.signup(role="admin").status_code, 422)
            self.assertEqual(self.signup(password="short").status_code, 422)
            self.assertEqual(self.signup(password="x" * 129).status_code, 422)
            missing = self.client.post("/api/auth/register", json={"email": "new@example.org", "captcha_token": "proof"})
            self.assertEqual(missing.status_code, 422)
            self.assertEqual(self.signup(captcha_token="").status_code, 422)
            self.assertEqual(self.signup(username="!bad").status_code, 422)
            send.assert_not_called()
            self.assertEqual(self.signup().status_code, 503)
            send.side_effect = None
            self.assertEqual(self.signup().status_code, 204)

    def test_registration_activation_and_profile(self):
        from traincloud.accounts import token_digest

        self.bootstrap()
        self.login("admin")
        self.create_user("taken")
        self.client.post("/api/auth/logout")
        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.signup(username="TAKEN").status_code, 409)
            self.assertEqual(self.signup(email="TAKEN@Example.org").status_code, 409)
            self.assertEqual(self.signup(username=" ").status_code, 204)
            email, token = send.call_args.args
            self.assertEqual(email, "new@example.org")
            self.assertEqual(self.signup().status_code, 409)
            send.assert_called_once()
        with app.state.database.connect() as connection:
            pending = connection.execute(
                "SELECT *, EXTRACT(EPOCH FROM expires_at - now()) AS remaining FROM auth_email_link"
            ).fetchone()
            self.assertTrue(1790 < pending["remaining"] <= 1800)
            self.assertEqual(pending["token_hash"], token_digest(token))
            self.assertTrue(pending["password_hash"].startswith("$argon2"))
            self.assertNotIn(PASSWORD, pending["password_hash"])
            self.assertFalse(connection.execute("SELECT 1 FROM app_account WHERE email = %s", (email,)).fetchone())
        login = {"email": email, "password": PASSWORD}
        self.assertEqual(self.client.post("/api/auth/login", json=login).status_code, 401)
        self.assertEqual(self.client.post("/api/auth/login", json={"username": "admin", "password": PASSWORD}).status_code, 422)
        activation = {"token": token}
        rejected = self.client.post("/api/auth/activate", json={**activation, "password": PASSWORD + " replaced"})
        self.assertEqual(rejected.status_code, 422)
        self.assertNotIn(token, rejected.text)
        self.assertNotIn(PASSWORD, rejected.text)
        result = self.client.post("/api/auth/activate", json=activation)
        self.assertEqual(result.status_code, 201, result.text)
        self.assertEqual(result.json()["role"], "user")
        self.assertRegex(result.json()["username"], r"^user_[0-9a-f]{16}$")
        self.assertEqual(self.client.post("/api/auth/activate", json=activation).status_code, 410)
        self.assertEqual(self.client.patch("/api/auth/me", json={"username": "taken"}).status_code, 401)
        self.login("NEW")
        self.assertEqual(self.client.patch("/api/auth/me", json={"username": "TAKEN"}).status_code, 409)
        self.assertEqual(self.client.patch("/api/auth/me", json={"role": "admin"}).status_code, 422)
        updated = self.client.patch("/api/auth/me", json={"username": "New.Name"})
        self.assertEqual(updated.json()["username"], "new.name")
        self.assertEqual(self.client.get("/api/auth/me").json()["id"], result.json()["id"])
        with patch("traincloud.registration.send_link") as send:
            change = {"email": "changed@example.org", "current_password": PASSWORD}
            self.assertEqual(self.client.post("/api/auth/email", json={**change, "current_password": "bad"}).status_code, 422)
            self.assertEqual(self.client.post("/api/auth/email", json=change).status_code, 204)
            self.assertEqual(self.client.get("/api/auth/me").json()["email"], email)
            confirm = {"token": send.call_args.args[1]}
            self.assertEqual(self.client.post("/api/auth/activate", json=confirm).status_code, 410)
            self.assertEqual(self.client.post("/api/auth/confirm-email", json=confirm).status_code, 204)
            self.assertEqual(self.client.post("/api/auth/confirm-email", json=confirm).status_code, 410)
        self.assertEqual(self.client.get("/api/auth/me").status_code, 401)
        self.assertEqual(self.client.post("/api/auth/login", json=login).status_code, 401)
        self.login("changed")
        change = {"current_password": PASSWORD, "password": PASSWORD + " new"}
        self.assertEqual(self.client.post("/api/auth/password", json=change).status_code, 204)
        self.assertEqual(self.client.get("/api/auth/me").status_code, 401)
        login["email"] = "changed@example.org"
        self.assertEqual(self.client.post("/api/auth/login", json=login).status_code, 401)
        login["password"] = change["password"]
        self.assertEqual(self.client.post("/api/auth/login", json=login).status_code, 200)

    def test_expiry_frees_email_and_username_and_invalidates_old_token(self):
        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link") as send:
            self.assertEqual(self.signup(username="named").status_code, 204)
            first = {"token": send.call_args.args[1]}
            self.assertEqual(self.signup("other@example.org", username="NAMED").status_code, 409)
            self.bootstrap()
            self.login("admin")
            self.assertEqual(self.client.post("/api/admin/users", json={
                "username": "named", "password": PASSWORD, "email": "other@example.org"}).status_code, 409)
            with app.state.database.connect() as connection:
                connection.execute("UPDATE auth_email_link SET expires_at = now()")
                connection.execute("UPDATE auth_mail_send SET sent_at = now() - interval '30 minutes'")
            self.assertEqual(self.client.post("/api/auth/activate", json=first).status_code, 410)
            self.assertEqual(self.signup(username="Named").status_code, 204)
            self.assertEqual(self.client.post("/api/auth/activate", json=first).status_code, 410)
            second = {"token": send.call_args.args[1]}
            self.assertEqual(self.client.post("/api/auth/activate", json=second).json()["username"], "named")

    def test_legacy_pending_registration_cannot_activate_without_password(self):
        from traincloud.accounts import token_digest

        token = secrets.token_urlsafe(32)
        with app.state.database.connect() as connection:
            connection.execute(
                "INSERT INTO auth_email_link (token_hash, email, username) VALUES (%s, %s, %s)",
                (token_digest(token), "new@example.org", "legacy"),
            )
        self.assertEqual(self.client.post("/api/auth/activate", json={"token": token}).status_code, 410)
        with patch("traincloud.registration.verify_captcha", return_value=True), \
                patch("traincloud.registration.send_link"):
            self.assertEqual(self.signup(username="legacy").status_code, 204)

    def test_bind_existing_account_once(self):
        from traincloud.accounts import AccountStore

        original = self.bootstrap()
        with app.state.database.connect() as connection:
            connection.execute("UPDATE app_account SET email = NULL")
        store = AccountStore(app.state.database)
        store.bind_email("admin", "owner@example.org")
        self.assertEqual(self.login("owner").json()["id"], str(original.id))
        with self.assertRaises(ValueError):
            store.bind_email("admin", "new@example.org")

    def test_concurrent_registration_and_activation_are_single_use(self):
        from traincloud.accounts import IdentityTaken, InvalidLink

        store = app.state.accounts

        def race(operation):
            ready = Barrier(2)

            def attempt():
                ready.wait(timeout=5)
                try:
                    operation()
                    return "ok"
                except (IdentityTaken, InvalidLink) as error:
                    return type(error).__name__

            with ThreadPoolExecutor(max_workers=2) as pool:
                jobs = [pool.submit(attempt) for _ in range(2)]
                return [job.result(timeout=10) for job in jobs]

        with patch("traincloud.registration.send_link") as send:
            self.assertCountEqual(race(lambda: store.request_link("same@example.org", PASSWORD)), ["ok", "IdentityTaken"])
            send.assert_called_once()
            token = send.call_args.args[1]
            self.assertCountEqual(race(lambda: store.activate(token)), ["ok", "InvalidLink"])
        self.assertEqual(len(store.users()), 1)

    def test_login_session_revocation_and_admin_boundary(self):
        self.assertEqual(self.client.get("/api/experiments").status_code, 401)
        self.assertEqual(self.client.get("/api/admin/users").status_code, 401)
        self.bootstrap()
        login = self.login("Admin")
        self.assertIn("HttpOnly", login.headers["Set-Cookie"])
        self.assertIn("SameSite=strict", login.headers["Set-Cookie"])
        self.assertEqual(self.client.get("/api/auth/me").json()["role"], "admin")
        user = self.create_user("researcher")
        users = self.client.get("/api/admin/users")
        self.assertEqual(users.status_code, 200)
        self.assertEqual(set(users.json()[0]), {"id", "username", "email", "role", "created_at"})
        rejected = self.client.post("/api/admin/users", json={"username": "invalid", "email": "invalid@example.org", "password": [PASSWORD]})
        self.assertEqual(rejected.status_code, 422)
        self.assertNotIn(PASSWORD, rejected.text)
        failed = self.client.post("/api/auth/login", json={"email": "admin@example.org", "password": "wrong"})
        self.assertEqual(failed.status_code, 401)
        self.login("researcher")
        self.assertEqual(self.client.get("/api/auth/me").json()["id"], user["id"])
        self.assertEqual(self.client.get("/api/admin/users").status_code, 403)
        self.assertEqual(self.client.post("/api/rewards", json={"source": "def reward(): pass"}).status_code, 403)
        token = next(iter(self.client.cookies.jar)).value
        self.assertEqual(self.client.post("/api/auth/logout").status_code, 204)
        self.assertEqual(self.client.get("/api/auth/me", headers={"Cookie": f"traincloud_session={token}"}).status_code, 401)
        headers = self.client.headers
        header_value = headers.pop("X-TrainCloud-Request")
        try:
            self.assertEqual(self.client.post("/api/auth/login", json={"email": "admin@example.org", "password": PASSWORD}).status_code, 403)
        finally:
            headers["X-TrainCloud-Request"] = header_value

    def test_portal_sessions_are_independent_in_one_cookie_jar(self):
        self.bootstrap()
        admin = {"X-TrainCloud-Portal": "admin"}
        user = {"X-TrainCloud-Portal": "user"}

        def sign_in(username, headers, password=PASSWORD):
            return self.client.post("/api/auth/login", headers=headers,
                                    json={"email": username + "@example.org", "password": password})

        self.assertEqual(sign_in("admin", user, "wrong").status_code, 401)
        self.assertEqual(sign_in("admin", {"X-TrainCloud-Portal": "other"}).status_code, 422)
        self.assertEqual(sign_in("admin", user).status_code, 403)
        self.assertEqual(self.client.get("/api/auth/me").status_code, 401)
        self.assertEqual(sign_in("admin", admin).status_code, 200)
        self.create_user("researcher", admin)
        rejected = sign_in("researcher", admin)
        self.assertEqual(rejected.status_code, 403)
        self.assertNotIn("set-cookie", rejected.headers)
        self.assertEqual(self.client.get("/api/admin/users", headers=admin).status_code, 200)
        self.assertEqual(self.client.get("/api/overview", headers=user).status_code, 401)
        self.assertEqual(sign_in("researcher", user).status_code, 200)
        self.assertEqual(self.client.get("/api/admin/users", headers=admin).status_code, 200)
        self.assertEqual(self.client.get("/api/admin/users", headers=user).status_code, 403)
        self.assertEqual(self.client.get("/api/auth/me").status_code, 401)
        self.assertEqual(self.client.get("/api/auth/me", headers=admin).json()["username"], "admin")
        self.assertEqual(self.client.get("/api/auth/me", headers=user).json()["username"], "researcher")
        self.assertEqual(self.client.post("/api/auth/logout", headers=admin).status_code, 204)
        self.assertEqual(self.client.get("/api/auth/me", headers=admin).status_code, 401)
        self.assertEqual(self.client.get("/api/auth/me", headers=user).json()["username"], "researcher")
        self.assertEqual(sign_in("admin", admin).status_code, 200)
        self.assertEqual(sign_in("admin", user).status_code, 403)
        self.assertEqual(self.client.get("/api/auth/me", headers=user).status_code, 200)
        self.assertEqual(self.client.post("/api/auth/logout", headers=user).status_code, 204)
        self.assertEqual(self.client.get("/api/auth/me", headers=user).status_code, 401)
        self.assertEqual(self.client.get("/api/admin/users", headers=admin).status_code, 200)

    def test_portal_selection_for_downloads_and_legacy_clients(self):
        self.bootstrap()
        self.login("admin")
        self.create_user("researcher")
        user = {"X-TrainCloud-Portal": "user"}
        admin = {"X-TrainCloud-Portal": "admin"}
        self.assertEqual(self.client.get("/api/auth/me", headers=admin).status_code, 401)
        self.assertEqual(self.client.post("/api/auth/login", headers=user, json={
            "email": "researcher@example.org", "password": PASSWORD}).status_code, 200)
        for path in (f"/api/asset-versions/{uuid4()}/download", f"/api/tasks/{uuid4()}/export"):
            self.assertEqual(self.client.get(path + "?portal=admin").status_code, 401)
            self.assertEqual(self.client.get(path + "?portal=user").status_code, 404)
            self.assertEqual(self.client.get(path + "?portal=admin", headers=user).status_code, 400)
        self.assertEqual(self.client.get("/api/auth/me").json()["role"], "admin")
        self.assertEqual(self.client.post("/api/auth/logout").status_code, 204)
        self.assertEqual(self.client.get("/api/auth/me", headers=user).json()["role"], "user")

    def test_secure_cookie_expiry_and_login_limit(self):
        from traincloud.accounts import LOGIN_WINDOW_LIMIT

        self.bootstrap()
        with patch.dict(os.environ, {"AUTH_COOKIE_SECURE": "true"}):
            login = self.login("admin")
        self.assertIn("Secure", login.headers["Set-Cookie"])
        token = next(iter(self.client.cookies.jar)).value
        request = {"Cookie": f"traincloud_session={token}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=request).status_code, 200)
        with app.state.database.connect() as connection:
            connection.execute("UPDATE auth_session SET expires_at = now() - interval '1 second'")
        self.assertEqual(self.client.get("/api/auth/me", headers=request).status_code, 401)
        for _ in range(LOGIN_WINDOW_LIMIT - 1):
            self.assertEqual(self.client.post("/api/auth/login", json={"email": "admin@example.org", "password": "wrong"}).status_code, 401)
        limited = self.client.post("/api/auth/login", json={"email": "admin@example.org", "password": PASSWORD})
        self.assertEqual(limited.status_code, 429)
        self.assertGreater(int(limited.headers["Retry-After"]), 0)

    def test_tasks_and_reused_inputs_are_scoped_to_owner(self):
        self.bootstrap()
        self.login("admin")
        self.create_user("researcher-one")
        self.create_user("researcher-two")
        self.login("researcher-one")
        uploaded = self.client.post("/api/datasets", content=b'{"text":"sample"}\n')
        self.assertEqual(uploaded.status_code, 201)
        version_id = uploaded.json()["version_id"]
        payload = {"name": "experiment", "tasks": [{"stage": "prepare-data", "inputs": {"source": version_id}}]}
        submitted = self.client.post("/api/experiments", json=payload)
        self.assertEqual(submitted.status_code, 201, submitted.text)
        experiment_id = submitted.json()["id"]
        task_id = self.client.get(f"/api/experiments/{experiment_id}").json()["tasks"][0]["id"]
        self.login("researcher-two")
        self.assertEqual(self.client.get("/api/experiments").json(), [])
        self.assertEqual(self.client.get(f"/api/experiments/{experiment_id}").status_code, 404)
        self.assertEqual(self.client.get(f"/api/experiments/{self.legacy_pipeline}").status_code, 404)
        for action in ("metrics", "metrics/series", "observations", "export"):
            self.assertEqual(self.client.get(f"/api/tasks/{task_id}/{action}").status_code, 404)
        for action in ("cancel", "retry"):
            self.assertEqual(self.client.post(f"/api/tasks/{task_id}/{action}").status_code, 404)
        self.assertEqual(self.client.post("/api/experiments", json=payload).status_code, 404)
        other_ds = self.client.post("/api/datasets", content=b'{"prompt":"hi"}\n').json()["version_id"]
        self.assertEqual(
            self.client.post("/api/experiments", json={
                "name": "python-reward",
                "tasks": [
                    {"stage": "prepare-data", "inputs": {"source": other_ds}},
                    {"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}}},
                    {"stage": "pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 1}}},
                    {"stage": "grpo", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 2}},
                     "config": {"rewards": [{"type": "python"}]}},
                ],
            }).status_code,
            403,
        )
        self.login("admin")
        self.assertEqual(self.client.get(f"/api/experiments/{self.legacy_pipeline}").status_code, 200)

    def test_asset_version_is_reusable_in_queues_and_standalone_tasks(self):
        self.bootstrap()
        self.login("admin")
        self.create_user("researcher")
        self.create_user("other-user")
        self.login("researcher")
        uploaded = self.client.post("/api/datasets", content=b'{"text":"sample"}\n')
        self.assertEqual(uploaded.status_code, 201, uploaded.text)
        version_id = uploaded.json().get("version_id")
        self.assertIsNotNone(version_id)
        assets = self.client.get("/api/assets?kind=dataset")
        self.assertEqual(assets.status_code, 200, assets.text)
        self.assertEqual(assets.json()[0]["latest_version_id"], version_id)
        task = {"stage": "prepare-data", "inputs": {"source": version_id}, "config": {}}
        experiment_ids = []
        task_ids = []
        for name in ("Queue A", "Queue B"):
            experiment = self.client.post("/api/experiments", json={"name": name})
            self.assertEqual(experiment.status_code, 201, experiment.text)
            experiment_id = experiment.json()["id"]
            experiment_ids.append(experiment_id)
            queued = self.client.post(f"/api/experiments/{experiment_id}/tasks", json=task)
            self.assertEqual(queued.status_code, 202, queued.text)
            task_ids.append(queued.json()["id"])
        extra = self.client.post(f"/api/experiments/{experiment_ids[0]}/tasks", json=task)
        self.assertEqual(extra.status_code, 202, extra.text)
        experiment = self.client.get(f"/api/experiments/{experiment_ids[0]}").json()
        self.assertEqual([row["id"] for row in experiment["tasks"]], [task_ids[0], extra.json()["id"]])
        standalone = self.client.post("/api/tasks", json=task)
        self.assertEqual(standalone.status_code, 202, standalone.text)
        detail = self.client.get(f"/api/tasks/{standalone.json()['id']}").json()
        self.assertIsNone(detail["experiment_id"])
        self.assertEqual(detail["inputs"]["source"]["id"], version_id)
        collection = uploaded.json()["asset_id"]
        replacement = self.client.post(f"/api/datasets?collection_id={collection}", content=b'{"text":"revision"}\n')
        self.assertEqual(replacement.status_code, 201, replacement.text)
        versions = self.client.get(f"/api/assets/{collection}").json()["versions"]
        self.assertEqual([row["version"] for row in versions], [2, 1])
        self.assertEqual(self.client.get(f"/api/tasks/{standalone.json()['id']}").json()["inputs"]["source"]["id"], version_id)
        self.login("other-user")
        self.assertEqual(self.client.get(f"/api/asset-versions/{version_id}").status_code, 404)
        self.assertEqual(self.client.post("/api/tasks", json=task).status_code, 404)
        self.assertEqual(self.client.post(f"/api/experiments/{experiment_ids[0]}/tasks", json=task).status_code, 404)
        self.assertEqual(self.client.post(f"/api/datasets?collection_id={collection}", content=b"{}\n").status_code, 404)


if __name__ == "__main__":
    unittest.main()
