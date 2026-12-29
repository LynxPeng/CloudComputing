import { useState } from 'react';
import { Alert, Button, Card, Empty, InputNumber, Popconfirm, Segmented, Space, Tag, Typography } from 'antd';
import { CopyOutlined, PlusOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { useRates } from '@/shared/api/useRates';
import { SLOT_LABELS, type ExperimentDetail, type LaunchPreset, type QueueTask, type TaskDetail } from '@/shared/domain/types';
import { useQueueAction } from '../api/tasksApi';
import { QueueTasks } from './QueueTasks';

function copyTask(task: TaskDetail, experimentId: string): LaunchPreset {
  const checkpoint = task.inputs.resume;
  return {
    mode:'task', stage:task.stage, experimentId, config:task.config, resources:task.resources,
    forkMode:checkpoint ? 'resume' : 'weights', resumeCheckpoint:checkpoint,
    inputs:Object.fromEntries(Object.entries(task.inputs).filter(([slot]) => slot !== 'resume')
      .map(([slot,version]) => [slot,version.id])),
    inputTasks:task.input_tasks, outputAssetId:task.output_asset_id ?? undefined,
  };
}

function followUp(task: TaskDetail, selected: QueueTask, experimentId: string): LaunchPreset | null {
  const output = selected.virtual_output;
  const format = output.format;
  if (format === 'report') return null;
  if (format === 'prepared_dataset') return {
    mode:'task', stage:'prepare-model', experimentId, inputTasks:{ dataset:task.id },
  };
  const evaluate = format === 'model';
  const preset: LaunchPreset = {
    mode:'task', stage:evaluate ? 'evaluate' : 'pretrain', experimentId,
    inputTasks:{model:task.id, ...(task.input_tasks.dataset ? {dataset:task.input_tasks.dataset} : {})},
    inputs:{dataset:task.inputs.dataset?.id},
  };
  if (evaluate && output.objective === 'masked_lm') preset.config = {metric:'masked_lm'};
  return preset;
}

export function ExperimentHeader({
  expDetail: queue, selectedTaskId, task, canEdit, onSelectTask, onCopy, onLaunch,
}: {
  expDetail: ExperimentDetail;
  selectedTaskId?: string;
  task: TaskDetail | null;
  canEdit: boolean;
  onSelectTask: (taskId: string) => void;
  onCopy: (id: string, label: string) => void;
  onLaunch: (preset: LaunchPreset) => void;
}) {
  const tasks = queue.tasks;
  const draft = queue.started_at === null;
  const editable = draft && canEdit;
  const storageKey = 'traincloud:parallelism:' + queue.id;
  const [limit, setLimit] = useState<number | null>(() => {
    try {
      const value = Number(sessionStorage.getItem(storageKey));
      if (Number.isInteger(value) && value > 0 && value <= 2147483647) return value;
    } catch { /* Session storage is optional. */ }
    return queue.max_parallelism ?? 1;
  });
  const [view, setView] = useState('任务清单');
  const action = useQueueAction(queue);
  const rates = useRates(editable);
  const selected = tasks.find(t => t.id === selectedTaskId);
  const current = selected && task && selected.id === task.id && task.experiment_id === queue.id ? task : null;
  const numbers = new Map(tasks.map(t => [t.id,t.position+1]));
  const consumers = selected ? tasks.filter(t => Object.values(t.input_tasks).includes(selected.id)) : [];
  const dependencies = Object.entries(selected?.input_tasks ?? {}).map(([slot,id]) =>
    `${SLOT_LABELS[slot] ?? slot} ← #${numbers.get(id)}`);
  const next = current && selected ? followUp(current, selected, queue.id) : null;
  const finished = tasks.filter(t => t.status === 'succeeded').length;
  const add = () => onLaunch({mode:'task',experimentId:queue.id});

  return (
    <Card size="small" className="queue-panel">
      <div className="exp-header">
        <div>
          <Space wrap>
            <Typography.Title level={3} style={{margin:0}}>{queue.name}</Typography.Title>
            <Tag color={draft ? 'blue' : undefined}>{draft ? `草稿 · ${tasks.length} 个任务` :
              `已完成 ${finished} / ${tasks.length}`}</Tag>
          </Space>
          <details className="provenance-details">
            <summary>实验 ID</summary>
            <Typography.Text code>{queue.id}</Typography.Text>
            <Button type="text" size="small" icon={<CopyOutlined />} aria-label="复制实验 ID"
              onClick={() => onCopy(queue.id, '实验 ID')} />
          </details>
        </div>
        {editable ? <Space wrap>
          <Button icon={<PlusOutlined aria-hidden />} onClick={add}>添加任务</Button>
          <label className="queue-limit">并发上限
            <InputNumber aria-label="并发上限" min={1} max={2147483647} precision={0} value={limit}
              onChange={value => {
                setLimit(value);
                try { sessionStorage.setItem(storageKey, String(value)); } catch { /* Keep the in-memory value. */ }
              }} />
          </label>
          <Button type="primary" icon={<PlayCircleOutlined aria-hidden />} disabled={!tasks.length || !limit}
            loading={action.isPending} onClick={() => limit && action.mutate({start:limit})}>执行队列</Button>
        </Space> : !draft && <strong>并发上限 {queue.max_parallelism ?? 1}</strong>}
      </div>
      {action.error && <Alert type="error" showIcon title={action.error.message} />}
      {!tasks.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该实验队列尚无任务">
        {editable && <Button type="primary" onClick={add}>添加第一个任务</Button>}
      </Empty> : <>
        <div className="queue-tools">
          <Segmented value={view} onChange={setView} options={['任务清单','依赖图']} />
          <span>{draft ? '草稿不占用资源。执行后锁定任务，按依赖、并发上限和可用资源调度。' :
            '输入就绪且有可用资源时，独立分支可同时执行。'}</span>
        </div>
        <QueueTasks tasks={tasks} selected={selectedTaskId} graph={view === '依赖图'}
          onSelect={onSelectTask} draft={editable} rates={rates.isError ? undefined : rates.data}/>
        {editable && <p className="queue-rate-note">{rates.isError ? '暂时无法读取模拟积分费率' :
          '模拟费率按当前容器配置估算，双机按两个容器合计。实际积分按准入费率和运行时长结算。'}</p>}
        {selected && <div className="queue-selection">
          <div>
            <strong>#{selected.position+1}</strong>
            {' '}{dependencies.join(' · ') || '无上游任务'}
            {consumers.length > 0 && <span> · 下游 {consumers.map(c => '#'+(c.position+1)).join('、')}</span>}
          </div>
          {editable && current && <Space wrap size="small">
            {next && <Button onClick={() => onLaunch(next)}>使用此结果</Button>}
            <Button onClick={() => onLaunch(copyTask(current, queue.id))}>复制任务</Button>
            <Button onClick={() => onLaunch({...copyTask(current,queue.id),editTaskId:current.id,queueRevision:queue.revision})}>
              编辑任务
            </Button>
            <Popconfirm title={`移除任务 #${selected.position+1}？`} okText="移除" cancelText="取消"
              disabled={!!consumers.length || action.isPending} onConfirm={() => action.mutate({remove:selected.id})}>
              <Button danger disabled={!!consumers.length || action.isPending}
                title={consumers.length ? '请先修改或移除引用此结果的下游任务' : undefined}>移除任务</Button>
            </Popconfirm>
          </Space>}
        </div>}
      </>}
    </Card>
  );
}
