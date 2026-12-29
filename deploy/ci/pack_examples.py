"""Embed the fixed binary fixtures in the cloud release's UTF-8 code ConfigMap."""
from base64 import b85encode
import lzma
from pathlib import Path


def pack(package):
    fixtures = package / "fixtures"
    paths = sorted(p for p in fixtures.rglob("*") if p.is_file() and p.suffix in {".json", ".safetensors", ".bz2"})
    if not paths:
        raise ValueError("Official example files missing")
    # Keep similar JSON/tokenizer files adjacent so they share one LZMA dictionary.
    # Only the generated release module expands the data, once per process.
    raw = bytearray()
    entries = []
    for path in sorted(paths, key=lambda p: p.suffix):
        name = path.relative_to(fixtures).as_posix()
        start = len(raw)
        raw.extend(path.read_bytes())
        entries.append(f"    {name!r}: data[{start}:{len(raw)}],")
    data = b85encode(lzma.compress(raw))
    lines = ["from base64 import b85decode", "from lzma import decompress",
             f"data = decompress(b85decode({data!r}))", "FILES = {", *entries, "}", "del data"]
    output = package / "_example_data.py"
    output.write_text("\n".join(lines) + "\n", encoding="ascii", newline="\n")
    if sum(p.stat().st_size for p in package.iterdir() if p.suffix in {".py", ".sql"}) > 900_000:
        raise ValueError("Code and official examples exceed the cloud release limit")
    return output


if __name__ == "__main__":
    pack(Path("traincloud"))
