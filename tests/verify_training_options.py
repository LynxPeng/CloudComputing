"""Exercise SFT/GRPO advanced settings against existing local smoke assets."""
import json
import sys
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request
from verify_session import session_opener


def verify(base):
    session = session_opener(base)
    def call(path, payload=None):
        data = None if payload is None else json.dumps(payload).encode()
        with session.open(Request(base+'/api'+path,data,{'Content-Type':'application/json'}),timeout=30) as response:
            return json.load(response)
    previous = json.loads(Path('.smoke-results/training-metrics-20261205/verified.json').read_text())['tasks']
    evidence = []
    jobs = []
    for stage in ('sft','grpo'):
        source_id = next(key for key,value in previous.items() if value['stage']==stage)
        source = call('/tasks/'+source_id)
        config = dict(source['config'])
        config.update(bf16=True,weight_decay=.02,adam_beta1=.85,adam_beta2=.97,adam_epsilon=1e-6,max_grad_norm=.3)
        if stage=='sft':
            config.update(prompt_template='{prompt} Answer:',data_seed=29,optim='adamw_torch_fused',lr_scheduler_type='constant')
        else:
            config.update(num_iterations=2,epsilon=.15,epsilon_high=.25,scale_rewards='batch',top_k=7,
                          temperature=.7,top_p=.9,repetition_penalty=1.1,lr_scheduler_type='constant_with_warmup',warmup_ratio=.25)
            try:
                call('/tasks',{'stage':stage,'inputs':{k:v['id'] for k,v in source['inputs'].items()},'config':{'data_seed':29}})
            except HTTPError as error:
                assert error.code==422
            else:
                raise AssertionError('GRPO data_seed must be rejected')
        task = call('/tasks',{'stage':stage,'inputs':{k:v['id'] for k,v in source['inputs'].items()},'config':config})
        jobs.append(task['id'])
        print(stage,task['id'],flush=True)
    for identifier in jobs:
        deadline = time.monotonic()+300
        while time.monotonic()<deadline:
            task = call('/tasks/'+identifier)
            if task['status']=='succeeded':
                break
            assert task['status'] not in ('failed','blocked','canceled'), task
            time.sleep(2)
        else:
            raise TimeoutError(identifier)
        effective = call('/tasks/'+identifier+'/training-config')['effective']
        config = task['config']
        for key in config:
            if key in effective['trainer_arguments']:
                assert effective['trainer_arguments'][key]==config[key], key
        groups = effective['optimizer_groups']
        assert groups[0]['betas']==[.85,.97] and groups[0]['eps']==1e-6
        metrics = call('/tasks/'+identifier+'/metrics')['metrics']
        norms = [row['grad_norm_post_clip'] for row in metrics if 'grad_norm_post_clip' in row]
        assert norms and max(norms)>0 and max(norms)<=.3001
        evidence.append({'task':task,'effective':effective,'metrics':metrics})
    Path('.smoke-results/huggingface-training-20261205/advanced-options.json').write_text(json.dumps(evidence,indent=2))
    print(json.dumps({'status':'PASS','tasks':jobs}),flush=True)


if __name__=='__main__':
    verify(sys.argv[1].rstrip('/'))
