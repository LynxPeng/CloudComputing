"""Exercise real CUDA optimization and checkpoint round trips in a small Job."""

import argparse
import os
import time
from pathlib import Path

import torch
from torch import nn


class TinyLanguageModel(nn.Module):
    def __init__(self):
        super().__init__()
        self.tokens = nn.Embedding(128, 128)
        self.positions = nn.Embedding(32, 128)
        layer = nn.TransformerEncoderLayer(128, 4, 256, batch_first=True, dropout=0)
        self.decoder = nn.TransformerEncoder(layer, 2)
        self.output = nn.Linear(128, 128, bias=False)
        self.register_buffer("causal_mask", torch.ones(32, 32, dtype=torch.bool).triu(1))

    def forward(self, tokens):
        positions = torch.arange(tokens.size(1), device=tokens.device)
        hidden = self.tokens(tokens) + self.positions(positions)
        return self.output(self.decoder(hidden, mask=self.causal_mask, is_causal=True))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", required=True)
    parser.add_argument("--hold", choices=("yes", "no"), required=True)
    parser.add_argument("--parent", default="")
    args = parser.parse_args()

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is required for this verification")
    torch.set_num_threads(1)
    torch.manual_seed(42)
    print(f"CUDA {torch.__version__} {torch.version.cuda} {torch.cuda.get_device_name(0)}")
    root = Path("/artifacts")
    output = root / args.run
    output.mkdir()
    model = TinyLanguageModel().cuda()
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3)
    if args.parent:
        parent = torch.load(root / args.parent / "checkpoint.pt", weights_only=True)
        model.load_state_dict(parent["model"])
        if parent["step"] < 1 or not parent["optimizer"]["state"]:
            raise RuntimeError("Parent lacks optimizer progress")
        print(f"PARENT_RESTORED {args.parent} {parent['step']}")

    initial_weights = model.output.weight.detach().clone()
    limit = time.monotonic() + float(os.environ.get("SMOKE_GATE_SECONDS", "900"))
    step = 0
    while step < 12 or (args.hold == "yes" and not (output / "release").is_file()):
        if time.monotonic() >= limit:
            raise TimeoutError("Training release timed out")
        samples = torch.randint(0, 128, (8, 33), device="cuda")
        samples[:, 1:] = (samples[:, :1] + torch.arange(1, 33, device="cuda")) % 128
        optimizer.zero_grad(set_to_none=True)
        scores = model(samples[:, :-1])
        loss = nn.functional.cross_entropy(scores.flatten(0, 1), samples[:, 1:].flatten())
        if not torch.isfinite(loss):
            raise RuntimeError("Nonfinite CUDA loss")
        loss.backward()
        optimizer.step()
        step += 1
        if step == 1 or step % 5 == 0:
            print(f"STEP {step} {time.time():.3f} {loss.item():.6f}")
        if args.hold == "yes":
            time.sleep(0.1)

    if torch.equal(initial_weights, model.output.weight):
        raise RuntimeError("CUDA optimizer did not change the weights")
    checkpoint = output / "checkpoint.pt"
    temporary = checkpoint.with_suffix(".tmp")
    torch.save({"model": model.state_dict(), "optimizer": optimizer.state_dict(),
                "step": step, "cpu_rng": torch.get_rng_state(),
                "cuda_rng": torch.cuda.get_rng_state()}, temporary)
    temporary.replace(checkpoint)
    restored = torch.load(checkpoint, weights_only=True)
    model.load_state_dict(restored["model"])
    optimizer.load_state_dict(restored["optimizer"])
    print(f"CHECKPOINT_OK {step} peak_allocated={torch.cuda.max_memory_allocated()}")


if __name__ == "__main__":
    main()
