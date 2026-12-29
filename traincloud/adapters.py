"""Low-rank training with portable, merged HF snapshots and separate resume state."""
import math
from pathlib import Path

import torch
from safetensors import safe_open
from safetensors.torch import save_file
from torch import nn
from torch.nn import functional as F
from torch.utils.checkpoint import checkpoint
from transformers import Trainer
from transformers.pytorch_utils import Conv1D

from traincloud.training_config import Adaptable


# NormalFloat quantiles with an exact zero and asymmetric halves (Dettmers et al., 2023).
NF4 = (-1., -.6961928, -.52507305, -.39491749, -.28444138, -.18477343, -.09105004, 0.,
       .0795803, .1609302, .2461123, .33791524, .44070983, .562617, .72295684, 1.)


class Projection(nn.Module):
    def __init__(self, layer, options, target):
        super().__init__()
        self.transposed = isinstance(layer, Conv1D)
        weight = layer.weight.detach()
        weight = weight.T if self.transposed else weight
        self.out_features, self.in_features = self.shape = weight.shape
        self.bias = layer.bias
        if options.training_method == "qlora":
            self._pack(weight.float())
        else:
            self.register_buffer("base", weight)
        if target:
            r = options.lora_rank
            self.scaling = options.lora_alpha / r
            self.dropout = nn.Dropout(options.lora_dropout)
            self.lora_A = nn.Parameter(weight.new_empty(r, self.in_features))
            self.lora_B = nn.Parameter(weight.new_zeros(self.out_features, r))
            nn.init.kaiming_uniform_(self.lora_A, a=math.sqrt(5))

    def _pack(self, weight):
        # One absmax per 64 values. Compress the centered scales in groups of 256.
        code = weight.new_tensor(NF4)
        blocks = F.pad(weight.flatten(), (0, -weight.numel() % 64)).view(-1, 64)
        scales = blocks.abs().amax(1)
        values = blocks / scales[:, None].clamp_min(1e-30)
        indices = torch.bucketize(values, (code[1:] + code[:-1]) / 2, out_int32=True).byte().flatten()
        self.register_buffer("packed", (indices[::2] << 4) | indices[1::2])
        self.register_buffer("code", code)
        self.register_buffer("offset", scales.mean())
        centered = F.pad(scales - self.offset, (0, -scales.numel() % 256)).view(-1, 256)
        step = centered.abs().amax(1, keepdim=True).clamp_min(1e-30) / 127
        self.register_buffer("step", step)
        self.register_buffer("scales", (centered / step).round().to(torch.int8).flatten()[:len(scales)].clone())

    def unpack(self):
        if hasattr(self, "base"):
            return self.base
        codes = torch.stack((self.packed >> 4, self.packed & 15), dim=1).view(-1, 64)
        scales = self.offset + self.scales * self.step.repeat_interleave(256)[:len(self.scales)]
        values = self.code[codes.int()] * scales[:, None].clamp_min(0)
        return values.flatten()[:self.shape.numel()].view(self.shape)

    def _linear(self, x):
        return F.linear(x, self.unpack(), self.bias)

    def forward(self, x):
        # Recompute quantized matrices on backward instead of retaining a full dequantized model.
        if hasattr(self, "packed") and x.requires_grad:
            out = checkpoint(self._linear, x, use_reentrant=False, preserve_rng_state=False)
        else:
            out = self._linear(x)
        if hasattr(self, "lora_A"):
            out = out + self.scaling * F.linear(F.linear(self.dropout(x), self.lora_A), self.lora_B)
        return out

    def merged(self):
        weight = self.unpack()
        if hasattr(self, "lora_A"):
            weight = weight + (self.lora_B @ self.lora_A) * self.scaling
        return (weight.T if self.transposed else weight).contiguous().cpu()


def apply_adapters(model, config):
    options = Adaptable.model_validate({k: v for k, v in config.items() if k in Adaptable.model_fields})
    layers = {name: layer for name, layer in model.named_modules()
              if isinstance(layer, (nn.Linear, Conv1D)) and layer is not model.get_output_embeddings()}
    names = {name.split(".")[-1] for name in layers}
    targets = set(options.lora_targets or names)
    if not targets or targets - names:
        raise ValueError(f"Unknown LoRA targets {sorted(targets - names)}. Available: {sorted(names)}")
    model.requires_grad_(False)
    summary = dict(rank=options.lora_rank, alpha=options.lora_alpha, dropout=options.lora_dropout,
                   targets=sorted(targets), quantization=None, quantized_parameters=0, quantized_bytes=0)
    for name in list(layers):
        target = name.split(".")[-1] in targets
        if target or options.training_method == "qlora":
            projection = Projection(layers.pop(name), options, target)
            model.set_submodule(name, projection)
            if hasattr(projection, "packed"):
                summary["quantization"] = "nf4"
                summary["quantized_parameters"] += projection.shape.numel()
                summary["quantized_bytes"] += sum(b.nbytes for b in projection.buffers())
    summary["trainable_parameters"] = sum(p.numel() for p in model.parameters() if p.requires_grad)
    return summary


class AdapterTrainer(Trainer):
    @torch.no_grad()
    def _save(self, output_dir=None, state_dict=None):
        directory = Path(output_dir or self.args.output_dir)
        state = self.model.state_dict()
        for name, layer in self.model.named_modules():
            if isinstance(layer, Projection):
                for key in layer.state_dict():
                    state.pop(f"{name}.{key}")
                state[f"{name}.weight"] = layer.merged()
                if layer.bias is not None:
                    state[f"{name}.bias"] = layer.bias.detach()
        super()._save(str(directory), state_dict=state)
        if directory.parent == Path(self.args.output_dir):
            save_file({k: p.detach().cpu() for k, p in self.model.named_parameters() if p.requires_grad},
                      directory / "low_rank.safetensors", metadata=self.adapter_identity)

    @torch.no_grad()
    def _load_from_checkpoint(self, resume_from_checkpoint, model=None):
        # The original immutable base has already been loaded. Never apply A/B twice.
        params = {k: p for k, p in self.model.named_parameters() if p.requires_grad}
        with safe_open(Path(resume_from_checkpoint) / "low_rank.safetensors", framework="pt") as state:
            if state.metadata() != self.adapter_identity or set(state.keys()) != params.keys():
                raise ValueError("Adapter checkpoint, base version or training method mismatch")
            for key, param in params.items():
                value = state.get_tensor(key)
                if param.shape != value.shape:
                    raise ValueError(f"Adapter shape mismatch for {key}")
                param.copy_(value)
