"""Owner-scoped, resumable gallery uploads. Only HDFS holds the binary data."""
import logging
import time
from hashlib import sha256
from http.client import HTTPException as TransportError
from uuid import UUID, uuid4

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from psycopg.types.json import Jsonb
from starlette.concurrency import run_in_threadpool

from traincloud import hdfs
from traincloud.auth_api import Admin
from traincloud.gallery import DatasetInfo, UPLOAD_COLUMNS, enabled, inspect_rows
from traincloud.prepare_data import jsonl_stream

router = APIRouter(prefix="/api/admin/gallery/uploads")
CHUNK_SIZE = 4 * 1024**2
STORAGE_ERRORS = (OSError, TransportError, hdfs.WebHDFSError, ValueError, KeyError)
log = logging.getLogger(__name__)


class UploadStart(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    draft: DatasetInfo
    filename: str = Field(min_length=1, max_length=255, pattern=r"^[^/\\\x00]+$")
    size: int = Field(gt=0, le=1024**4)
    fingerprint: str = Field(pattern="^[0-9a-f]{64}$")


def require_hdfs():
    if not enabled():
        raise HTTPException(503, "HDFS 未启用，无法上传公共数据")


def directory(uid):
    return f"/traincloud/gallery/.upload-{uid}"


def owned(conn, uid, owner, lock=False):
    suffix = " FOR UPDATE" if lock else ""
    row = conn.execute(f"SELECT {UPLOAD_COLUMNS} FROM gallery_upload WHERE id=%s AND owner_id=%s" + suffix,
                       (uid, owner)).fetchone()
    if not row:
        raise HTTPException(404, "上传记录不存在")
    return row


@router.post("")
def start_upload(body: UploadStart, request: Request, account: Admin):
    """创建上传会话。文件指纹为按顺序拼接各分片的小写 SHA-256 十六进制字符串后再计算的 SHA-256。"""
    require_hdfs()
    with request.app.state.database.connect() as conn:
        if body.draft.id is not None and not conn.execute(
            "SELECT 1 FROM gallery_entry WHERE id=%s AND version=%s AND kind='dataset'",
            (body.draft.id, body.draft.version)
        ).fetchone():
            raise HTTPException(409, "条目已变更，请刷新后重试")
        return conn.execute(f"""INSERT INTO gallery_upload
            (id,owner_id,draft,filename,size,chunk_size,fingerprint) VALUES (%s,%s,%s,%s,%s,%s,%s)
            RETURNING {UPLOAD_COLUMNS}""", (uuid4(), account.id, Jsonb(body.draft.model_dump()),
                                            body.filename, body.size, CHUNK_SIZE, body.fingerprint)).fetchone()


@router.get("/{uid}")
def upload_status(uid: UUID, request: Request, account: Admin):
    """查询本人会话。uploaded 为已确认字节数，verified 为校验进度。ready 时可用 upload_id 保存目录。"""
    with request.app.state.database.connect() as conn:
        return owned(conn, uid, account.id)


def write_part(db, uid, owner, part, digest, raw):
    if sha256(raw).hexdigest() != digest:
        raise HTTPException(422, "分片摘要不匹配")
    with db.connect() as conn:
        row = owned(conn, uid, owner, True)
        offset = part * row["chunk_size"]
        if offset < row["uploaded"]:
            prior = conn.execute("SELECT digest FROM gallery_part WHERE upload_id=%s AND part=%s",
                                 (uid, part)).fetchone()
            if prior and prior["digest"] == digest:
                return row
            raise HTTPException(409, "该分片已写入且内容不同")
        if row["state"] != "uploading" or offset != row["uploaded"] or offset >= row["size"]:
            raise HTTPException(409, "分片顺序错误，请重新获取进度")
        if len(raw) != min(row["size"] - offset, row["chunk_size"]):
            raise HTTPException(422, "分片长度错误")
        try:
            # A crash before the SQL commit leaves an immutable, reusable part.
            hdfs.publish(raw, f"{directory(uid)}/{part}-{digest}", len(raw))
        except STORAGE_ERRORS as exc:
            raise HTTPException(503, "HDFS 写入失败，已确认分片可以续传") from exc
        conn.execute("INSERT INTO gallery_part VALUES (%s,%s,%s)", (uid, part, digest))
        return conn.execute(f"""UPDATE gallery_upload SET uploaded=uploaded+%s,updated_at=clock_timestamp()
                                WHERE id=%s RETURNING {UPLOAD_COLUMNS}""", (len(raw), uid)).fetchone()


@router.put("/{uid}/parts/{part}")
async def upload_part(uid: UUID, part: int, request: Request, account: Admin,
                      digest: str = Query(pattern="^[0-9a-f]{64}$")):
    """按序上传一片原始二进制，序号从 0 开始。同序号同摘要可安全重试。"""
    require_hdfs()
    if request.headers.get("content-type", "").split(";")[0] != "application/octet-stream":
        raise HTTPException(415, "请使用 application/octet-stream")
    if part < 0:
        raise HTTPException(422, "分片序号无效")
    data = bytearray()
    async for block in request.stream():
        if len(data) + len(block) > CHUNK_SIZE:
            raise HTTPException(413, "分片超过 4 MiB")
        data.extend(block)
    return await run_in_threadpool(write_part, request.app.state.database, uid, account.id, part, digest, bytes(data))


def remove_parts(uid):
    path = directory(uid)
    if hdfs.operation(path, "GETFILESTATUS"):
        if not hdfs.operation(path, "DELETE", "DELETE", recursive="true")["boolean"]:
            raise OSError("Temporary directory still exists")


def claim(conn, uid):
    # Session advisory lock is released on worker death. Progress updates commit independently.
    return conn.execute("SELECT pg_try_advisory_lock(hashtextextended(%s, 82)) AS ok", (str(uid),)).fetchone()["ok"]


@router.delete("/{uid}")
def discard_upload(uid: UUID, request: Request, account: Admin):
    """取消未保存的上传并移除专属分片目录。已发布的内容寻址文件不受影响。"""
    require_hdfs()
    with request.app.state.database.connect() as conn:
        if not claim(conn, uid) or owned(conn, uid, account.id, True)["result"]:
            raise HTTPException(409, "正在处理或已保存，无法取消")
        try:
            remove_parts(uid)
        except STORAGE_ERRORS as exc:
            raise HTTPException(503, "HDFS 暂时无法清理分片，请稍后重试") from exc
        conn.execute("DELETE FROM gallery_upload WHERE id=%s", (uid,))
    return {"discarded": True}


def assemble(conn, row):
    uid, size = row["id"], row["size"]
    folder = directory(uid)
    merged = folder + "/merged"
    parts = conn.execute("SELECT part,digest FROM gallery_part WHERE upload_id=%s ORDER BY part", (uid,)).fetchall()
    fingerprint = sha256("".join(p["digest"] for p in parts).encode()).hexdigest()
    if fingerprint != row["fingerprint"]:
        raise HTTPException(422, "文件指纹不匹配，请取消后重新上传")

    def progress(state, pos):
        conn.execute("""UPDATE gallery_upload SET state=%s,verified=%s,error=NULL,
                        updated_at=clock_timestamp() WHERE id=%s""", (state, pos, uid))

    def blocks():
        last = 0
        for part, info in enumerate(parts):
            digest = info["digest"]
            data = b"".join(hdfs.chunks(f"{folder}/{part}-{digest}"))
            if len(data) != min(row["chunk_size"], size-part*row["chunk_size"]) or sha256(data).hexdigest() != digest:
                raise HTTPException(422, f"分片 {part+1} 内容异常，请取消后重新上传")
            yield data
            if time.monotonic() - last > 1:
                progress("merging", min(size, (part+1)*row["chunk_size"]))
                last = time.monotonic()

    progress("merging", 0)
    hdfs.publish(blocks(), merged, size)
    progress("verifying", 0)
    checksum = sha256()

    def verified_blocks():
        pos = last = 0
        # Verify the actual merged bytes, including when a previous process completed CREATE.
        for index, block in enumerate(hdfs.chunks(merged, row["chunk_size"])):
            if index >= len(parts) or sha256(block).hexdigest() != parts[index]["digest"]:
                raise OSError("Merged file checksum mismatch")
            checksum.update(block)
            pos += len(block)
            if time.monotonic() - last > 1:
                progress("verifying", pos)
                last = time.monotonic()
            yield block
        if pos != size:
            raise OSError("Incomplete merged file")

    info = inspect_rows(jsonl_stream(verified_blocks()))
    digest = checksum.hexdigest()
    path = f"/traincloud/gallery/{digest}.jsonl"
    if not hdfs.operation(merged, "RENAME", "PUT", destination=path)["boolean"]:
        hdfs.download(path, None, digest)
    return dict(**info, sha256=digest, bytes=size, storage="hdfs")


def finish_upload(db, uid):
    with db.connect() as conn:
        conn.autocommit = True
        if not claim(conn, uid):
            return
        row = conn.execute("SELECT * FROM gallery_upload WHERE id=%s", (uid,)).fetchone()
        if not row or row["state"] in ("ready", "saved", "invalid"):
            return
        try:
            payload = assemble(conn, row)
            conn.execute("""UPDATE gallery_upload SET state='ready',verified=size,payload=%s,
                            updated_at=clock_timestamp() WHERE id=%s""", (Jsonb(payload), uid))
        except HTTPException as exc:
            conn.execute("UPDATE gallery_upload SET state='invalid',error=%s WHERE id=%s", (exc.detail, uid))
            return
        except Exception:
            log.exception("Gallery upload %s failed", uid)
            conn.execute("UPDATE gallery_upload SET state='failed',error=%s WHERE id=%s",
                         ("HDFS 合并或校验中断，请重试", uid))
            return
        try:
            remove_parts(uid)
            conn.execute("DELETE FROM gallery_part WHERE upload_id=%s", (uid,))
        except STORAGE_ERRORS:
            log.warning("Pending gallery part cleanup %s", uid, exc_info=True)


@router.post("/{uid}/complete", status_code=202)
def complete_upload(uid: UUID, request: Request, account: Admin, background: BackgroundTasks):
    """全部分片确认后，异步合并、回读校验并检查 JSONL。重复提交可恢复中断的合并。"""
    require_hdfs()
    db = request.app.state.database
    with db.connect() as conn:
        row = owned(conn, uid, account.id, True)
        if row["uploaded"] != row["size"] or row["state"] == "invalid":
            raise HTTPException(409, row["error"] or "尚有分片未上传")
        if row["state"] not in ("saved", "ready"):
            if row["state"] == "failed":
                conn.execute("UPDATE gallery_upload SET state='uploading',error=NULL WHERE id=%s", (uid,))
            background.add_task(finish_upload, db, uid)
    return {"id": uid}
