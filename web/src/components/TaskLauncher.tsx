import { HubFields, Rewards } from './HubFields';
import { TrainingFields } from './TrainingFields';
import React, { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, ApiError, post } from '../api';
import { Composer } from './Composer';
import { ContainerProfiles } from './ContainerProfiles';
import { registerExample } from './OfficialExamples';
import { registeredExample, supportsExample, type OfficialExample } from '../officialExamples';
import { draftConfig, resourcePlan, type ResourceDrafts } from '../resources';
import {
  ASSET_FORMAT_META,
  formatParameters,
  isRecord,
  shortId,
  SLOT_LABELS,
  STAGES,
  IMPORTS,
  stageMeta,
  type AssetFormat,
  type AssetKind,
  type AssetSummary,
  type AssetVersion,
  type Experiment,
  type ExperimentDetail,
  type LaunchPreset,
  type CapacityCatalog,
  type TaskDetail,
  type Stage,
} from '../types';

type IndexedVersion = AssetVersion & { assetName: string; assetKind: AssetKind };
type SlotKey = 'source' | 'dataset' | 'model' | 'baseline';

const STAGE_OUTPUT_KIND: Record<Stage, AssetKind> = {
  'import-model': 'model',
  'import-dataset': 'dataset',
  'prepare-data': 'dataset',
  'prepare-model': 'model',
  pretrain: 'model',
  'continue-pretrain': 'model',
  sft: 'model',
  grpo: 'model',
  evaluate: 'report',
};

const STAGE_OUTPUT_FORMAT: Record<Stage, AssetFormat> = {
  'import-model': 'model',
  'import-dataset': 'prepared_dataset',
  'prepare-data': 'prepared_dataset',
  'prepare-model': 'model_config',
  pretrain: 'model',
  'continue-pretrain': 'model',
  sft: 'model',
  grpo: 'model',
  evaluate: 'report',
};

function requiredSlotsFor(stage: Stage): Array<{ slot: SlotKey; required: boolean; formats: AssetFormat[] }> {
  if (stage.startsWith('import-')) return [];
  if (stage === 'prepare-data') {
    return [{ slot: 'source', required: true, formats: ['raw_dataset'] }];
  }
  if (stage === 'prepare-model') {
    return [{ slot: 'dataset', required: true, formats: ['prepared_dataset'] }];
  }
  if (stage === 'pretrain') {
    return [
      { slot: 'dataset', required: true, formats: ['prepared_dataset'] },
      { slot: 'model', required: true, formats: ['model_config', 'model', 'checkpoint'] },
    ];
  }
  if (stage === 'evaluate') {
    return [
      { slot: 'dataset', required: true, formats: ['prepared_dataset'] },
      { slot: 'model', required: true, formats: ['model', 'checkpoint'] },
      { slot: 'baseline', required: false, formats: ['model', 'checkpoint'] },
    ];
  }
  return [
    { slot: 'dataset', required: true, formats: ['prepared_dataset'] },
    { slot: 'model', required: true, formats: ['model', 'checkpoint'] },
  ];
}

function defaultTaskConfig(stage: Stage): Record<string, unknown> {
  switch (stage) {
    case 'import-model':
      return { repo_id: '', revision: 'main' };
    case 'import-dataset':
      return {
        repo_id: '',
        revision: 'main',
        splits: { train: 'train' },
        fields: { text: 'text' },
        max_rows_per_split: 10000,
      };
    case 'prepare-data':
      return { fields: { text: 'text' }, validation_fraction: 0.1, test_fraction: 0.1, seed: 42 };
    case 'prepare-model':
      return {
        text_field: 'text',
        vocab_size: 8192,
        sequence_length: 128,
        gpt2: { n_layer: 6, n_embd: 384, n_head: 6, n_positions: 256 },
      };
    case 'pretrain':
    case 'continue-pretrain':
      return {
        steps: 20,
        batch_size: 1,
        gradient_accumulation: 1,
        learning_rate: 0.0003,
        seed: 42,
        bf16: false,
      };
    case 'sft':
      return {
        steps: 20,
        batch_size: 1,
        gradient_accumulation: 1,
        learning_rate: 0.0002,
        seed: 42,
        bf16: false,
      };
    case 'grpo':
      return {
        prompt_field: 'prompt',
        steps: 10,
        num_generations: 2,
        batch_size: 2,
        gradient_accumulation: 1,
        learning_rate: 0.00001,
        beta: 0.0,
        temperature: 1.0,
        top_p: 1.0,
        rewards: [{ type: 'unique_characters', weight: 1.0 }],
      };
    case 'evaluate':
      return { split: 'test', metric: 'perplexity', text_field: 'text', sequence_length: 128 };
  }
}

function versionLabel(v: IndexedVersion): string {
  const fmt = ASSET_FORMAT_META[v.format]?.label ?? v.format;
  const stepText = v.step !== null && v.step !== undefined ? ` · 第 ${v.step} 步` : '';
  return `${v.assetName} · v${v.version} (${fmt}${stepText})`;
}

export function TaskLauncher({
  isAdmin,
  preset,
  onClose,
  onTaskCreated,
  onPipelineCreated,
  onUnauthorized,
}: {
  isAdmin: boolean;
  preset?: LaunchPreset;
  onClose: () => void;
  onTaskCreated: (taskId: string, experimentId?: string | null) => void;
  onPipelineCreated: (experiment: Experiment) => void;
  onUnauthorized: () => void;
}) {
  const [launcherMode, setLauncherMode] = useState<'task' | 'pipeline'>(preset?.mode ?? 'task');
  const [forkMode, setForkMode] = useState<'weights' | 'resume'>(preset?.forkMode ?? 'weights');
  const [stage, setStage] = useState<Stage>(preset?.stage ?? 'sft');
  const [targetQueueMode, setTargetQueueMode] = useState<'standalone' | 'existing' | 'new'>(
    preset?.experimentId ? 'existing' : 'standalone',
  );
  const [selectedExperimentId, setSelectedExperimentId] = useState(preset?.experimentId ?? '');
  const [newQueueName, setNewQueueName] = useState('');

  // Inputs refer to a registered version, queue task or server example.
  const [inputs, setInputs] = useState<Partial<Record<SlotKey, string>>>(() => {
    const initial: Partial<Record<SlotKey, string>> = {};
    if (preset?.inputs) {
      for (const [k, v] of Object.entries(preset.inputs)) {
        if (v) initial[k as SlotKey] = `ver:${v}`;
      }
    }
    return initial;
  });
  const [resumeCheckpointId, setResumeCheckpointId] = useState(preset?.resumeCheckpoint?.id ?? '');

  const [outputAssetId, setOutputAssetId] = useState(preset?.outputAssetId ?? '');
  const [config, setConfig] = useState<Record<string, unknown>>(() => defaultTaskConfig(preset?.stage ?? 'sft'));
  const [jsonMode, setJsonMode] = useState(false);
  const [rawJson, setRawJson] = useState(() => JSON.stringify(defaultTaskConfig(preset?.stage ?? 'sft'), null, 2));

  const [assets, setAssets] = useState<AssetSummary[]>([]);
  const [versions, setVersions] = useState<IndexedVersion[]>([]);
  const [examples, setExamples] = useState<OfficialExample[]>([]);
  const [examplesFailed, setExamplesFailed] = useState(false);
  const [experiments, setExperiments] = useState<Experiment[]>([]);
  const [queueTasks, setQueueTasks] = useState<Array<{ id: string; stage: Stage; position: number; status: string }>>(
    [],
  );
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [capacities, setCapacities] = useState<CapacityCatalog | null>(null);
  const [drafts, setDrafts] = useState<ResourceDrafts>({});
  const [sourceTask, setSourceTask] = useState<TaskDetail | null>(null);
  const [profilesFailed, setProfilesFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let obsolete = false;
    setProfilesFailed(false);
    api<CapacityCatalog>('/container-capacity').then((data) => {
      if (!obsolete) setCapacities(data);
    }).catch((cause) => {
      if (obsolete) return;
      if (cause instanceof ApiError && cause.status === 401) onUnauthorized();
      else setProfilesFailed(true);
    });
    return () => { obsolete = true; };
  }, [reload, onUnauthorized]);

  // Load all user assets, versions, and experiments for dropdown pickers
  useEffect(() => {
    if (launcherMode !== 'task') return;
    let obsolete = false;
    setLoadingCatalog(true);
    api<OfficialExample[]>('/examples').then((items) => {
      if (!obsolete) {
        setExamples(items);
        setExamplesFailed(false);
      }
    }).catch((cause) => {
      if (obsolete) return;
      if (cause instanceof ApiError && cause.status === 401) return onUnauthorized();
      setExamplesFailed(true);
    });
    async function allPages<T>(path: string): Promise<T[]> {
      const result: T[] = [];
      for (let offset = 0; !obsolete; offset += 100) {
        const page = await api<T[]>(`${path}${path.includes('?') ? '&' : '?'}limit=100&offset=${offset}`);
        result.push(...page);
        if (page.length < 100) break;
      }
      return result;
    }
    Promise.all([
      allPages<AssetSummary>('/assets'),
      allPages<Experiment>('/experiments?mode=queue'),
      allPages<AssetVersion>('/asset-versions'),
    ])
      .then(([assetList, expList, versionList]) => {
        if (obsolete) return;
        setAssets(assetList);
        setExperiments(expList);
        setVersions(
          versionList.map((v) => ({ ...v, assetName: v.asset_name ?? '', assetKind: v.asset_kind ?? 'model' })),
        );
      })
      .catch((cause) => {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onUnauthorized();
          return;
        }
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!obsolete) setLoadingCatalog(false);
      });
    return () => {
      obsolete = true;
    };
  }, [launcherMode, onUnauthorized]);

  // Load tasks in selected experiment queue so user can reference upstream task outputs
  useEffect(() => {
    if (targetQueueMode !== 'existing' || !selectedExperimentId) {
      setQueueTasks([]);
      return;
    }
    let obsolete = false;
    api<ExperimentDetail>(`/experiments/${selectedExperimentId}`)
      .then((exp) => {
        if (obsolete) return;
        const list = (exp.tasks ?? exp.runs ?? []).map((t, idx) => ({
          id: t.id,
          stage: t.stage,
          position: idx,
          status: t.status,
        }));
        setQueueTasks(list);
      })
      .catch(() => {
        if (!obsolete) setQueueTasks([]);
      });
    return () => {
      obsolete = true;
    };
  }, [targetQueueMode, selectedExperimentId]);

  const checkpointVersions = useMemo(() => versions.filter((v) => v.format === 'checkpoint'), [versions]);
  const selectedCheckpoint = useMemo(
    () =>
      checkpointVersions.find((v) => v.id === resumeCheckpointId) ??
      (preset?.resumeCheckpoint?.id === resumeCheckpointId ? preset.resumeCheckpoint : null),
    [checkpointVersions, resumeCheckpointId, preset?.resumeCheckpoint],
  );

  function exampleFor(value?: string) {
    const version = versions.find((v) => 'ver:' + v.id === value);
    return version ? registeredExample(version, examples) : examples.find((e) => 'example:' + e.id === value);
  }

  function handleStageChange(nextStage: Stage) {
    setStage(nextStage);
    setError('');
    setInputs((current) =>
      Object.fromEntries(
        requiredSlotsFor(nextStage).flatMap(({ slot, formats }) => {
          const selected = current[slot];
          const example = exampleFor(selected);
          if (example) return supportsExample(example, slot, nextStage) ? [[slot, selected]] : [];
          const format = selected?.startsWith('ver:')
            ? versions.find((v) => 'ver:' + v.id === selected)?.format
            : queueTasks
                .map((t) => ({ value: 'task:' + t.id, format: STAGE_OUTPUT_FORMAT[t.stage] }))
                .find((t) => t.value === selected)?.format;
          return format && formats.includes(format) ? [[slot, selected]] : [];
        }),
      ),
    );
    const nextCfg = defaultTaskConfig(nextStage);
    setConfig(nextCfg);
    setRawJson(JSON.stringify(nextCfg, null, 2));
    setOutputAssetId('');
  }

  function updateConfig(patch: Record<string, unknown>) {
    const next = { ...config, ...patch };
    for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
    setRawJson(JSON.stringify(next, null, 2));
    setConfig(next);
  }

  useEffect(() => {
    setInputs((prev) => Object.fromEntries(Object.entries(prev).filter(([, value]) => !value?.startsWith('task:'))));
  }, [targetQueueMode, selectedExperimentId]);

  const resumeSourceTask = selectedCheckpoint?.source_stage
    ? { id: selectedCheckpoint.source_run_id ?? '', stage: selectedCheckpoint.source_stage }
    : null;
  const resumeTotalSteps = selectedCheckpoint?.source_total_steps;
  const resumeAtEnd = selectedCheckpoint?.can_full_resume === false;
  const activeStage = forkMode === 'resume' && resumeSourceTask ? resumeSourceTask.stage : stage;
  const sourceId = forkMode === 'resume' ? resumeSourceTask?.id : undefined;
  useEffect(() => {
    if (!sourceId) return;
    let obsolete = false;
    api<TaskDetail>('/tasks/' + sourceId).then(task => {
      if (!obsolete) setSourceTask(task);
    }).catch(() => { if (!obsolete) setSourceTask(null); });
    return () => { obsolete = true; };
  }, [sourceId]);
  const original = sourceTask?.id === sourceId ? sourceTask : null;
  function inputMetadata(slot: SlotKey) {
    if (forkMode === 'resume') return original?.inputs?.[slot]?.metadata;
    return versions.find(v => inputs[slot] === 'ver:' + v.id)?.metadata;
  }
  const plan = resourcePlan(activeStage, capacities?.[activeStage], {
    config: forkMode === 'resume' ? original?.config ?? {} : draftConfig(config, rawJson, jsonMode),
    dataset: inputMetadata(activeStage === 'prepare-data' ? 'source' : 'dataset'),
    model: inputMetadata('model'),
    baseline: inputMetadata('baseline'),
  }, drafts[activeStage]);
  const profilePicker = capacities && (
    <ContainerProfiles stage={activeStage} plan={plan}
      onChange={(fields) => setDrafts((current) => ({ ...current, [activeStage]: fields }))} />
  );
  const outputKind = STAGE_OUTPUT_KIND[activeStage];
  const matchingOutputAssets = useMemo(() => assets.filter((a) => a.kind === outputKind), [assets, outputKind]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!plan.resources) return;
    setSubmitting(true);
    setError('');
    try {
      let targetExperimentId: string | null = null;
      if (targetQueueMode === 'existing') {
        if (!selectedExperimentId) throw new Error('请选择目标实验队列');
        targetExperimentId = selectedExperimentId;
      }

      if (targetQueueMode === 'new' && !newQueueName.trim()) throw new Error('请输入新实验队列名称');
      let body: Record<string, unknown>;
      if (forkMode === 'resume') {
        if (!resumeCheckpointId) throw new Error('请选择要恢复的检查点版本');
        if (!resumeSourceTask) throw new Error('未能解析检查点来源任务阶段，请稍后重试');
        if (resumeAtEnd) {
          throw new Error('此检查点无法断点续训，可仅加载权重训练。');
        }
        body = {
          stage: resumeSourceTask.stage,
          resume_checkpoint_id: resumeCheckpointId,
          ...(outputAssetId ? { output_asset_id: outputAssetId } : {}),
        };
      } else {
        const parsedConfig = jsonMode ? JSON.parse(rawJson) : config;
        if (!isRecord(parsedConfig)) throw new Error('配置必须是 JSON 对象');
        if ('resources' in parsedConfig || 'container_profile' in parsedConfig) throw new Error('请在容器配置中填写资源。');
        const resolvedInputs: Record<string, string | { task_id: string }> = {};
        const selections = new Map<SlotKey, OfficialExample>();
        for (const spec of requiredSlotsFor(stage)) {
          const val = inputs[spec.slot];
          if (!val) {
            if (spec.required) throw new Error(`请选择「${SLOT_LABELS[spec.slot] ?? spec.slot}」`);
            continue;
          }
          const item = exampleFor(val);
          if (item && !supportsExample(item, spec.slot, stage, parsedConfig.metric))
            throw new Error('请重新选择与任务匹配的官方示例');
          if (val.startsWith('task:')) {
            if (!queueTasks.some((t) => 'task:' + t.id === val) || targetQueueMode !== 'existing')
              throw new Error('请重新选择当前队列的上游任务');
            resolvedInputs[spec.slot] = { task_id: val.slice(5) };
          } else if (val.startsWith('ver:')) {
            resolvedInputs[spec.slot] = val.slice(4);
          } else if (item) {
            selections.set(spec.slot, item);
          } else {
            throw new Error('请重新选择任务输入');
          }
        }
        for (const [slot, item] of selections) {
          resolvedInputs[slot] = (await registerExample(item)).id;
        }
        body = {
          stage,
          inputs: resolvedInputs,
          config: parsedConfig,
          ...(outputAssetId ? { output_asset_id: outputAssetId } : {}),
        };
      }

      if (targetQueueMode === 'new') {
        const created = await api<Experiment>('/experiments', post({ name: newQueueName.trim() }));
        targetExperimentId = created.id;
        setExperiments((prev) => [created, ...prev]);
        setSelectedExperimentId(created.id);
        setTargetQueueMode('existing');
      }
      const directImport =
        !targetExperimentId && !outputAssetId && forkMode !== 'resume' && stage.startsWith('import-');
      const endpoint = directImport
        ? '/imports/huggingface/' + stage.slice(7)
        : targetExperimentId
          ? `/experiments/${targetExperimentId}/tasks`
          : '/tasks';
      const result = await api<{ id: string; experiment_id?: string | null }>(
        endpoint,
        post({ ...(directImport ? body.config as Record<string, unknown> : body), resources: plan.resources }),
      );
      onTaskCreated(result.id, result.experiment_id ?? targetExperimentId);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onUnauthorized();
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="launcher-page">
      <div className="composer-header">
        <div>
          <h1>{launcherMode === 'pipeline' ? '新建训练流水线' : '发起任务'}</h1>
        </div>
        <div className="run-actions">
          <div className="segmented">
            <button
              type="button"
              className={launcherMode === 'task' ? 'active' : ''}
              onClick={() => setLauncherMode('task')}
            >
              单个任务
            </button>
            <button
              type="button"
              className={launcherMode === 'pipeline' ? 'active' : ''}
              onClick={() => setLauncherMode('pipeline')}
            >
              训练流水线
            </button>
          </div>
          <button type="button" className="btn-secondary" onClick={onClose}>
            返回
          </button>
        </div>
      </div>

      {profilesFailed && (
        <div className="alert alert-danger" role="alert">
          无法加载可用容器配置。<button type="button" className="btn-secondary btn-xs"
            onClick={() => setReload((current) => current + 1)}>重新加载</button>
        </div>
      )}
      {!capacities && !profilesFailed && <p role="status">正在加载容器配置…</p>}
      {launcherMode === 'pipeline' ? (
        <Composer capacities={capacities} isAdmin={isAdmin} onClose={onClose} onCreated={onPipelineCreated} />
      ) : (
        <form className="composer-page" onSubmit={handleSubmit}>
          <section className="panel">
            <h2 className="panel-title">1. 任务方式</h2>
            <div className="fork-mode-grid">
              <label className={`fork-mode-card ${forkMode === 'weights' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="forkMode"
                  checked={forkMode === 'weights'}
                  onChange={() => {
                    if (selectedCheckpoint && requiredSlotsFor(stage).some((s) => s.slot === 'model')) {
                      setInputs((old) => ({ ...old, model: 'ver:' + selectedCheckpoint.id }));
                    }
                    setForkMode('weights');
                  }}
                />
                <div>
                  <strong>新建任务</strong>
                  <p className="muted text-xs">从已有模型训练时仅加载权重，优化器和步数重新开始。</p>
                </div>
              </label>

              <label className={`fork-mode-card ${forkMode === 'resume' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="forkMode"
                  checked={forkMode === 'resume'}
                  onChange={() => {
                    const checkpoint = checkpointVersions.find((v) => 'ver:' + v.id === inputs.model);
                    if (checkpoint) setResumeCheckpointId(checkpoint.id);
                    setForkMode('resume');
                  }}
                />
                <div>
                  <strong>断点续训</strong>
                  <p className="muted text-xs">沿用原数据与训练参数，恢复优化器动量、调度器、随机状态和步数。可重新选择容器配置。</p>
                </div>
              </label>
            </div>
          </section>

          <section className="panel">
            <h2 className="panel-title">2. 任务归属</h2>
            <div className="form-grid-3">
              <label className="form-field">
                <span>运行方式</span>
                <select
                  value={targetQueueMode}
                  onChange={(e) => setTargetQueueMode(e.target.value as 'standalone' | 'existing' | 'new')}
                >
                  <option value="standalone">独立任务</option>
                  <option value="existing">加入已有队列</option>
                  <option value="new">新建实验队列并加入</option>
                </select>
              </label>

              {targetQueueMode === 'existing' && (
                <label className="form-field">
                  <span>选择实验队列</span>
                  <select value={selectedExperimentId} onChange={(e) => setSelectedExperimentId(e.target.value)}>
                    <option value="">请选择实验队列…</option>
                    {experiments.map((exp) => (
                      <option key={exp.id} value={exp.id}>
                        {exp.name} ({shortId(exp.id, 6)})
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {targetQueueMode === 'new' && (
                <label className="form-field">
                  <span>新实验队列名称</span>
                  <input
                    required
                    maxLength={128}
                    placeholder="例如：检查点分叉对比实验 B"
                    value={newQueueName}
                    onChange={(e) => setNewQueueName(e.target.value)}
                  />
                </label>
              )}

              <label className="form-field">
                <span>产出资产归档（可选）</span>
                <select value={outputAssetId} onChange={(e) => setOutputAssetId(e.target.value)}>
                  <option value="">自动创建新资产</option>
                  {matchingOutputAssets.map((a) => (
                    <option key={a.id} value={a.id}>
                      追加到「{a.name}」(当前 v{a.version_count})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </section>

          {forkMode === 'resume' ? (
            <section className="panel">
              <h2 className="panel-title">3. 选择检查点与容器配置</h2>
              <label className="form-field">
                <span>已登记的检查点版本</span>
                <select value={resumeCheckpointId} onChange={(e) => setResumeCheckpointId(e.target.value)}>
                  <option value="">{loadingCatalog ? '正在加载检查点列表…' : '请选择检查点版本…'}</option>
                  {checkpointVersions.map((v) => (
                    <option key={v.id} value={v.id}>
                      {versionLabel(v)}
                    </option>
                  ))}
                </select>
              </label>

              {resumeSourceTask && selectedCheckpoint && (
                <div className="subpanel" style={{ marginTop: '0.9rem' }}>
                  <h4 className="subpanel-title">恢复计划确认</h4>
                  <div className="stat-grid">
                    <div className="stat-card">
                      <span className="stat-label">恢复阶段</span>
                      <strong className="stat-value stat-value-sm">{stageMeta(resumeSourceTask.stage).label}</strong>
                    </div>
                    <div className="stat-card">
                      <span className="stat-label">检查点步数 / 目标步数</span>
                      <strong className="stat-value stat-value-sm">
                        第 {selectedCheckpoint.step ?? '?'} 步 / {resumeTotalSteps} 步
                      </strong>
                    </div>
                    <div className="stat-card">
                      <span className="stat-label">原来源任务</span>
                      <strong className="stat-value stat-value-sm mono">{shortId(resumeSourceTask.id, 8)}</strong>
                    </div>
                  </div>
                  {resumeAtEnd && (
                    <div className="alert alert-warn" style={{ marginTop: '0.75rem' }}>
                      此检查点无法断点续训。切换到<strong>「新建任务」</strong>可仅加载权重训练。
                    </div>
                  )}
                </div>
              )}
              {resumeSourceTask && profilePicker}
            </section>
          ) : (
            <>
              <section className="panel">
                <h2 className="panel-title">3. 选择阶段、输入资产与容器配置</h2>
                <div className="stage-pills-bar" role="radiogroup" aria-label="选择任务阶段">
                  {[...STAGES, ...IMPORTS].map((s) => (
                    <button
                      key={s.key}
                      type="button"
                      className={`stage-pill-btn ${stage === s.key ? 'active' : ''}`}
                      onClick={() => handleStageChange(s.key)}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>

                {examplesFailed && <p role="status">官方示例加载失败，仍可选择已登记资产。</p>}
                <div className="form-grid-2" style={{ marginTop: '1rem' }}>
                  {requiredSlotsFor(stage).map((spec) => {
                    const options = examples.filter((item) => supportsExample(item, spec.slot, stage, config.metric));
                    const selected = exampleFor(inputs[spec.slot]);
                    const compatibleVersions = versions.filter((v) => {
                      if (!spec.formats.includes(v.format)) return false;
                      const item = registeredExample(v, examples);
                      return !item || (options.includes(item) &&
                        (isAdmin || 'ver:' + v.id === inputs[spec.slot] || v.assetName !== item.name));
                    });
                    const compatibleQueueTasks = queueTasks.filter((t) =>
                      spec.formats.includes(STAGE_OUTPUT_FORMAT[t.stage]),
                    );
                    return (
                      <label className="form-field" key={spec.slot}>
                        <span>
                          {SLOT_LABELS[spec.slot] ?? spec.slot}
                          {spec.required ? ' *' : '（可选）'}
                        </span>
                        <select
                          value={inputs[spec.slot] ?? ''}
                          onChange={(e) => setInputs((prev) => ({ ...prev, [spec.slot]: e.target.value }))}
                        >
                          <option value="">
                            {loadingCatalog
                              ? '正在加载资产版本…'
                              : spec.required
                                ? `请选择${SLOT_LABELS[spec.slot] ?? spec.slot}…`
                                : '不选择'}
                          </option>
                          {selected && !options.includes(selected) && (
                            <option disabled value={inputs[spec.slot]}>请重新选择与任务匹配的示例</option>
                          )}
                          {options.length > 0 && (
                            <optgroup label="官方示例">
                              {options.map((item) => (
                                <option key={item.id} value={'example:' + item.id}>{item.name}</option>
                              ))}
                            </optgroup>
                          )}
                          {compatibleQueueTasks.length > 0 && (
                            <optgroup label="同队列上游任务产出（自动锁定）">
                              {compatibleQueueTasks.map((t) => (
                                <option key={t.id} value={`task:${t.id}`}>
                                  队列 #{t.position + 1} · {stageMeta(t.stage).label} ({shortId(t.id, 6)})
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label="已登记资产版本">
                            {compatibleVersions.map((v) => (
                              <option key={v.id} value={`ver:${v.id}`}>
                                {versionLabel(v)}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                        {selected && <span className="field-hint muted">{selected.description}</span>}
                        {!options.length && !compatibleVersions.length && !compatibleQueueTasks.length && !loadingCatalog && (
                          <span className="field-hint muted">
                            暂无兼容版本（需要：{spec.formats.map((f) => ASSET_FORMAT_META[f]?.label ?? f).join(' / ')}
                            ）
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
                {profilePicker}
              </section>

              <section className="panel">
                <div className="panel-head-row">
                  <div>
                    <h2 className="panel-title">4. {stageMeta(stage).label}参数配置</h2>
                    <p className="muted text-xs">{stageMeta(stage).desc}</p>
                  </div>
                  <div className="segmented">
                    <button
                      type="button"
                      className={!jsonMode ? 'active' : ''}
                      onClick={() => {
                        try {
                          const parsed = JSON.parse(rawJson);
                          if (!isRecord(parsed)) throw new Error();
                          setConfig(parsed);
                          setJsonMode(false);
                        } catch {
                          setError('JSON 格式有误，请修正后再切换回表单视图。');
                        }
                      }}
                    >
                      可视化表单
                    </button>
                    <button
                      type="button"
                      className={jsonMode ? 'active' : ''}
                      onClick={() => {
                        setRawJson(JSON.stringify(config, null, 2));
                        setJsonMode(true);
                      }}
                    >
                      高级 JSON
                    </button>
                  </div>
                </div>

                {jsonMode ? (
                  <label className="form-field">
                    <span>原始配置 JSON</span>
                    <textarea
                      rows={8}
                      spellCheck={false}
                      className="mono"
                      value={rawJson}
                      onChange={(e) => setRawJson(e.target.value)}
                    />
                  </label>
                ) : (
                  <TaskStageParams stage={stage} config={config} isAdmin={isAdmin} onUpdate={updateConfig} />
                )}
              </section>
            </>
          )}

          {error && (
            <div className="alert alert-danger" role="alert">
              {error}
            </div>
          )}

          <div className="composer-footer">
            <button type="button" className="btn-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={!plan.resources || submitting || loadingCatalog || (forkMode === 'resume' && !selectedCheckpoint?.can_full_resume)}
            >
              {submitting
                ? '正在提交任务…'
                : forkMode === 'resume'
                  ? '提交断点续训任务'
                  : targetQueueMode === 'standalone'
                    ? `提交${stageMeta(stage).label}任务`
                    : `加入队列并提交${stageMeta(stage).label}`}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function TaskStageParams({
  stage,
  config,
  isAdmin,
  onUpdate,
}: {
  stage: Stage;
  config: Record<string, unknown>;
  isAdmin: boolean;
  onUpdate: (patch: Record<string, unknown>) => void;
}) {
  if (stage === 'prepare-data') {
    const valFrac = Number(config.validation_fraction ?? 0.1);
    const testFrac = Number(config.test_fraction ?? 0.1);
    const fields = isRecord(config.fields) ? (config.fields as Record<string, string>) : { text: 'text' };
    return (
      <div className="stage-form-body">
        <div className="form-grid-3">
          <label className="form-field">
            <span>验证集比例</span>
            <input
              type="number"
              step="0.05"
              min={0}
              max={0.9}
              value={valFrac}
              onChange={(e) => onUpdate({ validation_fraction: Number(e.target.value) })}
            />
          </label>
          <label className="form-field">
            <span>测试集比例</span>
            <input
              type="number"
              step="0.05"
              min={0}
              max={0.9}
              value={testFrac}
              onChange={(e) => onUpdate({ test_fraction: Number(e.target.value) })}
            />
          </label>
          <label className="form-field">
            <span>随机种子</span>
            <input
              type="number"
              value={Number(config.seed ?? 42)}
              onChange={(e) => onUpdate({ seed: Number(e.target.value) || 0 })}
            />
          </label>
        </div>
        <div className="preset-bar">
          <span className="muted text-xs">字段映射预设：</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => onUpdate({ fields: { text: 'text' } })}>
            纯文本 (text)
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => onUpdate({ fields: { prompt: 'prompt', completion: 'completion' } })}
          >
            SFT (prompt/completion)
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => onUpdate({ fields: { prompt: 'prompt', target: 'target' } })}
          >
            GRPO (prompt/target)
          </button>
          <details className="provenance-details"><summary>当前映射</summary><code>{JSON.stringify(fields)}</code></details>
        </div>
      </div>
    );
  }

  if (stage === 'prepare-model') {
    const gpt2 = isRecord(config.gpt2) ? config.gpt2 : {};
    const layers = Number(gpt2.n_layer ?? 6);
    const hidden = Number(gpt2.n_embd ?? 384);
    const heads = Number(gpt2.n_head ?? 6);
    const context = Number(gpt2.n_positions ?? 256);
    const vocab = Number(config.vocab_size ?? 8192);
    const params = (vocab + context) * hidden + layers * (12 * hidden ** 2 + 13 * hidden) + 2 * hidden;
    return (
      <div className="stage-form-body">
        <div className="form-grid-4">
          <label className="form-field">
            <span>词表大小</span>
            <input
              type="number"
              min={260}
              max={65536}
              value={vocab}
              onChange={(e) => onUpdate({ vocab_size: Number(e.target.value) || 260 })}
            />
          </label>
          <label className="form-field">
            <span>序列长度</span>
            <input
              type="number"
              min={8}
              max={context}
              value={Number(config.sequence_length ?? 128)}
              onChange={(e) => onUpdate({ sequence_length: Number(e.target.value) || 8 })}
            />
          </label>
          <label className="form-field">
            <span>层数 (n_layer)</span>
            <input
              type="number"
              min={1}
              max={24}
              value={layers}
              onChange={(e) => onUpdate({ gpt2: { ...gpt2, n_layer: Number(e.target.value) || 1 } })}
            />
          </label>
          <label className="form-field">
            <span>隐藏维度 (n_embd)</span>
            <input
              type="number"
              min={32}
              max={1024}
              step={32}
              value={hidden}
              onChange={(e) => onUpdate({ gpt2: { ...gpt2, n_embd: Number(e.target.value) || 32 } })}
            />
          </label>
        </div>
        <div className="inline-hint-bar">
          <span>
            预计模型参数量：<strong className="mono">{formatParameters(params)}</strong>（n_head={heads}, n_positions=
            {context}）
          </span>
        </div>
      </div>
    );
  }

  if (stage === 'evaluate') {
    const metric = String(config.metric ?? 'perplexity');
    return (
      <div className="form-grid-3">
        <label className="form-field">
          <span>评估分集</span>
          <select value={String(config.split ?? 'test')} onChange={(e) => onUpdate({ split: e.target.value })}>
            <option value="test">测试集 (test)</option>
            <option value="validation">验证集 (validation)</option>
            <option value="train">训练集 (train)</option>
          </select>
        </label>
        <label className="form-field">
          <span>评估指标</span>
          <select value={metric} onChange={(e) => onUpdate({ metric: e.target.value })}>
            <option value="perplexity">困惑度 (Perplexity)</option>
            <option value="exact_match">精确匹配率 (Exact Match)</option>
          </select>
        </label>
        {metric === 'perplexity' ? (
          <label className="form-field">
            <span>评估序列长度</span>
            <input
              type="number"
              min={2}
              value={Number(config.sequence_length ?? 128)}
              onChange={(e) => onUpdate({ sequence_length: Number(e.target.value) || 2 })}
            />
          </label>
        ) : (
          <label className="form-field">
            <span>最大生成 Token 数</span>
            <input
              type="number"
              min={1}
              value={Number(config.max_new_tokens ?? 16)}
              onChange={(e) => onUpdate({ max_new_tokens: Number(e.target.value) || 1 })}
            />
          </label>
        )}
      </div>
    );
  }

  if (stage.startsWith('import-')) return <HubFields stage={stage} config={config} update={onUpdate} />;
  return (
    <>
      <TrainingFields
        key={stage}
        stage={stage}
        config={config}
        change={(next) => {
          const patch: Record<string, unknown> = { ...next };
          for (const key of Object.keys(config)) if (!(key in next)) patch[key] = undefined;
          onUpdate(patch);
        }}
      />
      {stage === 'grpo' && <Rewards config={config} update={onUpdate} isAdmin={isAdmin} />}
    </>
  );
}
