"""Exercise the Linux release receiver without a live cluster."""
from contextlib import redirect_stdout
import hashlib
import io
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest.mock import patch

from deploy.ci import package_release, receive


class ReleaseTests(unittest.TestCase):
    sha = "1" * 40

    def bundle(self, extra=None):
        files = {"REVISION": self.sha, "RUNTIME": "pinned", "web/dist/index.html": "web",
                 "web/dist/assets/app.js": "js"}
        for name in ("__init__.py", "api.py", "jobs.py", "schema.sql", "controller.py", "worker.py"):
            files["traincloud/" + name] = "code"
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for name, value in (files | (extra or {})).items():
                archive.writestr(name, value)
        return buffer.getvalue()

    def test_package_validation(self):
        self.assertEqual(receive.SERVICES, ("api", "controller", "web"))
        sha, code, web = receive.unpack(self.bundle(), b"pinned")
        self.assertEqual((sha, code["jobs.py"], web["assets/app.js"]), (self.sha, "code", b"js"))
        for extra in ({"web/dist/assets/../bad.js": ""}, {"RUNTIME": "changed"}, {"REVISION": "../tmp"}):
            with self.assertRaises(ValueError):
                receive.unpack(self.bundle(extra), b"pinned")

    font = b"wOF2" + bytes(4) + (48).to_bytes(4, "big") + bytes(36)
    digest = hashlib.sha256(font).hexdigest()

    def test_cloud_archive_only_references_fonts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            css = f"@font-face{{src:url('/fonts/{self.digest}.woff2')}}"
            with zipfile.ZipFile(io.BytesIO(self.bundle({"web/dist/assets/app.css": css}))) as source:
                source.extractall(root)
            with self.assertRaisesRegex(ValueError, "font sources"):
                package_release.build(root)
            (root / "web/src/fonts").mkdir(parents=True)
            (root / "web/src/fonts/test.woff2").write_bytes(self.font)
            package_release.build(root)
            self.assertEqual((root / "fonts.txt").read_text(), f"{self.digest} test.woff2\n")
            with zipfile.ZipFile(root / "release.zip") as zipped:
                self.assertFalse(any(p.endswith(".woff2") for p in zipped.namelist()))
                self.assertEqual(zipped.getinfo("REVISION").compress_type, zipfile.ZIP_STORED)
                self.assertEqual(zipped.getinfo("web/dist/assets/app.js").compress_type, zipfile.ZIP_LZMA)
            sha, code, web = receive.unpack((root / "release.zip").read_bytes(), b"pinned")
            self.assertEqual((sha, code["api.py"], web["assets/app.css"]), (self.sha, "code", css.encode()))
            with patch.object(receive, "FONTS", root), patch.object(receive, "save_release") as save:
                with self.assertRaisesRegex(ValueError, "Missing shared"):
                    receive.deploy(sha, code, web)
                save.assert_not_called()

    def font_push(self, name, raw):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(name, raw)
        receive.receive(io.BytesIO(b"FONT-PUSH\n" + data.getvalue()))

    def test_only_missing_fonts_are_requested_and_existing_files_are_immutable(self):
        def query():
            with redirect_stdout(io.StringIO()) as out:
                receive.receive(io.BytesIO(f"FONT-LIST\n{self.digest}\n".encode()))
            return out.getvalue()

        name = self.digest + ".woff2"
        with tempfile.TemporaryDirectory() as d, patch.object(receive, "FONTS", Path(d)):
            self.assertEqual(query(), self.digest + "\n")
            for invalid, data in (("../" + name, self.font), ("0" * 64 + ".woff2", self.font),
                                  (name, b"bad"), (name, bytes(receive.FONT_SIZE))):
                with self.assertRaises(ValueError):
                    self.font_push(invalid, data)
            self.assertEqual(list(Path(d).iterdir()), [])
            self.font_push(name, self.font)
            self.assertEqual(query(), "")
            with patch.object(receive.os, "link") as link:
                self.font_push(name, self.font)
                link.assert_not_called()
            path = Path(d) / name
            self.assertEqual(path.read_bytes(), self.font)
            path.write_bytes(b"damaged")
            with self.assertRaisesRegex(ValueError, "Corrupt"):
                query()
            with self.assertRaisesRegex(ValueError, "Corrupt"):
                self.font_push(name, self.font)

    def test_font_volume_is_read_only_and_survives_redeployment(self):
        previous = {"metadata": {}, "spec": {"volumes": [], "containers": [{"name": "web", "volumeMounts": []}]}}
        new = receive.template(previous, "web", self.sha, "code")
        self.assertEqual(receive.template(new, "web", self.sha, "code"), new)
        mounts = new["spec"]["containers"][0]["volumeMounts"]
        self.assertIn({"name": "web-fonts", "mountPath": "/usr/share/nginx/html/fonts", "readOnly": True}, mounts)
        self.assertEqual(new["spec"]["volumes"][0]["hostPath"]["path"], str(receive.FONTS))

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
