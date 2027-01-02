import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4
from pydantic import ValidationError
from traincloud.huggingface_import import ModelImport, DatasetImport, import_dataset
from traincloud.jobs import JobSettings, TaskResources, training_job


class HubImportTests(unittest.TestCase):
    def test_import_requests_reject_urls_tokens_and_unknown_options(self):
        self.assertEqual(ModelImport(repo_id='gpt2').repo_id, 'gpt2')
        for value in [{'repo_id':'https://example.com/model'}, {'repo_id':'owner/model','token':'secret'},
                      {'repo_id':'owner/model','trust_remote_code':True}]:
            with self.assertRaises(ValidationError):
                ModelImport.model_validate(value)
        with self.assertRaises(ValidationError):
            DatasetImport(repo_id='owner/data', splits={'test':'test'})

    def test_import_jobs_use_network_worker_but_no_gpu(self):
        job = training_job(uuid4(),1,'import-model',JobSettings('ns','data','pvc','gpu',training_image='train'),
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))
        container = job['spec']['template']['spec']['containers'][0]
        self.assertEqual(container['image'], 'train')
        self.assertNotIn('gpu', container['resources']['limits'])
        self.assertIn({'name':'HF_HUB_OFFLINE','value':'0'}, container['env'])

    def test_import_proxy_is_not_propagated_to_training(self):
        settings = JobSettings('ns','data','pvc','gpu',training_image='train',
                               import_environment={'HTTPS_PROXY':'http://proxy:8080'})
        for stage in ('import-model','pretrain'):
            spec = TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096,
                                 gpu_resource="gpu" if stage == "pretrain" else None)
            job = training_job(uuid4(), 1, stage, settings, spec)
            env = job['spec']['template']['spec']['containers'][0]['env']
            self.assertEqual(any(item['name']=='HTTPS_PROXY' for item in env), stage=='import-model')

    def test_dataset_pins_revision_maps_fields_and_records_truncation(self):
        with TemporaryDirectory() as folder:
            root=Path(folder); output=root/'run'; output.mkdir()
            with patch('huggingface_hub.HfApi.dataset_info', return_value=SimpleNamespace(sha='a'*40)), \
                 patch('datasets.load_dataset', return_value=iter([{'body':'one'},{'body':'two'},{'body':'three'}])) as load:
                result=import_dataset(root,output,{'repo_id':'owner/data','fields':{'text':'body'},'max_rows_per_split':2})
            self.assertEqual(load.call_args.kwargs['revision'], 'a'*40)
            self.assertEqual(result['counts']['train'], 2)
            self.assertTrue(result['source']['truncated']['train'])
            from traincloud.output_validation import commit_output, verify_output
            args = root, output, 'import-dataset', {}, result, {}
            commit_output(*args)
            verify_output(*args)
            (output / "dataset" / "source.json").write_text("{}")
            with self.assertRaisesRegex(ValueError, "provenance"):
                verify_output(*args)
            self.assertEqual((output/'dataset'/'validation.jsonl').read_text(), '')
            self.assertIn('"text": "one"',(output/'dataset'/'train.jsonl').read_text())
