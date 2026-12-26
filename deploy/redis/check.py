"""Run with python - inside the TrainCloud API Pod. Does not print credentials or tenant content."""
import time
import uuid
from redis.exceptions import NoPermissionError
from traincloud.hot_cache import HotCache, cache

key = cache.key("probe", uuid.uuid4())
cache.put(key, {"value": 1}, 2)
assert cache.get(key) == {"value": 1}
assert HotCache(cache.addresses).get(key) == {"value": 1}
print("shared cache hit", cache.client.connection_pool.get_master_address())
try:
    cache.client.get("outside-cache-prefix")
except NoPermissionError:
    print("ACL boundary verified")
else:
    raise AssertionError("Unexpected permission outside tc:v1:*")
offline = HotCache("127.0.0.1:1")
start = time.monotonic()
assert offline.get(key) is None and offline.failures == 1
assert offline.get(key) is None and offline.failures == 1
print("unreachable Sentinel fallback", round(time.monotonic()-start, 3))
time.sleep(2.1)
assert cache.get(key) is None
print("expiry verified")
