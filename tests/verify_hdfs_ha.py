"""Run inside a trusted WebHDFS-enabled worker during a controlled HA drill."""
import hashlib
import json
import time
from datetime import datetime, timezone
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from traincloud.hdfs import NAMENODES, download, publish


def active():
    states = []
    for host in NAMENODES:
        conn = HTTPConnection(host, 9870, timeout=2)
        try:
            conn.request("GET", "/isActive")
            if conn.getresponse().status == 200:
                states.append(host.split(".")[0])
        except OSError:
            pass
        finally:
            conn.close()
    return states


def drill():
    folder = f"/traincloud/datasets/ha-test-{uuid4()}"
    before = active()
    assert len(before) == 1, before
    print("Initial active", before[0], folder, flush=True)
    with TemporaryDirectory() as local:
        source = Path(local) / "input"
        source.write_bytes(uuid4().bytes * 4096)
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        publish(source, folder + "/before", source.stat().st_size)
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            start = time.monotonic()
            path = Path(local) / str(uuid4())
            download(folder + "/before", path, digest)
            states = active()
            print(json.dumps({"at": datetime.now(timezone.utc).isoformat(), "active": states,
                              "read_seconds": round(time.monotonic() - start, 3)}), flush=True)
            if len(states) == 1 and states != before:
                source.write_bytes(uuid4().bytes * 4096)
                publish(source, folder + "/after", source.stat().st_size)
                download(folder + "/after", Path(local) / "new", hashlib.sha256(source.read_bytes()).hexdigest())
                print("PASS read across failover and verified new write", states[0], folder, flush=True)
                return
            time.sleep(1)
        raise TimeoutError("No leadership change observed")


if __name__ == "__main__":
    drill()
