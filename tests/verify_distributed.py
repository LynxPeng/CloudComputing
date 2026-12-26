"""Submit and resume a real two-node CPU training task using official offline assets."""
import json
import sys
import time
from decimal import Decimal, ROUND_HALF_UP
from urllib.request import Request

from verify_session import session_opener


def verify(call):
    stage = "continue-pretrain"
    fields = call("training/config-schema/" + stage)["schema"]["properties"]
    assert {"workers", "dataset_storage"} <= fields.keys()
    examples = {row["id"]: row["revision"] for row in call("examples")}

    def select(key):
        return call(f"examples/{key}/use?revision={examples[key]}", {})["id"]

    def train(payload, first_step):
        task = call("tasks", {"stage": stage, **payload})["id"]
        print("Submitted", task, flush=True)
        deadline = time.monotonic() + 360
        while time.monotonic() < deadline:
            row = call("tasks/" + task)
            if row["status"] == "succeeded":
                break
            if row["status"] in {"failed", "blocked", "canceled"}:
                raise RuntimeError((task, row["status"], row["message"]))
            time.sleep(2)
        else:
            raise TimeoutError(task)
        result = row["result"]
        assert result["first_step"] == first_step and result["steps"] == 6
        assert result["sample_source"] == "hdfs" and result["hdfs"]["train"]["bytes"] > 0
        assert result["distributed"]["backend"] == "gloo"
        replicas = result["distributed"]["replicas"]
        assert len(replicas) == 2 and len({r["node"] for r in replicas}) == 2
        assert {r["step"] for r in replicas} == {6} and len({r["sha256"] for r in replicas}) == 1
        item = next(i for i in call("billing?limit=100")["items"] if i["run_id"] == task)
        rates = item["rates"]
        assert item["cpu_cores"] == 2 and item["memory_mib"] == 3584 and item["disk_mib"] == 8192
        hourly = 2 * rates["cpu"] + Decimal("3.5") * rates["memory"] + 8 * rates["disk"]
        charge = (hourly * Decimal(item["seconds"]) / 3600).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
        assert Decimal(item["credits"]) == charge
        print(json.dumps({"id": task, "replicas": replicas, "first_step": first_step,
                          "hdfs": result["hdfs"], "seconds": item["seconds"], "credits": item["credits"]}), flush=True)
        return row

    original = train({"inputs": {"model": select("nano-gpt"), "dataset": select("tiny-shakespeare")},
                      "config": {"workers": 2, "dataset_storage": "hdfs", "steps": 6, "save_steps": 3,
                                 "sequence_length": 32, "eval_strategy": "no"}}, 1)
    checkpoint = next(v for v in original["outputs"] if v["format"] == "checkpoint" and v["step"] == 3)
    resumed = train({"resume_checkpoint_id": checkpoint["id"]}, 4)
    assert original["result"]["hdfs"] == resumed["result"]["hdfs"]
    assert (original["result"]["distributed"]["replicas"][0]["sha256"]
            == resumed["result"]["distributed"]["replicas"][0]["sha256"])
    return original, resumed


def main(base):
    session = session_opener(base)

    def call(path, payload=None):
        data = json.dumps(payload).encode() if payload is not None else None
        request = Request(f"{base}/api/{path}", data, {"Content-Type": "application/json"})
        with session.open(request, timeout=30) as response:
            return json.load(response) if response.status != 204 else None

    try:
        verify(call)
    finally:
        call("auth/logout", {})


if __name__ == "__main__":
    main(sys.argv[1].rstrip("/"))
