import json
from pathlib import Path
import unittest


class PublishedContractTests(unittest.TestCase):
    def test_no_duplicate_keys_or_hidden_resume_instructions(self):
        def unique(pairs):
            obj = {}
            for key, value in pairs:
                self.assertNotIn(key, obj, f"Duplicate OpenAPI property: {key}")
                obj[key] = value
            return obj

        path = Path(__file__).resolve().parents[1] / "reference" / "TrainCloud.openapi.json"
        paths = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)["paths"]
        self.assertIn("can_retry_resume", paths["/api/tasks/{task_id}"]["get"]["description"])
        self.assertIn("409", paths["/api/tasks/{task_id}/retry"]["post"]["description"])
