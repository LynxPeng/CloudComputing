"""Real GPU metrics contract smoke test; requires an authenticated local deployment."""
import json
import math
import sys
import time
from pathlib import Path
from urllib.request import Request
from verify_session import session_opener


def verify(base, resume=False):
    session = session_opener(base)
    folder = Path('.smoke-results/training-metrics-20261205')
    folder.mkdir(parents=True, exist_ok=True)
    state_file = folder / 'tasks.json'
    task_ids = json.loads(state_file.read_text()) if resume and state_file.exists() else []
    task_index = 0
    def call(path, payload=None):
        binary = isinstance(payload, bytes)
        body = payload if binary or payload is None else json.dumps(payload).encode()
        with session.open(Request(base + '/api' + path, body, {'Content-Type': 'application/octet-stream' if binary else 'application/json'}), timeout=45) as response:
            return json.load(response)

    live_seen = {}
    evidence = {}
    def task(stage, inputs=None, config=None, **extra):
        nonlocal task_index
        if task_index < len(task_ids):
            run = call('/tasks/' + task_ids[task_index])
            assert run['stage'] == stage
        else:
            run = call('/tasks', {'stage':stage, 'inputs':inputs or {}, 'config':config or {}, **extra})
            task_ids.append(run['id'])
            state_file.write_text(json.dumps(task_ids))
        task_index += 1
        identifier = run['id']
        print(stage, identifier, flush=True)
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            run = call('/tasks/' + identifier)
            records = call('/tasks/' + identifier + '/metrics')['metrics']
            if run['status'] in ('running','submitted','pending') and records:
                live_seen[identifier] = True
            if run['status'] == 'succeeded':
                evidence[identifier] = {'stage':stage, 'metrics':records}
                return run
            if run['status'] in ('failed','blocked','canceled'):
                raise AssertionError(run)
            time.sleep(1)
        raise TimeoutError(identifier)

    def version(run, fmt):
        return next(v['id'] for v in run['outputs'] if v['format']==fmt)

    rows = [{'text':f'Example {i} teaches a small language model.', 'prompt':f'Choose color {i}:', 'completion':['red','blue','green'][i%3]} for i in range(24)]
    raw = call('/tasks/' + task_ids[0])['inputs']['source']['id'] if task_ids else call('/datasets', ('\n'.join(map(json.dumps, rows))).encode())['asset_version_id']
    data = task('prepare-data', {'source':raw}, {'fields':{'text':'text','prompt':'prompt','completion':'completion'}, 'validation_fraction':.125, 'test_fraction':.125})
    dataset = version(data, 'prepared_dataset')
    prepared = task('prepare-model', {'dataset':dataset}, {'gpt2':{'n_layer':1,'n_embd':32,'n_head':2,'n_positions':64},'vocab_size':300,'sequence_length':32})
    base_inputs = {'dataset':dataset, 'model':version(prepared,'model_config')}
    trained = task('pretrain', base_inputs, {'steps':6,'save_steps':3,'sequence_length':32, 'gradient_accumulation':2})
    checkpoint = next(v['id'] for v in trained['outputs'] if v['format']=='checkpoint' and v['step']==3)
    resumed = task('pretrain', resume_checkpoint_id=checkpoint)
    assert resumed['result']['first_step']==4
    model = version(trained,'model')
    continued = task('continue-pretrain', {'dataset':dataset,'model':model}, {'steps':4,'save_steps':2,'sequence_length':32,'logging_steps':2})
    sft = task('sft', {'dataset':dataset,'model':model}, {'steps':4,'save_steps':2,'sequence_length':32})
    prompts = task('prepare-data', {'source':raw}, {'fields':{'prompt':'prompt'},'validation_fraction':.125,'test_fraction':.125})
    aligned = task('grpo', {'dataset':version(prompts,'prepared_dataset'),'model':version(sft,'model')}, {'steps':4,'save_steps':2,'max_prompt_length':32,'max_completion_length':12,'rewards':[{'type':'unique_characters'}]})
    for run in [trained,resumed,continued,sft,aligned]:
        key = run['id']
        curves = call(f'/tasks/{key}/metrics/series?max_points=100')['series']
        required = ['loss','grad_norm','grad_norm_post_clip','grad_rms','grad_abs_max','grad_zero_fraction','parameter_norm','parameter_rms','learning_rate','learning_rate_used','step_seconds','steps_per_second','gpu_allocated_bytes','gpu_reserved_bytes','gpu_peak_allocated_bytes']
        assert all(k in curves for k in required), (key,curves.keys())
        if run['stage'] != 'grpo':
            assert 'eval_loss' in curves and 'tokens_per_second' in curves
        else:
            assert 'reward' in curves and 'reward_std' in curves
        records = evidence[key]['metrics']
        for r in records:
            if 'grad_norm_post_clip' in r:
                assert r['grad_norm_post_clip'] <= r['grad_norm'] + 1e-4
                assert 0 <= r['grad_zero_fraction'] <= 1
        assert max(p['value'] for p in curves['grad_norm_post_clip']['points']) > 0
        assert all(math.isfinite(p['value']) for c in curves.values() for p in c['points'])
        evidence[key]['series_keys'] = list(curves)
    assert live_seen, 'No metrics were observed during active jobs'
    result = {'status':'PASS','live_metrics_tasks':list(live_seen),'tasks':evidence}
    (folder/'verified.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
    print(json.dumps({'status':'PASS','training_tasks':[r['id'] for r in [trained,resumed,continued,sft,aligned]],'live_metrics_tasks':list(live_seen)}),flush=True)


if __name__=='__main__':
    verify(sys.argv[1].rstrip('/'), '--resume' in sys.argv)
