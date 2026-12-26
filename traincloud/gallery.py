"""Public recipes and immutable raw corpora, registered privately on demand."""
from datetime import date, timedelta
from functools import lru_cache
from hashlib import sha256
import json
import os
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4, uuid5
from http.client import HTTPException as TransportError
from psycopg.types.json import Jsonb

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

from traincloud import catalog, hdfs
from traincloud.auth_api import Admin, SignedIn
from traincloud.official_examples import Example, ExampleVersion, dataset_rows, publish, CORPUS_URL, CORPUS_SHA
from traincloud.prepare_model import ARCHITECTURES, ENGINES, model_dimensions
from traincloud.prepare_data import MAX_UPLOAD_BYTES, jsonl_rows

admin_router = APIRouter(prefix="/api/admin/gallery")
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


class Recipe(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    engine: Literal["gpt2", "bert", "llama", "qwen2"]
    n_layer: int = 2
    n_embd: int = 128
    n_head: int = 4
    n_positions: int = 256
    vocab_size: int = 2048

    @model_validator(mode="after")
    def valid_shape(self):
        model_dimensions({"architecture": self.engine, "vocab_size": self.vocab_size,
                          "shape": self.model_dump(include={"n_layer","n_head","n_embd","n_positions"})})
        return self


class Architecture(Recipe):
    id: str
    version: int
    name: str
    family: str
    description: str


class Gallery(BaseModel):
    architectures: list[Architecture]
    sources: list[Example]
    storage: Literal["hdfs", "shared"]


class GalleryEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str | None = Field(None, max_length=64)
    version: int = Field(0, ge=0)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(min_length=1, max_length=500)

    @model_validator(mode="after")
    def valid_entry(self):
        if not self.name.strip() or not self.description.strip() or "\x00" in self.name + self.description:
            raise ValueError("名称和说明不能为空")
        if (self.id is None) != (self.version == 0):
            raise ValueError("修改条目必须提供 ID 和版本号")
        return self


class ArchitectureEdit(GalleryEdit):
    kind: Literal["architecture"]
    recipe: Recipe


class DatasetInfo(GalleryEdit):
    kind: Literal["dataset"]
    language: str = Field(min_length=1, max_length=32)
    category: str = Field(min_length=1, max_length=48)

    @model_validator(mode="after")
    def valid_labels(self):
        if not self.language.strip() or not self.category.strip() or "\x00" in self.language + self.category:
            raise ValueError("语言和分类不能为空")
        return self


class DatasetEdit(DatasetInfo):
    upload_id: str | None = Field(None, pattern=r"^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$")
    content: str | None = Field(None, description="新增或替换时上传的 UTF-8 JSONL 原文，最多 16 MiB")


class Publication(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: int = Field(ge=1)
    published: bool


def enabled():
    return os.getenv("WEBHDFS_ENABLED") == "true"


def seed_gallery(db):
    # Insert missing built-ins only. Restarts must preserve edits and withdrawals.
    with db.connect() as conn:
        existing = {row["id"] for row in conn.execute("SELECT id FROM gallery_entry")}
        for item in ARCHITECTURES:
            if item["id"] not in existing:
                conn.execute("""INSERT INTO gallery_entry(id,kind,name,description,published,payload)
                    VALUES (%s,'architecture',%s,%s,true,%s) ON CONFLICT DO NOTHING""",
                    (item["id"], item["name"], item["description"], Jsonb(Recipe(engine=item["id"]).model_dump())))
        for key in SOURCES:
            if key not in existing:
                src = raw_bundle(key)[0]
                conn.execute("""INSERT INTO gallery_entry(id,kind,name,description,published,payload)
                    VALUES (%s,'dataset',%s,%s,true,%s) ON CONFLICT DO NOTHING""",
                    (key, src.name, src.description, Jsonb(src.metadata)))


def source_item(row):
    return Example(id=row["id"], kind="dataset", name=row["name"], description=row["description"],
                   revision=row["payload"]["sha256"], metadata=row["payload"])


@router.get("")
def gallery(request: Request, account: SignedIn) -> Gallery:
    with request.app.state.database.connect() as conn:
        rows = conn.execute("SELECT * FROM gallery_entry WHERE published ORDER BY created_at,id").fetchall()
    models, sources = [], []
    for row in rows:
        if row["kind"] == "architecture":
            models.append(Architecture(id=row["id"], name=row["name"], description=row["description"],
                                       version=row["version"], family=ENGINES[row["payload"]["engine"]], **row["payload"]))
        else:
            sources.append(source_item(row))
    return Gallery(architectures=models, sources=sources, storage="hdfs" if enabled() else "shared")


@router.post("/{source_id}/use")
def register_source(source_id: str, revision: str, request: Request, account: SignedIn) -> ExampleVersion:
    with request.app.state.database.connect() as conn:
        row = conn.execute("""SELECT * FROM gallery_entry WHERE id=%s AND kind='dataset'
                              AND published FOR SHARE""", (source_id,)).fetchone()
        if not row:
            raise HTTPException(404, "原始数据不存在或已下架")
        source = source_item(row)
        if revision != source.revision:
            raise HTTPException(409, "原始数据已更新，请刷新后重新选择")
        if source.metadata.get("storage") == "hdfs":
            if not enabled():
                raise HTTPException(503, "此数据版本需要 HDFS")
            path = f"hdfs-gallery/{source.revision}.jsonl"
        else:
            directory = publish(Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), source,
                                raw_bundle(source_id)[1], prefix="gallery")
            path = directory + "/raw.jsonl"
        asset_id = uuid5(account.id, f"gallery:{source_id}")
        version_id = uuid5(asset_id, source.revision)
        catalog.add_version(conn, asset_id=asset_id, version_id=version_id, owner_id=account.id,
                            kind="dataset", name=source.name + " · 原始数据", format="raw_dataset",
                            path=path, metadata=source.metadata)
    return ExampleVersion(asset_id=asset_id, id=version_id)


def inspect_rows(rows):
    preview, fields, count = [], [], 0
    try:
        for number, row in rows:
            if not isinstance(row, dict) or not row or len(row) > 64:
                raise ValueError(f"第 {number} 行必须是包含 1 至 64 个字段的对象")
            if any(not k.strip() or len(k) > 100 or k in {"__proto__", "prototype", "constructor"} for k in row):
                raise ValueError(f"第 {number} 行字段名无效")
            if not fields:
                fields = list(row)
            if row.keys() != set(fields):
                raise ValueError(f"第 {number} 行字段与首行不一致")
            encoded = json.dumps(row, ensure_ascii=False, allow_nan=False)
            if "\\u0000" in encoded:
                raise ValueError(f"第 {number} 行包含空字符")
            encoded.encode("utf-8")
            if count < 3:
                preview.append({k: (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))[:512]
                                for k, v in row.items()})
            count += 1
        if not count:
            raise ValueError("文件中没有有效记录")
    except (ValueError, RecursionError) as exc:
        raise HTTPException(422, f"请检查 JSONL 格式，{str(exc)[:150]}") from exc
    return dict(fields=fields, rows=count, preview=preview)


def upload(key, content):
    if not enabled():
        raise HTTPException(503, "HDFS 未启用，无法上传公共数据")
    raw = content.encode("utf-8")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "请使用分片接口上传超过 16 MiB 的文件")
    info = inspect_rows(jsonl_rows(raw))
    digest = sha256(raw).hexdigest()
    path = f"/traincloud/gallery/{digest}.jsonl"
    try:
        hdfs.publish(raw, path, len(raw))
        hdfs.download(path, None, digest)
    except (OSError, TransportError, hdfs.WebHDFSError, ValueError, KeyError) as exc:
        raise HTTPException(503, "HDFS 写入或回读校验失败，未更新目录") from exc
    return {"storage": "hdfs", "sha256": digest, "bytes": len(raw), **info,
            "source": {"provider": "traincloud-gallery", "corpus": key, "revision": digest}}


UPLOAD_COLUMNS = "id,draft,filename,size,chunk_size,fingerprint,uploaded,verified,state,error,result,updated_at"


@admin_router.get("")
def manage(request: Request, account: Admin):
    with request.app.state.database.connect() as conn:
        items = conn.execute("""SELECT id,kind,name,description,published,version,payload,updated_at
                                FROM gallery_entry ORDER BY created_at,id""").fetchall()
        uploads = conn.execute(f"""SELECT {UPLOAD_COLUMNS} FROM gallery_upload
            WHERE owner_id=%s AND scope='gallery' AND result IS NULL ORDER BY updated_at DESC""", (account.id,)).fetchall()
    return {"items": items, "engines": ENGINES, "hdfs": enabled(), "uploads": uploads}


@admin_router.post("")
def save(body: ArchitectureEdit | DatasetEdit, request: Request, account: Admin):
    key = body.id if body.id is not None else str(uuid4())
    db = request.app.state.database
    if isinstance(body, DatasetEdit) and body.upload_id:
        if body.content is not None:
            raise HTTPException(422, "不能同时提交分片和原文")
        with db.connect() as conn:
            session = conn.execute("""SELECT * FROM gallery_upload WHERE id=%s AND owner_id=%s AND scope='gallery' FOR UPDATE""",
                                   (UUID(body.upload_id), account.id)).fetchone()
            if not session or session["draft"]["id"] != body.id:
                raise HTTPException(404, "未找到该条目的上传记录")
            if session["result"]:
                return session["result"]
            if session["state"] != "ready":
                raise HTTPException(409, "请先完成分片上传与校验")
            payload = session["payload"]
            payload["source"] = dict(provider="traincloud-gallery", corpus=key, revision=payload["sha256"])
            payload.update(language=body.language.strip(), category=body.category.strip())
            result = save_entry(conn, body, key, payload, account.id)
            conn.execute("""UPDATE gallery_upload SET state='saved',result=%s,updated_at=clock_timestamp()
                            WHERE id=%s""", (Jsonb(result), session["id"]))
            return result
    current = None
    if body.id is not None:
        with db.connect() as conn:
            current = conn.execute("SELECT * FROM gallery_entry WHERE id=%s AND kind=%s",
                                   (key, body.kind)).fetchone()
        if not current:
            raise HTTPException(404, "未找到广场条目")
        if current["version"] != body.version:
            raise HTTPException(409, "条目已变更，请刷新后重试")
    if isinstance(body, ArchitectureEdit):
        payload = body.recipe.model_dump()
    else:
        if body.content is not None:
            payload = upload(key, body.content)
        elif current:
            payload = current["payload"]
        else:
            raise HTTPException(422, "请上传 JSONL 文件")
        payload.update(language=body.language.strip(), category=body.category.strip())
    with db.connect() as conn:
        return save_entry(conn, body, key, payload, account.id)


def save_entry(conn, body, key, payload, owner):
    values = (body.name.strip(), body.description.strip(), Jsonb(payload), owner, key)
    if body.id is not None:
        row = conn.execute("""UPDATE gallery_entry SET name=%s,description=%s,payload=%s,updated_by=%s,
            version=version+1,updated_at=clock_timestamp() WHERE id=%s AND version=%s AND kind=%s
            RETURNING id,version,published""", (*values, body.version, body.kind)).fetchone()
        if not row:
            raise HTTPException(409, "条目已变更，请刷新后重试")
        return row
    return conn.execute("""INSERT INTO gallery_entry(name,description,payload,updated_by,id,kind,published)
        VALUES (%s,%s,%s,%s,%s,%s,false) RETURNING id,version,published""", (*values, body.kind)).fetchone()


@admin_router.post("/{entry_id}/publication")
def publish_entry(entry_id: str, body: Publication, request: Request, account: Admin):
    with request.app.state.database.connect() as conn:
        row = conn.execute("""UPDATE gallery_entry SET published=%s,version=version+1,
            updated_at=clock_timestamp(),updated_by=%s WHERE id=%s AND version=%s
            RETURNING id,version,published""", (body.published, account.id, entry_id, body.version)).fetchone()
        if not row:
            raise HTTPException(409, "条目不存在或已变更，请刷新后重试")
        return row
