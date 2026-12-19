"""Exercise the Linux release receiver without a live cluster."""
import io
import sys
import unittest
import zipfile
from unittest.mock import patch

if sys.platform == "linux":
    from deploy.ci import receive


@unittest.skipUnless(sys.platform == "linux", "Linux deployment host")
class ReleaseTests(unittest.TestCase):
    sha = "1" * 40

    def bundle(self, extra=None):
        files = {"REVISION": self.sha, "RUNTIME": "pinned", "web/dist/index.html": "web",
                 "web/dist/assets/app.js": "js"}
        for name in ("__init__.py", "api.py", "jobs.py", "schema.sql", "controller.py", "pool_service.py", "worker.py"):
            files["traincloud/" + name] = "code"
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for name, value in (files | (extra or {})).items():
                archive.writestr(name, value)
        return buffer.getvalue()

    def test_package_validation(self):
        sha, code, web = receive.unpack(self.bundle(), b"pinned")
        self.assertEqual((sha, code["jobs.py"], web["assets/app.js"]), (self.sha, "code", b"js"))
        for extra in ({"web/dist/assets/../bad.js": ""}, {"RUNTIME": "changed"}, {"REVISION": "../tmp"}):
            with self.assertRaises(ValueError):
                receive.unpack(self.bundle(extra), b"pinned")

    def test_failed_rollout_restores_prior_templates(self):
        before = {"metadata": {}, "spec": {"containers": [
            {"name": s, "volumeMounts": []} for s in receive.SERVICES], "volumes": []}}
        live = {s: before for s in receive.SERVICES}

        def apply(service, expected, new):
            self.assertEqual(live[service], expected)
            live[service] = new

        with patch.object(receive, "current", side_effect=live.get), \
             patch.object(receive, "patch", side_effect=apply), \
             patch.object(receive, "wait"), patch.object(receive, "save_release", return_value="tc-code"), \
             patch.object(receive, "health", side_effect=RuntimeError("unhealthy")):
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                receive.deploy(self.sha, {}, {})
        self.assertEqual(live, {s: before for s in receive.SERVICES})
