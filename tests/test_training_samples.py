import unittest

from traincloud.training_samples import causal_samples, instruction_samples


class SampleTests(unittest.TestCase):
    def test_sft_masks_prompt_without_masking_answer_or_eos(self):
        encode = {"Question: Hi!\nAnswer: ": [2, 3, 4], "Hi back": [5, 6]}.__getitem__
        samples = instruction_samples([{"prompt": "Hi!", "completion": "Hi back"}],
                                      encode, 1, 8, "Question: {prompt}\nAnswer: ")
        self.assertEqual(samples, [{"input_ids": [2, 3, 4, 5, 6, 1],
                                    "labels": [-100, -100, -100, 5, 6, 1]}])

    def test_causal_samples_keep_document_boundaries_as_eos(self):
        encode = {"first": [2, 3], "second": [4, 5]}.__getitem__
        samples = causal_samples([{"text": "first"}, {"text": "second"}], encode, 1, 4, "text")
        self.assertEqual(samples, [{"input_ids": [2, 3, 1, 4], "labels": [2, 3, 1, 4]},
                                   {"input_ids": [5, 1], "labels": [5, 1]}])

    def test_sft_rejects_answer_that_cannot_fit_with_eos(self):
        with self.assertRaisesRegex(ValueError, "completion"):
            instruction_samples([{"prompt": "p", "completion": "c"}],
                                lambda text: [1, 2, 3, 4], 0, 4, "{prompt}")
