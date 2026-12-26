"""Redis is optional. A missed or unavailable key always goes to the source of truth."""
import hashlib
import json
import logging
import os
import threading
import time

log = logging.getLogger(__name__)
MAX_BYTES = 512 * 1024


def connect(addresses):
    from redis.backoff import NoBackoff
    from redis.retry import Retry
    from redis.sentinel import Sentinel

    endpoints = []
    for address in addresses.split(","):
        host, port = address.strip().rsplit(":", 1)
        endpoints.append((host, int(port)))
    options = dict(username="cache", password=os.environ["REDIS_PASSWORD"],
                   socket_connect_timeout=0.12, socket_timeout=0.18,
                   retry=Retry(NoBackoff(), 0), max_connections=32)
    sentinel = Sentinel(endpoints, min_other_sentinels=1, sentinel_kwargs=options, **options)
    return sentinel.master_for("traincloud")


class HotCache:
    def __init__(self, addresses):
        self.addresses = addresses
        self.client = None
        self.lock = threading.Lock()
        self.retry_at = self.refresh_at = 0
        self.failures = 0

    def _command(self, operation, *args, **kwargs):
        if not self.addresses or time.monotonic() < self.retry_at:
            return None
        try:
            from redis.exceptions import RedisError
        except ImportError:
            self._failed("missing redis-py")
            return None
        try:
            if time.monotonic() >= self.refresh_at:
                # Only one request probes Sentinel after an outage. Others use the DB.
                if not self.lock.acquire(blocking=False):
                    return None
                try:
                    if time.monotonic() < self.retry_at:
                        return None
                    if self.client is None:
                        self.client = connect(self.addresses)
                    if time.monotonic() >= self.refresh_at:
                        self.client.connection_pool.get_master_address()
                        self.refresh_at = time.monotonic() + 2
                finally:
                    self.lock.release()
            result = getattr(self.client, operation)(*args, **kwargs)
        except (RedisError, OSError, KeyError, ValueError) as exc:
            self._failed(type(exc).__name__)
            return None
        if self.failures:
            log.info("Redis cache online")
            self.failures = 0
        return result

    def _failed(self, reason):
        with self.lock:
            if time.monotonic() >= self.retry_at:
                self.failures += 1
                self.retry_at = time.monotonic() + min(2 ** min(self.failures - 1, 3), 8)
                self.refresh_at = 0
                if self.failures == 1:
                    log.warning("Redis unavailable (%s), reading authoritative sources", reason)

    @staticmethod
    def key(bucket, *parts):
        raw = json.dumps(parts, default=str, separators=(",", ":")).encode()
        return f"tc:v1:{bucket}:" + hashlib.sha256(raw).hexdigest()

    def get(self, key):
        raw = self._command("get", key)
        if raw and len(raw) <= MAX_BYTES:
            try:
                return json.loads(raw)
            except (ValueError, RecursionError):
                pass
        return None

    def put(self, key, value, seconds):
        if not self.addresses or seconds <= 0:
            return
        try:
            raw = json.dumps(value, default=str, allow_nan=False, separators=(",", ":"),
                             ensure_ascii=False).encode()
        except (TypeError, ValueError, RecursionError):
            return
        if len(raw) <= MAX_BYTES:
            self._command("set", key, raw, px=max(1, int(seconds * 1000)))


cache = HotCache(os.getenv("REDIS_SENTINELS"))
