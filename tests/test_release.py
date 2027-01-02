"""Exercise the Linux release receiver without a live cluster."""
from contextlib import redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest.mock import patch

from deploy.ci import package_release, receive


class ReleaseTests(unittest.TestCase):
    def test_large_revision_projects_all_code_and_separates_examples(self):
        _, code, _ = receive.unpack(self.bundle({"traincloud/large.py":"a"*600000,
                                                 "traincloud/more.py":"b"*600000,
                                                 "traincloud/_example_data.py":"c"*500000}), b"pinned")
        parts = receive.code_parts(self.sha, code)
        self.assertEqual(len(parts), 3)
        self.assertEqual({k:v for part in parts.values() for k,v in part.items()}, code)
        for part in parts.values():
            self.assertLessEqual(sum(len(x.encode()) for x in part.values()), 900000)
        for service in ("api","controller"):
            prev = {"metadata": {}, "spec": {"volumes": [], "containers": [{"name": service, "volumeMounts": []}]}}
            template = receive.template(prev, service, self.sha, list(parts))
            spec = template["spec"]
            maps = [s["configMap"]["name"] for s in spec["volumes"][0]["projected"]["sources"]]
            self.assertEqual(maps, [name for name in parts if service=="api" or "_example_data.py" not in parts[name]])
            if service=="controller":
                self.assertEqual(spec["containers"][0]["env"][-1]["value"], ",".join(maps))
            self.assertEqual(receive.template(template, service, self.sha, list(parts)),template)
        with self.assertRaises(ValueError):
            receive.unpack(self.bundle({"traincloud/large.py":"大"*300001}), b"pinned")

    sha = "1" * 40

    def test_existing_maps_must_be_immutable_and_match_every_file(self):
        maps = {}

        def kubectl(*args, body=None):
            if args[0] == "get":
                return json.dumps(maps[args[2]]) if args[2] in maps else ""
            self.assertEqual(args[0], "create")
            name = body["metadata"]["name"]
            self.assertNotIn(name, maps)
            maps[name] = body

        code = {"api.py": "大" * 300000, "worker.py": "worker", "_example_data.py": "examples"}
        with tempfile.TemporaryDirectory() as root, patch.object(receive, "ROOT", Path(root)), \
                patch.object(receive, "kubectl", side_effect=kubectl):
            names = receive.save_release(self.sha, code, {})
            self.assertEqual(names, list(maps))
            self.assertEqual(len(maps), 3)
            self.assertEqual(names, receive.save_release(self.sha, dict(reversed(list(code.items()))), {}))
            with self.assertRaisesRegex(ValueError, "different code"):
                receive.save_release(self.sha, {**code, "worker.py": "changed"}, {})
            maps[names[-1]]["immutable"] = False
            with self.assertRaisesRegex(ValueError, "different code"):
                receive.save_release(self.sha, code, {})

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
             patch.object(receive, "wait"), patch.object(receive, "save_release", return_value=["tc-code"]), \
             patch.object(receive, "health", side_effect=RuntimeError("unhealthy")):
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                receive.deploy(self.sha, {}, {})
        self.assertEqual(live, {s: before for s in receive.SERVICES})
