import unittest
from pydantic import ValidationError
from traincloud.workflow import StageRequest


class StrictTrainingConfigTests(unittest.TestCase):
    def test_reject_bad_reward_and_data_options_before_scheduling(self):
        for rewards in ([], [{"type": "unique_characters"}] * 9,
                        [{"type": "unique_characters", "weight": float("inf")}],
                        [{"type": "exact_match", "target_field": " "}],
                        [{"type": "unique_characters", "weight": 0}],
                        [{"type": "unique_characters", "weight": "bad"}],
                        [{"type": "exact_match", "weight": True}]):
            with self.subTest(rewards=rewards), self.assertRaises(ValidationError):
                StageRequest(stage="grpo", config={"rewards": rewards})
        for config in ({"shuffel": False}, {"fields": {}}, {"fields": {"text": " "}},
                       {"seed": True}, {"test_fraction": "0.1"}, {"validation_fraction": .6, "test_fraction": .8}):
            with self.subTest(config=config), self.assertRaises(ValidationError):
                StageRequest(stage="prepare-data", config=config)

    def test_plugin_entry_is_checked_without_executing_module(self):
        import os
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        from uuid import uuid4
        from traincloud.rewards import plugin_entry
        with TemporaryDirectory() as d, patch.dict(os.environ, ALLOW_PYTHON_REWARDS="true"):
            root = Path(d)
            key = str(uuid4())
            entry = {"type": "python", "plugin_id": key}
            with self.assertRaises(ValueError):
                plugin_entry(root, entry)
            (root / "plugins").mkdir()
            (root / "plugins" / f"{key}.py").write_text("raise RuntimeError()\ndef score(**kw): pass\n")
            with self.assertRaises(ValueError):
                plugin_entry(root, entry)
            self.assertEqual(plugin_entry(root, {**entry, "function": "score"})[1], "score")

    def test_worker_entry_needs_no_training_or_control_packages(self):
        import subprocess
        import sys
        subprocess.run([sys.executable, "-S", "-m", "traincloud.worker", "--help"],
                       check=True, capture_output=True)

    def test_unknown_and_stage_inapplicable_parameters_rejected(self):
        for stage, values in [('sft', {'learing_rate': .1}), ('pretrain', {'lora_rank': 4}),
                              ('sft', {'text_field': 'body'}), ('grpo', {'eval_steps': 3}), ('grpo', {'data_seed': 23}),
                              ('pretrain', {'steps': True}), ('pretrain', {'bf16': True, 'fp16': True}),
                              ('pretrain', {'warmup_steps': 2, 'warmup_ratio': .1})]:
            with self.subTest(stage=stage, values=values), self.assertRaises(ValidationError):
                StageRequest(stage=stage, config=values)

    def test_arguments_are_mapped_and_effective_defaults_resolved(self):
        from traincloud.training_config import trainer_options
        config = {'steps': 8, 'learning_rate': .002, 'gradient_accumulation': 2,
                  'weight_decay': .04, 'adam_beta1': .8, 'adam_beta2': .95,
                  'adam_epsilon': 1e-7, 'lr_scheduler_type': 'cosine', 'warmup_steps': 2,
                  'max_grad_norm': .5, 'gradient_checkpointing': True,
                  'eval_steps': 2, 'eval_batch_size': 3, 'save_steps': 4, 'save_total_limit': 3}
        args = trainer_options('sft', config, has_validation=True)
        self.assertEqual(args['max_steps'], 8)
        self.assertEqual(args['gradient_accumulation_steps'], 2)
        self.assertEqual(args['per_device_eval_batch_size'], 3)
        for key in ('weight_decay','adam_beta1','adam_beta2','adam_epsilon','lr_scheduler_type',
                    'warmup_steps','max_grad_norm','gradient_checkpointing','eval_steps','save_steps','save_total_limit'):
            self.assertEqual(args[key], config[key])
        with self.assertRaises(ValueError):
            trainer_options('sft', config, has_validation=False)
