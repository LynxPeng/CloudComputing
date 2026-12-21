import json
import math
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from traincloud.metric_series import read_records, curve_bundle, curve_series


class MetricSeriesTests(unittest.TestCase):
    def test_partial_line_cursor_and_nonfinite(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'metrics.jsonl'
            path.write_text('{"step":1,"loss":2}\n{"step":2,"loss":NaN}\n{"step":3', encoding='utf-8')
            rows, cursor = read_records(path, after=0, limit=10)
            self.assertEqual(cursor, 2)
            self.assertIsNone(rows[1]['loss'])
            with path.open('a') as stream:
                stream.write(',"loss":1}\n')
            rows, cursor = read_records(path, after=cursor, limit=10)
            self.assertEqual([r['step'] for r in rows], [3])
            self.assertEqual(cursor, 3)

    def test_curves_keep_spikes_endpoints_and_missing_values(self):
        rows = [{'step': i, 'loss': 99 if i == 543 else 1, 'timestamp': '2026-12-05T00:00:00Z'} for i in range(1000)]
        rows.append({'step': 999, 'eval_loss': 2, 'invalid_metrics': ['loss', 'grad_norm']})
        result, invalid = curve_bundle(rows, keys=['loss', 'eval_loss', 'grad_norm'], max_points=40)
        loss = result['loss']
        self.assertLessEqual(len(loss['points']), 40)
        self.assertEqual(loss['count'], 1000)
        self.assertEqual(loss['points'][0]['step'], 0)
        self.assertEqual(loss['points'][-1]['step'], 999)
        self.assertEqual(max(p['value'] for p in loss['points']), 99)
        self.assertEqual(loss['invalid_steps'], [999])
        self.assertEqual(invalid, {'loss': [999], 'grad_norm': [999]})
        self.assertEqual(len(result['eval_loss']['points']), 1)
        self.assertEqual(curve_series(rows, keys=['eval_loss'], max_points=40)['eval_loss']['count'], 1)

    @patch("traincloud.training.time")
    def test_callback_records_real_gradients_without_changing_them(self, clock):
        # A warm optimizer can finish within one Windows clock tick.
        clock.monotonic.side_effect = [0., .1, .4, .5, .6]
        import torch
        from traincloud.training import training_recorder
        with TemporaryDirectory() as folder:
            model = torch.nn.Linear(2, 1, bias=False)
            with torch.no_grad():
                model.weight.copy_(torch.tensor([[3., 4.]]))
            model.weight.grad = torch.tensor([[0., 2.]])
            before = model.weight.grad.clone()
            args = SimpleNamespace(device=torch.device('cpu'), logging_steps=1)
            state = SimpleNamespace(global_step=0, is_world_process_zero=True, num_input_tokens_seen=0)
            recorder = training_recorder(Path(folder), Path(folder))
            recorder.on_train_begin(args, state, None)
            recorder.on_step_begin(args, state, None)
            recorder.on_pre_optimizer_step(args, state, None, model=model, optimizer=torch.optim.SGD(model.parameters(), lr=.1))
            state.global_step = 1
            state.num_input_tokens_seen = 8
            recorder.on_step_end(args, state, None)
            recorder.on_log(args, state, None, logs={'loss': 1., 'grad_norm': 3., 'learning_rate': .1})
            recorder.on_log(args, state, None, logs={'eval_loss': 2.})
            rows = [json.loads(line) for line in (Path(folder) / 'metrics.jsonl').read_text().splitlines()]
            self.assertAlmostEqual(rows[0]['parameter_norm'], 5.)
            self.assertAlmostEqual(rows[0]['grad_norm_post_clip'], 2.)
            self.assertAlmostEqual(rows[0]['grad_rms'], math.sqrt(2))
            self.assertEqual(rows[0]['grad_zero_fraction'], .5)
            self.assertEqual(rows[0]['learning_rate_used'], .1)
            self.assertEqual(rows[0]['tokens_per_second'], 16.)
            self.assertNotIn('grad_norm_post_clip', rows[1])
            self.assertTrue(torch.equal(before, model.weight.grad))
