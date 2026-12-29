import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from traincloud.official_examples import bundle, publish
from traincloud.training import run_training
from traincloud.workflow import StageRequest


class AdapterTests(unittest.TestCase):
    def test_opt_in_and_stage_checks(self):
        for stage in ("sft", "continue-pretrain"):
            StageRequest(stage=stage, config={"training_method": "lora", "lora_targets": ["c_attn"]})
            StageRequest(stage=stage, config={"training_method": "qlora"})
            for bad in [{"lora_rank": 4}, {"training_method": "other"},
                        {"training_method": "lora", "lora_rank": 0},
                        {"training_method": "lora", "lora_dropout": 1},
                        {"training_method": "lora", "lora_targets": [""]}]:
                with self.subTest(stage=stage, bad=bad), self.assertRaises(ValueError):
                    StageRequest(stage=stage, config=bad)
        for stage in ("pretrain", "grpo"):
            with self.assertRaises(ValueError):
                StageRequest(stage=stage, config={"training_method": "lora"})

    @patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1")
    def test_frozen_base_merged_weights_and_exact_resume(self):
        import torch
        from safetensors.torch import load_file
        from transformers import AutoModelForCausalLM
        from traincloud.artifacts import checkpoint_manifest

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            for method, key, stage, targets in [
                ("lora", "nano-gpt", "sft", ["c_attn"]),
                ("qlora", "micro-bert", "continue-pretrain", ["query", "value"]),
            ]:
                source = publish(root, *bundle(key))
                request = {"stage": stage, "inputs": {
                    "model": {"id": "base", "format": "model", "path": source},
                    "dataset": {"id": "data", "format": "prepared_dataset", "path": publish(root, *bundle("addition"))}},
                    "config": {"training_method": method, "steps": 3, "learning_rate": .01,
                               "sequence_length": 32, "eval_strategy": "no", "lora_targets": targets,
                               "lora_rank": 2, "lora_alpha": 4, "lora_dropout": .1,
                               "gradient_checkpointing": True, "save_steps": 1}}
                with self.subTest(method=method):
                    out = root / method
                    out.mkdir()
                    result = run_training(root, out, request)
                    self.assertEqual(result["training_method"], method)
                    self.assertEqual(result["parameters"], bundle(key)[0].metadata["parameters"])
                    config = result["effective_config"]["data"]["adapter"]
                    self.assertLess(config["trainable_parameters"], result["parameters"])
                    self.assertEqual(config["rank"], 2)
                    if method == "qlora":
                        self.assertEqual(config["quantization"], "nf4")
                        self.assertLess(config["quantized_bytes"], config["quantized_parameters"])
                    base = AutoModelForCausalLM.from_pretrained(root / source, local_files_only=True)
                    final = AutoModelForCausalLM.from_pretrained(root / result["model"], local_files_only=True)
                    torch.testing.assert_close(final.get_input_embeddings().weight, base.get_input_embeddings().weight,
                                               atol=0, rtol=0)
                    if method == "lora":
                        self.assertFalse(torch.equal(base.transformer.h[0].attn.c_attn.weight,
                                                     final.transformer.h[0].attn.c_attn.weight))
                        torch.testing.assert_close(base.transformer.h[0].mlp.c_proj.weight, final.transformer.h[0].mlp.c_proj.weight)
                    snapshot = out / "published-checkpoints" / "checkpoint-1"
                    self.assertTrue(checkpoint_manifest(snapshot))
                    AutoModelForCausalLM.from_pretrained(snapshot, local_files_only=True)
                    low_rank = load_file(snapshot / "low_rank.safetensors")
                    self.assertEqual(sum(x.numel() for x in low_rank.values()), config["trainable_parameters"])
                    self.assertTrue(any(t.abs().sum() > 0 for k, t in low_rank.items() if k.endswith("lora_B")))
                    request["resume_checkpoint"] = snapshot.relative_to(root).as_posix()
                    dest = out / "resumed"
                    dest.mkdir()
                    resumed = run_training(root, dest, request)
                    self.assertEqual(resumed["first_step"], 2)
                    restored = AutoModelForCausalLM.from_pretrained(root / resumed["model"], local_files_only=True)
                    for k, tensor in final.state_dict().items():
                        torch.testing.assert_close(tensor, restored.state_dict()[k], atol=1e-6, rtol=1e-6)
                    (snapshot / "low_rank.safetensors").unlink()
                    self.assertFalse(checkpoint_manifest(snapshot))

    def test_only_adapter_parameters_train_and_nf4_packs_two_weights_per_byte(self):
        import torch
        from transformers import LlamaConfig, LlamaForCausalLM
        from traincloud.adapters import apply_adapters
        model = LlamaForCausalLM(LlamaConfig(hidden_size=32, intermediate_size=64, num_attention_heads=2,
                                             num_hidden_layers=1, vocab_size=32))
        with self.assertRaisesRegex(ValueError, "bad_layer"):
            apply_adapters(model, {"training_method": "lora", "lora_targets": ["bad_layer"]})
        apply_adapters(model, {"training_method": "qlora", "lora_targets": ["q_proj"], "lora_rank": 2})
        self.assertEqual(sum(x.numel() for x in model.parameters() if x.requires_grad), 128)
        projection = model.model.layers[0].self_attn.q_proj
        self.assertEqual(projection.packed.dtype, torch.uint8)
        self.assertEqual(projection.packed.numel(), 512)
        self.assertTrue(all("lora_" in k for k, v in model.named_parameters() if v.requires_grad))
        tokens = torch.tensor([[1, 2, 3, 4]])
        model(input_ids=tokens, labels=tokens).loss.backward()
        self.assertGreater(projection.lora_B.grad.abs().sum(), 0)
