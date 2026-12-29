"""Verify frontend handoff APIs against a deployed platform and real GPU output."""
import io
import json
import sys
import tarfile
import time
from urllib.request import Request

from verify_session import session_opener, upload_dataset


def verify(base):
    session = session_opener(base)

    def call(path, payload=None, binary=False):
        headers = {'Content-Type': 'application/json'}
        if isinstance(payload, bytes):
            headers['Content-Type'] = 'application/gzip'
        elif payload is not None:
            payload = json.dumps(payload).encode()
        with session.open(Request(base + '/api' + path, payload, headers), timeout=60) as response:
            return response.read() if binary else json.load(response)

    def task(stage, inputs=None, config=None, queue=None, **extra):
        route = f'/experiments/{queue}/tasks' if queue else '/tasks'
        result = call(route, {'stage': stage, 'inputs': inputs or {}, 'config': config or {}, **extra})
        return result if queue else wait(result)

    def wait(result):
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            row = call('/tasks/' + result['id'])
            if row['status'] == 'succeeded':
                print(json.dumps({'stage': row['stage'], 'task': row['id'], 'status': row['status']}), flush=True)
                return row
            if row['status'] in {'failed', 'blocked', 'canceled'}:
                raise AssertionError(row)
            time.sleep(2)
        raise TimeoutError(row)

    def output(row, format):
        return next(v['id'] for v in row['outputs'] if v['format'] == format)

    rows = [{'text': f'Example {i} studies language models.', 'prompt': f'Number {i}?', 'completion': str(i)}
            for i in range(24)]
    raw = upload_dataset(session, base, rows, "Handoff HTTP verification")['version_id']
    queue = call('/experiments', {'name': 'Handoff API verification 2026-12-05'})['id']
    prepared = task('prepare-data', {'source': raw}, {
        'fields': {'text': 'text', 'prompt': 'prompt', 'completion': 'completion'},
        'validation_fraction': .125, 'test_fraction': .125}, queue)
    dataset = {'task_id': prepared['id']}
    initialized = task('prepare-model', {'dataset': dataset}, {
        'shape': {'n_layer': 1, 'n_embd': 32, 'n_head': 2, 'n_positions': 64},
        'vocab_size': 300, 'sequence_length': 64}, queue)
    trained = task('pretrain', {'dataset': dataset, 'model': {'task_id': initialized['id']}},
                   {'steps': 6, 'save_steps': 3, 'sequence_length': 64}, queue)
    call(f'/experiments/{queue}/start', {'max_parallelism': 2})
    prepared, initialized, trained = map(wait, (prepared, initialized, trained))
    dataset = output(prepared, 'prepared_dataset')
    checkpoint = next(v for v in trained['outputs'] if v['format'] == 'checkpoint' and v['step'] == 3)
    vid = checkpoint['id']
    versions = call('/asset-versions?kind=model&format=checkpoint&limit=100')
    assert vid in {v['id'] for v in versions}
    assert all(v['kind'] == 'model' and v['name'] for v in versions)
    detail = call('/asset-versions/' + vid)
    assert detail['source_stage'] == 'pretrain' and detail['source_total_steps'] == 6 and detail['can_full_resume']
    collection = call('/assets/' + detail['asset_id'])
    assert any(v['id'] == vid and v['can_full_resume'] for v in collection['versions'])
    end = next(v for v in trained['outputs'] if v['format'] == 'checkpoint' and v['step'] == 6)
    assert not call('/asset-versions/' + end['id'])['can_full_resume']
    resumed = task('pretrain', resume_checkpoint_id=vid)
    assert resumed['result']['first_step'] == 4, resumed['result']
    promoted = call('/asset-versions/' + vid + '/promote', {'name': 'Handoff chosen model'})
    assert promoted['format'] == 'model' and promoted['metadata']['promoted_from_version_id'] == vid
    assert not promoted['can_full_resume']
    appended = call('/asset-versions/' + vid + '/promote', {'target_asset_id': promoted['asset_id']})
    assert appended['version'] == 2
    archive_bytes = call('/asset-versions/' + promoted['id'] + '/download', binary=True)
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode='r:gz') as archive:
        names = archive.getnames()
        assert 'model/config.json' in names and 'model/model.safetensors' in names
        assert all(name.startswith('model/') and 'optimizer' not in name for name in names)
    imported = call('/models', archive_bytes)['version_id']
    evaluated = task('evaluate', {'dataset': dataset, 'model': imported})
    report = output(evaluated, 'report')
    downloaded_report = json.loads(call('/asset-versions/' + report + '/download', binary=True))
    assert downloaded_report['metrics'] == evaluated['result']['metrics']
    consumer = next(c for c in call('/asset-versions/' + dataset)['consumers'] if c['id'] == evaluated['id'])
    assert consumer['status'] == 'succeeded' and consumer['experiment_name'] is None
    summary = next(e for e in call('/experiments') if e['id'] == queue)
    assert summary['task_count'] == summary['succeeded_count'] == 3
    assert all('latest_format' in a for a in call('/assets'))
    print(json.dumps({'result': 'PASS', 'experiment': queue, 'checkpoint': vid,
                      'resume_first_step': resumed['result']['first_step'], 'promoted': promoted['id'],
                      'report': report, 'metrics': downloaded_report['metrics'], 'checks': 6}), flush=True)


if __name__ == '__main__':
    verify(sys.argv[1].rstrip('/'))
