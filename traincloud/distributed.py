"""Two single-process CPU nodes sharing an attempt directory."""
import hashlib
import json
import os
import time
from contextlib import contextmanager
from datetime import timedelta
from ipaddress import ip_address

from transformers import TrainingArguments

from traincloud.artifacts import write_json


class CpuDDPArguments(TrainingArguments):
    @property
    def device(self):
        # Accelerate assigns cpu:0 to each local rank. Trainer passes this to
        # torch.load for distributed optimizer restore, which requires plain cpu.
        device = super().device
        if device.type == "cpu" and device.index is not None:
            import torch
            return torch.device("cpu")
        return device


@contextmanager
def process_group(directory, workers):
    if workers == 1:
        yield 0
        return
    import torch.distributed as dist

    rank = int(os.environ["JOB_COMPLETION_INDEX"])
    if workers != 2 or int(os.environ["WORLD_SIZE"]) != workers or rank not in range(workers):
        raise ValueError("Distributed Job size or rank mismatch")
    rendezvous = directory / "rendezvous.json"
    if rank == 0:
        write_json(rendezvous, {"address": os.environ["POD_IP"]})
    deadline = time.monotonic() + 180
    while not rendezvous.exists():
        if time.monotonic() > deadline:
            raise TimeoutError("Rank 0 did not publish its address")
        time.sleep(1)
    address = ip_address(json.loads(rendezvous.read_text())["address"])
    os.environ.update(RANK=str(rank), LOCAL_RANK="0", LOCAL_WORLD_SIZE="1",
                      MASTER_ADDR=str(address), MASTER_PORT="29500", ACCELERATE_USE_CPU="true")
    dist.init_process_group("gloo", timeout=timedelta(seconds=180))
    try:
        print(f"DDP rank={rank} world_size={workers} node={os.environ['NODE_NAME']}", flush=True)
        yield rank
    finally:
        dist.destroy_process_group()


def verify_replicas(trainer):
    import torch
    import torch.distributed as dist

    if not isinstance(trainer.model_wrapped, torch.nn.parallel.DistributedDataParallel):
        raise RuntimeError("Trainer did not activate DistributedDataParallel")
    digest = hashlib.sha256()
    for param in trainer.model.parameters():
        digest.update(param.detach().contiguous().view(-1).view(torch.uint8).numpy())
    reports = [None] * dist.get_world_size()
    dist.all_gather_object(reports, {"rank": dist.get_rank(), "node": os.environ["NODE_NAME"],
                                     "step": trainer.state.global_step, "sha256": digest.hexdigest()})
    if len({r["node"] for r in reports}) != len(reports) or len({(r["step"], r["sha256"]) for r in reports}) != 1:
        raise RuntimeError("DDP node placement or model synchronization check failed")
    return {"backend": dist.get_backend(), "world_size": len(reports), "replicas": reports}
