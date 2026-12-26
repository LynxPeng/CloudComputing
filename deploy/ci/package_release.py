"""Build the release ZIP and verify it with the same decoder as the cloud host."""

from pathlib import Path
from zipfile import ZIP_LZMA, ZIP_STORED, ZipFile

from deploy.ci.receive import LIMIT, unpack


def build(root: Path):
    package = root / "traincloud"
    web = root / "web" / "dist"
    files = [root / "REVISION", root / "RUNTIME", web / "index.html",
             *sorted(package.glob("*.py")), *sorted(package.glob("*.sql")),
             *sorted((web / "assets").iterdir())]
    archive = root / "release.zip"
    with ZipFile(archive, "w") as output:
        for path in files:
            # Keep the deploy job's unzip -p REVISION check portable. WOFF2 is already compressed.
            stored = path.name in {"REVISION", "RUNTIME"} or path.suffix == ".woff2"
            output.write(path, path.relative_to(root).as_posix(), ZIP_STORED if stored else ZIP_LZMA)
    print(f"Release size: {archive.stat().st_size} / {LIMIT} bytes")
    unpack(archive.read_bytes(), (root / "RUNTIME").read_bytes())


if __name__ == "__main__":
    build(Path("."))
