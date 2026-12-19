import unittest
from pydantic import ValidationError
from traincloud.workflow import StageRequest


class StrictTrainingConfigTests(unittest.TestCase):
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
