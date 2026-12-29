"""Import public Hub assets in isolated, CPU-only Kubernetes Jobs."""
import hashlib
import json
import os
from datetime import datetime, timezone
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator
from traincloud.artifacts import write_json
from traincloud.model_import import MODEL_FILE


class HubSource(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    repo_id: str = Field(pattern=r'^(?:[A-Za-z0-9][A-Za-z0-9_.-]*/)?[A-Za-z0-9][A-Za-z0-9_.-]*$', max_length=192)
    revision: str = Field('main', min_length=1, max_length=128, pattern=r'^[A-Za-z0-9_./-]+$')


class ModelImport(HubSource):
    pass


class DatasetImport(HubSource):
    subset: str | None = Field(None, min_length=1, max_length=128)
    splits: dict[Literal['train','validation','test'], str] = Field(default_factory=lambda: {'train':'train'})
    fields: dict[str, str] = Field(default_factory=lambda: {'text':'text'})
    max_rows_per_split: int = Field(10000, ge=1, le=1000000)

    @model_validator(mode='after')
    def mapping(self):
        if 'train' not in self.splits or any(not v or len(v)>128 for v in self.splits.values()):
            raise ValueError('splits must include train and nonempty Hub split names')
        if not self.fields or len(self.fields)>32 or any(not k or not v or len(k)>128 or len(v)>128 for k,v in self.fields.items()):
            raise ValueError('fields must map nonempty output names to Hub columns (maximum 32)')
        return self


def progress(output, phase, **details):
    value = {'phase':phase,'updated_at':datetime.now(timezone.utc).isoformat(), **details}
    write_json(output/'import-progress.json', value)
    print(json.dumps({'event':'import_progress', **value}), flush=True)


def import_model(root, output, config):
    from huggingface_hub import HfApi, hf_hub_download
    from transformers import AutoConfig, AutoModelForCausalLM, AutoModelForMaskedLM, AutoTokenizer
    from traincloud.masked_lm import check_tokenizer, objective
    from accelerate import init_empty_weights
    from traincloud.training import budget
    options = ModelImport.model_validate(config)
    progress(output, 'resolving', repo_id=options.repo_id)
    api = HfApi(endpoint='https://huggingface.co', token=False)
    info = api.model_info(options.repo_id, revision=options.revision, files_metadata=True, timeout=30)
    revision = info.sha
    candidates = [item for item in info.siblings if MODEL_FILE.fullmatch(item.rfilename)]
    if not any(item.rfilename.endswith('.safetensors') for item in candidates):
        raise ValueError('Model repository must contain safetensors weights; pickle-only models are unsupported')
    limit = int(os.getenv('HF_MAX_MODEL_BYTES', str(2*1024**3)))
    if any(item.size is None for item in candidates) or sum(item.size for item in candidates) > limit:
        raise ValueError('Model download exceeds HF_MAX_MODEL_BYTES or file sizes are unavailable')
    bundle = output/'model'; bundle.mkdir(exist_ok=True)
    hashes = {}; downloaded = 0
    for item in candidates:
        progress(output,'downloading',file=item.rfilename,bytes_downloaded=downloaded,
                 bytes_total=sum(x.size for x in candidates),resolved_revision=revision)
        path = hf_hub_download(options.repo_id, item.rfilename, revision=revision, token=False,
                               endpoint='https://huggingface.co', local_dir=bundle)
        digest = hashlib.sha256()
        with open(path,'rb') as stream:
            for chunk in iter(lambda: stream.read(1024*1024), b''):
                digest.update(chunk)
        hashes[item.rfilename] = digest.hexdigest(); downloaded += item.size
    progress(output,'validating',resolved_revision=revision,bytes_downloaded=downloaded)
    model_config = AutoConfig.from_pretrained(bundle, local_files_only=True, trust_remote_code=False)
    if getattr(model_config,'quantization_config',None):
        raise ValueError('Quantized model imports are not supported for full-parameter training')
    goal = objective(model_config.to_dict())
    factory = AutoModelForMaskedLM if goal == "masked_lm" else AutoModelForCausalLM
    with init_empty_weights():
        skeleton = factory.from_config(model_config, trust_remote_code=False)
    skeleton.tie_weights()
    parameters = skeleton.num_parameters()
    budget('MAX_MODEL_PARAMETERS', parameters)
    del skeleton
    tokenizer = AutoTokenizer.from_pretrained(bundle, local_files_only=True, trust_remote_code=False)
    model, loading = factory.from_pretrained(bundle, local_files_only=True,
                    trust_remote_code=False, use_safetensors=True, output_loading_info=True)
    if loading['missing_keys'] or loading.get('mismatched_keys'):
        raise ValueError('Model weights do not fully match the declared architecture')
    if goal == "masked_lm":
        check_tokenizer(tokenizer)
    elif tokenizer.eos_token_id is None:
        raise ValueError('Tokenizer must define EOS')
    if len(tokenizer)>model.get_input_embeddings().num_embeddings:
        raise ValueError('Tokenizer must fit the model embedding vocabulary')
    source = {'provider':'huggingface','repo_id':options.repo_id,'requested_revision':options.revision,
              'resolved_revision':revision,'sha256':hashes,'bytes':downloaded}
    progress(output,'complete',resolved_revision=revision,bytes_downloaded=downloaded)
    return {'model':bundle.relative_to(root).as_posix(),'parameters':model.num_parameters(),
            'architecture':'bert_mlm' if goal=='masked_lm' else model_config.model_type,
            'objective':goal,'context_length':getattr(model_config,'max_position_embeddings',None),'source':source}


def import_dataset(root, output, config):
    from huggingface_hub import HfApi
    from datasets import load_dataset
    options = DatasetImport.model_validate(config)
    progress(output,'resolving',repo_id=options.repo_id)
    revision = HfApi(endpoint='https://huggingface.co',token=False).dataset_info(options.repo_id, revision=options.revision, timeout=30).sha
    folder=output/'dataset'; folder.mkdir(exist_ok=True)
    counts={}; truncated={}; removed={}; preview=[]; hashes={}; total_bytes=0
    limit=int(os.getenv('HF_MAX_DATASET_BYTES',str(256*1024**2)))
    for split in ('train','validation','test'):
        count=0; skipped=0; was_truncated=False; digest=hashlib.sha256()
        with (folder/f'{split}.jsonl').open('wb') as target:
            if split in options.splits:
                rows=load_dataset(options.repo_id, name=options.subset, split=options.splits[split],
                                  revision=revision, streaming=True, token=False)
                for position,row in enumerate(rows):
                    if position >= options.max_rows_per_split:
                        was_truncated=True; break
                    try:
                        mapped={key:row[value] for key,value in options.fields.items()}
                    except KeyError as error:
                        raise ValueError(f'Missing dataset column: {error.args[0]}') from error
                    if any(value is None or value==[] or (isinstance(value,str) and not value.strip()) for value in mapped.values()):
                        skipped+=1; continue
                    encoded=(json.dumps(mapped,ensure_ascii=False,allow_nan=False)+'\n').encode('utf-8')
                    total_bytes+=len(encoded)
                    if total_bytes>limit:
                        raise ValueError('Materialized dataset exceeds HF_MAX_DATASET_BYTES')
                    target.write(encoded); digest.update(encoded); count+=1
                    if len(preview)<3 and len(encoded)<4096:
                        preview.append(mapped)
                    if count==1 or count%100==0:
                        progress(output,'downloading',split=split,rows=count,bytes_downloaded=total_bytes,resolved_revision=revision)
        counts[split]=count; removed[split]=skipped; truncated[split]=was_truncated; hashes[split]=digest.hexdigest()
    if not counts['train']:
        raise ValueError('No usable training rows remain after field mapping')
    source={'provider':'huggingface','repo_id':options.repo_id,'requested_revision':options.revision,
            'resolved_revision':revision,'subset':options.subset,'splits':options.splits,
            'fields':options.fields,'max_rows_per_split':options.max_rows_per_split,
            'truncated':truncated,'removed_empty':removed,'sha256':hashes}
    write_json(folder/'source.json',source)
    progress(output,'complete',counts=counts,resolved_revision=revision)
    return {'dataset':folder.relative_to(root).as_posix(),'counts':counts,'preview':preview,'source':source}
