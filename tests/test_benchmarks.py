import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from traincloud.evaluation import evaluate
from traincloud.official_examples import bundle, publish
from traincloud.workflow import StageRequest


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1"))
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.model = {"id":"base", "format":"model", "path":publish(self.root, *bundle("nano-gpt"))}

    def evaluate(self, key, **kwargs):
        config = {"metric":key, **kwargs}
        StageRequest(stage="evaluate", config=config)
        dataset = {"id":"test-data", "format":"prepared_dataset", "path":publish(self.root, *bundle(key))}
        return evaluate(self.root, self.root, {"config":config,
                        "inputs":{"model": self.model, "baseline":self.model, "dataset":dataset}})

    def test_real_previews_and_baseline_use_the_same_questions(self):
        for metric, split, subject in (("mmlu", "test", "high_school_geography"),
                                       ("ceval", "validation", "middle_school_mathematics"),
                                       ("gsm8k", "test", "gsm8k")):
            with self.subTest(metric=metric):
                result = self.evaluate(metric, max_samples=2, **({"max_new_tokens":4} if metric=="gsm8k" else {}))
                self.assertEqual(result["split"], split)
                self.assertEqual(result["primary_metric"], "accuracy")
                self.assertTrue(result["sample_only"])
                self.assertEqual(result["metrics"], result["baseline"]["metrics"])
                scores = result["metrics"]
                self.assertEqual(scores["samples"], 2)
                self.assertEqual(scores["subjects"][subject]["samples"], 2)
                self.assertEqual(scores["accuracy"], scores["correct"] / 2)
                self.assertEqual(scores["accuracy"], scores["macro_accuracy"])
                if metric == "gsm8k":
                    self.assertIn("unparsed", scores)
                report = json.loads((self.root / result["report"]).read_text(encoding="utf8"))
                self.assertEqual(report["source"]["example_id"], metric)

    def test_context_overflow_and_missing_labels_fail_instead_of_biasing_scores(self):
        with self.assertRaisesRegex(ValueError, "context"):
            self.evaluate("mmlu", max_samples=1, few_shot=5)
        from traincloud.benchmarks import question
        row = {"question":"What?", "A":"1", "B":"2", "C":"3", "D":"4"}
        for value in (None,"","E",False):
            with self.assertRaises(ValueError):
                question("ceval", {**row, "answer":value}, "math")
        with self.assertRaises(ValueError):
            question("mmlu", {"question":"a","choices":["A","B","C"],"answer":0}, "math")

    def test_few_shot_uses_only_other_train_questions_for_the_same_subject(self):
        from traincloud.benchmarks import benchmark_rows
        def row(name, subject, label):
            return {"question":name, "subject":subject, "answer":label, "choices":["x","y","z","w"]}
        train = [row("unrelated", "math", 2), row("exam", "history", 3), row("sample", "history", 1)]
        path = self.root / "train.jsonl"
        path.write_text("\n".join(json.dumps(x) for x in train))
        opts = {"metric":"mmlu","few_shot":1,"prompt_style":"standard"}
        result = list(benchmark_rows(self.root, [row("exam", "history", 0)], opts, {}))
        [(prompt, label, subject)] = result
        self.assertEqual((label, subject), ("A","history"))
        self.assertEqual(prompt.count("exam"), 1)
        self.assertIn("sample", prompt)
        self.assertNotIn("unrelated", prompt)
        self.assertIn("Answer: B", prompt)
        self.assertTrue(prompt.endswith("Answer:"))
        with self.assertRaisesRegex(ValueError, "demonstrations"):
            list(benchmark_rows(self.root, [row("exam", "history", 0)], {**opts,"few_shot":2}, {}))

    def test_common_answer_prefix_uses_one_pass_and_scores_all_four_letters(self):
        import torch
        from types import SimpleNamespace
        from traincloud.benchmarks import predict_choice
        calls = []
        def model(input_ids):
            calls.append(input_ids.tolist())
            logits = torch.zeros(1,input_ids.shape[1],10)
            logits[0,-1,5] = 10
            return SimpleNamespace(logits=logits)
        options = [torch.tensor([2,k]) for k in (3,4,5,6)]
        self.assertEqual(predict_choice(model,torch.tensor([[0,1]]),options), "C")
        self.assertEqual(calls, [[[0,1,2]]])

    def test_final_number_requires_a_marker_or_standalone_answer_by_default(self):
        from traincloud.benchmarks import number
        self.assertEqual(number("work 22\n#### -1,234.00"), number("-1234"))
        self.assertEqual(number("1,234.50"), number("#### 1234.5"))
        self.assertIsNone(number("first there were 42 left"))
        self.assertEqual(number("first there were 42 left", "last_number"), number("42"))
        self.assertIsNone(number("#### NaN"))
        self.assertIsNone(number("#### 12/3"))
        self.assertIsNone(number("#### 1,23"))
        self.assertIsNone(number("I cannot tell"))

    def test_invalid_benchmark_options_rejected_at_submission(self):
        for values in ({"metric":"mmlu", "split":"train"},{"metric":"ceval","few_shot":6},
                       {"metric":"mmlu", "max_new_tokens":5}, {"metric":"gsm8k","prompt_template":"x"},
                       {"metric":"gsm8k","answer_extraction":"python"}):
            with self.subTest(values=values), self.assertRaises(ValueError):
                StageRequest(stage="evaluate",config=values)
