"""Embed the fixed binary fixtures in the cloud release's UTF-8 code ConfigMap."""
from base64 import b64encode
from pathlib import Path


def pack(package):
    fixtures = package / "fixtures"
    paths = sorted(p for p in fixtures.rglob("*") if p.is_file() and p.suffix in {".json", ".safetensors", ".bz2"})
    if not paths:
        raise ValueError("Official example files missing")
    lines = ["FILES = {"]
    for path in paths:
        name = path.relative_to(fixtures).as_posix()
        lines.append(f"    {name!r}: {b64encode(path.read_bytes())!r},")
    lines.append("}")
    output = package / "_example_data.py"
    output.write_text("\n".join(lines) + "\n", encoding="ascii", newline="\n")
    if sum(p.stat().st_size for p in package.iterdir() if p.suffix in {".py", ".sql"}) > 900_000:
        raise ValueError("Code and official examples exceed the cloud release limit")
    return output


if __name__ == "__main__":
    pack(Path("traincloud"))
