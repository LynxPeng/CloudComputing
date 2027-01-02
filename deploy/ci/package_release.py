"""Build the release ZIP and verify it with the same decoder as the cloud host."""

import hashlib
from pathlib import Path
import re
from zipfile import ZIP_LZMA, ZIP_STORED, ZipFile

from deploy.ci.receive import FONT_SIZE, LIMIT, MAP_LIMIT, code_parts, font_digests, unpack


def build(root: Path):
    package = root / "traincloud"
    web = root / "web" / "dist"
    files = [root / "REVISION", root / "RUNTIME", web / "index.html",
             *sorted(package.glob("*.py")), *sorted(package.glob("*.sql")),
             *sorted((web / "assets").iterdir())]
    if any(p.suffix == ".woff2" for p in files):
        raise ValueError("Cloud fonts must be outside the application assets")
    archive = root / "release.zip"
    with ZipFile(archive, "w") as output:
        for path in files:
            stored = path.name in {"REVISION", "RUNTIME"}
            output.write(path, path.relative_to(root).as_posix(), ZIP_STORED if stored else ZIP_LZMA)
    print(f"Release size: {archive.stat().st_size} / {LIMIT} bytes")
    sha, code, assets = unpack(archive.read_bytes(), (root / "RUNTIME").read_bytes())
    for name, part in code_parts(sha, code).items():
        size = sum(len(content.encode()) for content in part.values())
        print(f"{name}: {size} / {MAP_LIMIT} bytes ({MAP_LIMIT-size} available)")
    sources = {}
    for path in (root / "web/src/fonts").glob("*.woff2"):
        if not re.fullmatch(r"[A-Za-z0-9_-]+\.woff2", path.name) or path.stat().st_size >= FONT_SIZE:
            raise ValueError(f"Invalid font source: {path.name}")
        sources[hashlib.sha256(path.read_bytes()).hexdigest()] = path.name
    required = font_digests(assets)
    if not required or not required <= sources.keys():
        raise ValueError("Cloud CSS and font sources disagree")
    (root / "fonts.txt").write_bytes("".join(
        f"{digest} {sources[digest]}\n" for digest in sorted(required)
    ).encode("ascii"))
    print(f"Shared font references: {len(required)}")


if __name__ == "__main__":
    build(Path("."))
