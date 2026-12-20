import json
import os
import secrets
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from altcha import v2 as altcha

from traincloud import registration
from traincloud.api import app


SETTINGS = {
    "AUTH_PUBLIC_ORIGIN": "https://train.example.org",
    "ALTCHA_HMAC_KEY": secrets.token_urlsafe(32),
    "SMTP_HOST": "smtp.example.org",
    "SMTP_FROM": "sender@example.org",
}


class RegistrationTests(unittest.TestCase):
    @patch.dict(os.environ, SETTINGS, clear=True)
    def test_registration_challenge_is_scoped_and_short_lived(self):
        start = int(time.time())
        first = registration.registration_challenge()
        second = registration.registration_challenge()
        self.assertNotEqual(first["parameters"]["nonce"], second["parameters"]["nonce"])
        self.assertEqual(first["parameters"]["data"], {"action": "register"})
        self.assertTrue(start + 120 <= first["parameters"]["expiresAt"] <= int(time.time()) + 120)
        self.assertNotIn(SETTINGS["ALTCHA_HMAC_KEY"], json.dumps(first))

    @patch.dict(os.environ, SETTINGS, clear=True)
    def test_rejects_invalid_expired_and_unrelated_proofs_before_db_access(self):
        for token in ("bad", "e30=", "bnVsbA=="):
            self.assertFalse(registration.verify_captcha(token, None))
        for action, ttl, secret in (("register", -1, SETTINGS["ALTCHA_HMAC_KEY"]),
                                    ("other", 120, SETTINGS["ALTCHA_HMAC_KEY"]),
                                    ("register", 120, secrets.token_urlsafe(32))):
            challenge = altcha.create_challenge("PBKDF2/SHA-256", 1000, data={"action": action},
                                                 expires_at=int(time.time()) + ttl, hmac_secret=secret)
            proof = altcha.Payload(challenge, altcha.solve_challenge(challenge)).to_base64()
            self.assertFalse(registration.verify_captcha(proof, None))

    @patch.dict(os.environ, {}, clear=True)
    def test_missing_secrets_and_unsafe_origin_fail_closed(self):
        with self.assertRaises(registration.ServiceUnavailable):
            registration.registration_challenge()
        for origin in ("http://train.example.org", "https://user@train.example.org", "https://train.example.org/?x=1"):
            with patch.dict(os.environ, {**SETTINGS, "AUTH_PUBLIC_ORIGIN": origin}):
                with self.assertRaises(registration.ServiceUnavailable):
                    registration.registration_challenge()

    @patch.dict(os.environ, {**SETTINGS, "SMTP_USER": "", "SMTP_PORT": "587"})
    def test_link_delivery_uses_tls_and_url_fragment(self):
        with patch("traincloud.registration.smtplib.SMTP") as smtp:
            registration.send_link("new@example.org", "sample", change=False)
            transport = smtp.return_value.__enter__.return_value
            transport.starttls.assert_called_once()
            message = transport.send_message.call_args.args[0]
            self.assertEqual(message["To"], "new@example.org")
            self.assertIn("https://train.example.org/#activate=sample", message.get_content())
            self.assertIn("30 分钟", message.get_content())
            registration.send_link("new@example.org", "sample", change=True, admin=True)
            message = transport.send_message.call_args.args[0]
            self.assertIn("/admin#confirm-email=sample", message.get_content())

    def test_apifox_account_contract(self):
        spec = Path(__file__).resolve().parents[1] / "reference" / "TrainCloud.openapi.json"
        published = json.loads(spec.read_text(encoding="utf-8"))
        generated = app.openapi()
        default_security = published["security"]
        self.assertTrue(default_security)
        self.assertNotIn({}, default_security, "Global authentication must not allow anonymous access")
        for name in ("Registration", "RegistrationChallenge", "ChallengeParameters", "ResendRegistration", "Credentials", "Account", "UserRow",
                     "CreateUser", "ProfileUpdate", "PasswordChange", "EmailChange", "EmailLink"):
            self.assertEqual(published["components"]["schemas"][name], generated["components"]["schemas"][name])
        for path, operations in generated["paths"].items():
            if not (path.startswith("/api/auth/") or path == "/api/admin/users"):
                continue
            for method, operation in operations.items():
                actual = published["paths"][path][method]
                self.assertEqual(actual.get("requestBody"), operation.get("requestBody"))
                for code, response in operation["responses"].items():
                    if code.startswith("2"):
                        self.assertEqual(actual["responses"][code], response)
                if method != "get":
                    self.assertTrue(any(p["name"] == "X-TrainCloud-Request" and p["required"]
                                        for p in actual["parameters"]))
                private = path in ("/api/auth/me", "/api/auth/password", "/api/auth/email", "/api/admin/users")
                # An operation inherits global authentication unless it explicitly overrides it.
                security = actual.get("security", default_security)
                self.assertEqual(security, default_security if private else [], f"{method.upper()} {path}")
