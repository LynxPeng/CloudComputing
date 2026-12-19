"""Public Hub -> reusable assets -> local GPU training, resume, export/reload."""
import json
import math
import sys
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request
from verify_session import session_opener


def verify(base, resume=False):
    session = session_opener(base)
    folder = Path('.smoke-results/huggingface-training-20261205')
    folder.mkdir(parents=True, exist_ok=True)
    state_file = folder / 'tasks.json'
    state = json.loads(state_file.read_text()) if resume and state_file.exists() else {}

    def call(path, payload=None):
        body = json.dumps(payload).encode() if payload is not None else None
        with session.open(Request(base+'/api'+path, body, {'Content-Type':'application/json'}), timeout=45) as response:
            return json.load(response)

    def submit(key, path, payload):
        if key not in state:
            state[key] = call(path, payload)['id']
            state_file.write_text(json.dumps(state, indent=2))
        print(key, state[key], flush=True)
        return state[key]

    def wait(identifier):
        deadline = time.monotonic()+900
        previous = None
        while time.monotonic()<deadline:
            run = call('/tasks/'+identifier)
            if run['status'] != previous:
                print(identifier, run['status'], flush=True)
                previous = run['status']
            if run['status']=='succeeded':
                return run
            if run['status'] in ('failed','blocked','canceled'):
                if run['stage'].startswith('import-'):
                    print(call('/imports/'+identifier), flush=True)
                raise AssertionError(run)
            time.sleep(2)
        raise TimeoutError(identifier)

    def version(run, fmt):
        return next(v['id'] for v in run['outputs'] if v['format']==fmt)

    model_id = submit('model','/imports/huggingface/model',{'repo_id':'hf-internal-testing/tiny-random-gpt2'})
    data_id = submit('dataset','/imports/huggingface/dataset',{
        'repo_id':'Salesforce/wikitext','subset':'wikitext-2-raw-v1',
        'splits':{'train':'train','validation':'validation','test':'test'},
        'fields':{'text':'text'},'max_rows_per_split':32})
    model, data = wait(model_id), wait(data_id)
    for run in (model, data):
        assert len(run['result']['source']['resolved_revision'])==40
        assert run['outputs'][0]['metadata']['source']==run['result']['source']
    inputs = {'model':version(model,'model'),'dataset':version(data,'prepared_dataset')}
    config = {'steps':8,'batch_size':1,'sequence_length':32,'gradient_accumulation':2,
              'learning_rate':.001,'weight_decay':.03,'adam_beta1':.8,'adam_beta2':.95,'adam_epsilon':1e-7,
              'lr_scheduler_type':'cosine','warmup_steps':2,'max_grad_norm':.5,
              'gradient_checkpointing':True,'eval_steps':2,'eval_batch_size':2,
              'save_steps':4,'save_total_limit':3,'logging_steps':1,'seed':17,'data_seed':23}
    for invalid in ({'learing_rate':.001},{'lora_rank':8},{'eval_strategy':'no','eval_steps':2}):
        try:
            call('/tasks',{'stage':'continue-pretrain','inputs':inputs,'config':invalid})
        except HTTPError as error:
            assert error.code==422
        else:
            raise AssertionError('Unsupported configuration was accepted')
    trained = wait(submit('training','/tasks',{'stage':'continue-pretrain','inputs':inputs,'config':config}))
    assert '5070' in trained['result']['device']
    effective = call('/tasks/'+trained['id']+'/training-config')['effective']
    args = effective['trainer_arguments']
    for key in ('learning_rate','weight_decay','adam_beta1','adam_beta2','adam_epsilon','lr_scheduler_type',
                'warmup_steps','max_grad_norm','gradient_checkpointing','eval_steps','save_steps',
                'save_total_limit','logging_steps','seed','data_seed'):
        assert args[key]==config[key], (key,args[key],config[key])
    assert args['max_steps']==8 and args['gradient_accumulation_steps']==2 and args['per_device_eval_batch_size']==2
    groups = effective['optimizer_groups']
    assert groups[0]['betas']==[.8,.95] and groups[0]['eps']==1e-7
    assert any(g['weight_decay']==.03 for g in groups)
    metrics = call('/tasks/'+trained['id']+'/metrics')['metrics']
    logs = [r for r in metrics if 'learning_rate_used' in r]
    assert [r['step'] for r in logs]==list(range(1,9))
    for r in logs:
        step = r['step']-1
        expected = .001*(step/2 if step<2 else .5*(1+math.cos(math.pi*(step-2)/6)))
        assert math.isclose(r['learning_rate_used'],expected,rel_tol=1e-6,abs_tol=1e-10)
        assert 0<r['grad_norm_post_clip']<=.5001
    assert [r['step'] for r in metrics if 'eval_loss' in r]==[2,4,6,8]
    checkpoint = next(v['id'] for v in trained['outputs'] if v['format']=='checkpoint' and v['step']==4)
    resumed = wait(submit('resume','/tasks',{'stage':'continue-pretrain','resume_checkpoint_id':checkpoint}))
    assert resumed['result']['first_step']==5 and resumed['result']['steps']==8
    evaluation = wait(submit('evaluation','/tasks',{'stage':'evaluate',
        'inputs':{'model':version(trained,'model'),'dataset':inputs['dataset']},
        'config':{'split':'test','sequence_length':32}}))
    result = {'status':'PASS','tasks':state,'model':model['result'],'dataset':data['result'],
              'training':trained['result'],'metrics':metrics,'resume':resumed['result'],'evaluation':evaluation['result']}
    (folder/'verified.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
    print(json.dumps({'status':'PASS','tasks':state,'parameters':trained['result']['parameters']}),flush=True)


if __name__=='__main__':
    verify(sys.argv[1].rstrip('/'), '--resume' in sys.argv)
