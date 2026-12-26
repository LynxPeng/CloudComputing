"""Public recipes and immutable raw corpora, registered privately on demand."""
from datetime import date, timedelta
from functools import lru_cache
from hashlib import sha256
import json
import os
from pathlib import Path
from typing import Literal
from uuid import uuid5

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from traincloud import catalog
from traincloud.auth_api import SignedIn
from traincloud.official_examples import Example, ExampleVersion, dataset_rows, publish, CORPUS_URL, CORPUS_SHA
from traincloud.prepare_model import ARCHITECTURES

router = APIRouter(prefix="/api/gallery")
SOURCES = {
    "tiny-shakespeare": ("Tiny Shakespeare", "英语", "戏剧对白", "英文剧本原文按顺序切成文本片段，保留换行与角色名。"),
    "addition": ("英文加法问答", "英语", "指令问答", "覆盖两个个位数相加的全部组合，含问题、回答和参考答案。"),
    "calendar-zh": ("中文日历问答", "中文", "指令问答", "按日期生成 2024 全年星期问答，含闰日和标准日期。"),
}


def records(key):
    if key == "calendar-zh":
        for i in range(366):
            d = date(2024, 1, 1) + timedelta(days=i)
            prompt = f"{d.year}年{d.month}月{d.day}日是星期几？"
            answer = "星期" + "一二三四五六日"[d.weekday()]
            yield {"text": prompt + answer, "date": d.isoformat(), "prompt": prompt,
                   "completion": answer, "target": answer}
    else:
        for part in dataset_rows(key):
            yield from part


@lru_cache(maxsize=len(SOURCES))
def raw_bundle(key):
    name, lang, category, description = SOURCES[key]
    rows = list(records(key))
    data = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows).encode()
    digest = sha256(data).hexdigest()
    source = {"provider": "traincloud-gallery", "corpus": key, "revision": digest}
    if key == "tiny-shakespeare":
        source.update(url=CORPUS_URL, sha256=CORPUS_SHA)
    metadata = {"fields": list(rows[0]), "rows": len(rows), "bytes": len(data), "sha256": digest,
                "language": lang, "category": category, "source": source, "preview": rows[:3]}
    return Example(id=key, name=name, description=description, revision=digest,
                   kind="dataset", metadata=metadata), {"raw.jsonl": data}


class Architecture(BaseModel):
    id: Literal["gpt2", "bert", "llama"]
    name: str
    family: str
    description: str


class Gallery(BaseModel):
    architectures: list[Architecture]
    sources: list[Example]
    storage: Literal["hdfs", "shared"]


@router.get("")
def gallery(account: SignedIn) -> Gallery:
    return {"architectures": ARCHITECTURES, "sources": [raw_bundle(key)[0] for key in SOURCES],
            "storage": "hdfs" if os.getenv("WEBHDFS_ENABLED") == "true" else "shared"}


@router.post("/{source_id}/use")
def register_source(source_id: str, revision: str, request: Request, account: SignedIn) -> ExampleVersion:
    if source_id not in SOURCES:
        raise HTTPException(404, "原始数据不存在")
    source, files = raw_bundle(source_id)
    if revision != source.revision:
        raise HTTPException(409, "原始数据已更新，请刷新后重新选择")
    directory = publish(Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), source, files, prefix="gallery")
    asset_id = uuid5(account.id, f"gallery:{source_id}")
    version_id = uuid5(asset_id, source.revision)
    with request.app.state.database.connect() as conn:
        catalog.add_version(conn, asset_id=asset_id, version_id=version_id, owner_id=account.id,
                            kind="dataset", name=source.name + " · 原始数据", format="raw_dataset",
                            path=directory + "/raw.jsonl", metadata=source.metadata)
    return ExampleVersion(asset_id=asset_id, id=version_id)
