"""Offline test assets. Share immutable bytes, keep asset and task ownership private."""
from base64 import b64decode
import bz2
from functools import lru_cache
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
from uuid import UUID, uuid5

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from traincloud import catalog
from traincloud.artifacts import artifact_path
from traincloud.auth_api import SignedIn


router = APIRouter(prefix="/api/examples")
FIXTURES = Path(__file__).with_name("fixtures")
SPLITS = ("train", "validation", "test")
CORPUS_SHA = "86c4e6aa9db7c042ec79f339dcb96d42b0075e16b8fc2e86bf0ca57e2dc565ed"
CORPUS_URL = ("https://raw.githubusercontent.com/karpathy/char-rnn/"
              "6f9487a6fe5b420b7ca9afb0d7c078e37c1d1b4e/data/tinyshakespeare/input.txt")
MODELS = {
    "nano-gpt": ("nanoGPT 风格 · GPT-2", "gpt2", 14848),
    "micro-bert": ("Micro BERT · 因果解码器", "bert", 15444),
}
DATASETS = {
    "tiny-shakespeare": ("Tiny Shakespeare", "nanoGPT 字符级示例所用的英文剧本语料，按原文顺序划分。", ["text"]),
    "addition": ("英文加法指令", "100 道个位数加法题，可用于指令微调、GRPO 和精确匹配评估。",
                 ["text", "prompt", "completion", "target"]),
}


class Example(BaseModel):
    id: str
    name: str
    kind: Literal["model", "dataset"]
    description: str
    revision: str
    metadata: dict


class ExampleVersion(BaseModel):
    asset_id: UUID
    id: UUID


def fixture(name):
    # Containers copy the directory. The cloud receiver mounts only Python and SQL.
    if FIXTURES.is_dir():
        return (FIXTURES / name).read_bytes()
    from traincloud._example_data import FILES
    return b64decode(FILES[name], validate=True)


def dataset_rows(key):
    if key == "tiny-shakespeare":
        raw = bz2.decompress(fixture("shakespeare.txt.bz2"))
        if sha256(raw).hexdigest() != CORPUS_SHA:
            raise ValueError("Invalid Tiny Shakespeare corpus")
        text = raw.decode("ascii")
        cuts = [0, len(text) * 9 // 10, len(text) * 95 // 100, len(text)]
        for start, end in zip(cuts, cuts[1:]):
            yield [{"text": text[i:min(i + 512, end)]} for i in range(start, end, 512)]
    else:
        rows = []
        for i in range(100):
            a, b = divmod(i * 37 % 100, 10)
            prompt, answer = f"What is {a} + {b}?", str(a + b)
            rows.append({"text": f"{prompt}\n{answer}", "prompt": prompt, "completion": answer, "target": answer})
        yield from (rows[:80], rows[80:90], rows[90:])


@lru_cache(maxsize=len(MODELS) + len(DATASETS))
def bundle(key):
    source = {"provider": "traincloud", "example_id": key}
    if key in MODELS:
        name, architecture, parameters = MODELS[key]
        kind = "model"
        description = ("使用 Tiny Shakespeare 训练 500 步，采用 Hugging Face GPT-2 格式。"
                       if architecture == "gpt2" else
                       "使用 Tiny Shakespeare 训练 500 步，预测下一个词元，不支持双向掩码任务。")
        files = {file: fixture(f"{key}/{file}") for file in
                 ("config.json", "generation_config.json", "model.safetensors")}
        files.update({file: fixture(f"tokenizer/{file}") for file in
                      ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json")})
        source.update(training_steps=500, training_corpus_sha256=CORPUS_SHA, seed=42)
        metadata = {"architecture": architecture, "parameters": parameters, "context_length": 256,
                    "vocab_size": 260, "objective": "causal_lm"}
    else:
        name, description, fields = DATASETS[key]
        kind = "dataset"
        files, counts = {}, {}
        for split, rows in zip(SPLITS, dataset_rows(key), strict=True):
            counts[split] = len(rows)
            files[f"{split}.jsonl"] = "".join(json.dumps(row) + "\n" for row in rows).encode()
        metadata = {"counts": counts, "fields": fields}
        if key == "tiny-shakespeare":
            source.update(url=CORPUS_URL, sha256=CORPUS_SHA)
    manifest = {name: sha256(data).hexdigest() for name, data in files.items()}
    revision = sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
    metadata["source"] = dict(source, revision=revision)
    return Example(id=key, kind=kind, name=name, description=description,
                   revision=revision, metadata=metadata), files


def publish(root, example, files, *, prefix="examples"):
    relative = f"{prefix}/{example.id}/{example.revision}"
    target = artifact_path(root, relative)
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=target.parent) as temporary:
            staged = Path(temporary) / "bundle"
            staged.mkdir()
            for name, data in files.items():
                (staged / name).write_bytes(data)
            try:
                staged.rename(target)
            except OSError:
                # Another API process may have published the same revision.
                if not target.is_dir():
                    raise
    if (not target.is_dir() or {p.name for p in target.iterdir()} != files.keys()
            or any(not (target / name).is_file() or (target / name).is_symlink() or (target / name).read_bytes() != data
                   for name, data in files.items())):
        raise HTTPException(409, "公共资源文件不完整或已改变，请联系管理员检查存储")
    return relative


@router.get("")
def list_examples(account: SignedIn) -> list[Example]:
    return [bundle(key)[0] for key in (*MODELS, *DATASETS)]


@router.post("/{example_id}/use")
def use_example(example_id: str, revision: str, request: Request, account: SignedIn) -> ExampleVersion:
    if example_id not in MODELS and example_id not in DATASETS:
        raise HTTPException(404, "未找到官方示例")
    example, files = bundle(example_id)
    if revision != example.revision:
        raise HTTPException(409, "官方示例已更新，请刷新后重新选择")
    path = publish(Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), example, files)
    asset_id = uuid5(account.id, f"official:{example.id}")
    version_id = uuid5(asset_id, revision)
    with request.app.state.database.connect() as connection:
        catalog.add_version(connection, asset_id=asset_id, version_id=version_id, owner_id=account.id,
                            kind=example.kind, name=example.name, path=path, metadata=example.metadata,
                            format="model" if example.kind == "model" else "prepared_dataset")
    return ExampleVersion(asset_id=asset_id, id=version_id)
