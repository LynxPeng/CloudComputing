import { Radio } from 'antd';
import { useMemo, useState, type FormEvent } from 'react';
import { registerExample, useOfficialExamples } from '@/shared/api/examplesApi';
import { registeredExample, supportsExample, type OfficialExample } from '@/shared/domain/officialExamples';
import { queueTaskLabel } from '@/shared/domain/queue';
import { credits, draftConfig, resourcePlan, type Rates, type ResourceDrafts } from '@/shared/domain/resources';
import {
  defaultStageConfig,
  IMPORTS,
  isImportStage,
  isTrainingStage,
  requiredSlotsFor,
  STAGE_OUTPUT_KIND,
  STAGES,
  stageMeta,
  type InputSlotKey,
} from '@/shared/domain/stages';
import {
  ASSET_FORMAT_META,
  asNumber,
  isRecord,
  shortId,
  SLOT_LABELS,
  type AssetVersion,
  type CapacityCatalog,
  type LaunchPreset,
  type Stage,
} from '@/shared/domain/types';
import { ContainerProfiles } from '@/shared/ui/ContainerProfiles';
import { SelectField } from '@/shared/ui/SelectField';
import {
  useLauncherCatalog,
  useQueueTasks,
  useSourceTask,
  useSubmitTask,
  useTrainingConfigSchema,
} from '../api/launcherApi';
import { grpoBudgetError, invalidSplit, objectiveError, validatePromptTemplate } from '../validation';
import { combinations, ParameterGrid, type Axis } from './ParameterGrid';
import { TaskStageParams } from './TaskStageParams';

function versionLabel(v: AssetVersion): string {
  const fmt = ASSET_FORMAT_META[v.format]?.label ?? v.format;
  const stepText = v.step !== null && v.step !== undefined ? ` · 第 ${v.step} 步` : '';
  return `${v.name ?? ''} · v${v.version} (${fmt}${stepText})`;
}

function stripQueueTaskInputs(
  inputs: Partial<Record<InputSlotKey, string>>,
): Partial<Record<InputSlotKey, string>> {
  return Object.fromEntries(Object.entries(inputs).filter(([, value]) => !value?.startsWith('task:')));
}

export function SingleTaskForm({
  capacities,
  rates,
  isAdmin,
  currentUserId,
  preset,
  onClose,
  onTaskCreated,
}: {
  capacities: CapacityCatalog | null;
  rates?: Rates;
  isAdmin: boolean;
  currentUserId?: string;
  preset?: LaunchPreset;
  onClose: () => void;
  onTaskCreated: (taskId: string, experimentId?: string | null) => void;
}) {
  const [forkMode, setForkMode] = useState<'weights' | 'resume'>(preset?.forkMode ?? 'weights');
  const [stage, setStage] = useState<Stage>(preset?.stage ?? 'sft');
  const [targetQueueMode, setTargetQueueMode] = useState<'standalone' | 'existing' | 'new'>(
    preset?.experimentId ? 'existing' : 'standalone',
  );
  const [selectedExperimentId, setSelectedExperimentId] = useState(preset?.experimentId ?? '');
  const [newQueueName, setNewQueueName] = useState('');

  const [inputs, setInputs] = useState<Partial<Record<InputSlotKey, string>>>(() => {
    const initial: Partial<Record<InputSlotKey, string>> = {};
    if (preset?.inputs) {
      for (const [k, v] of Object.entries(preset.inputs)) {
        if (v) initial[k as InputSlotKey] = `ver:${v}`;
      }
    }
    for (const [k, v] of Object.entries(preset?.inputTasks ?? {})) initial[k as InputSlotKey] = 'task:' + v;
    return initial;
  });
  const [resumeCheckpointId, setResumeCheckpointId] = useState(preset?.resumeCheckpoint?.id ?? '');
  const [outputAssetId, setOutputAssetId] = useState(preset?.outputAssetId ?? '');
  const [config, setConfig] = useState<Record<string, unknown>>(() => ({
    ...(preset?.config ?? defaultStageConfig(preset?.stage ?? 'sft')),
    ...(preset?.stage === 'prepare-data' && preset.sourceFields
      ? { fields: Object.fromEntries(preset.sourceFields.map(f => [f, f])) } : {}),
  }));
  const [jsonMode, setJsonMode] = useState(false);
  const [rawJson, setRawJson] = useState(() => JSON.stringify(config, null, 2));
  const [drafts, setDrafts] = useState<ResourceDrafts>(() => {
    const r = preset?.resources;
    return r && preset.stage ? { [preset.stage]: {
      cpu: String(r.cpu_cores), memory: String(r.memory_mib / 1024), disk: String(r.disk_mib / 1024),
    } } : {};
  });
  const editId = preset?.editTaskId;
  const [axes, setAxes] = useState<Axis[]>([]);
  const canSearch = targetQueueMode !== 'standalone' && forkMode === 'weights' && !editId && isTrainingStage(stage);
  const searching = canSearch && axes.length > 0;
  const [submitError, setSubmitError] = useState('');

  const { data: catalog, isLoading: loadingCatalog, error: catalogError } = useLauncherCatalog(true);
  const { data: examples = [], isError: examplesFailed } = useOfficialExamples(true);
  const assets = useMemo(() => catalog?.assets ?? [], [catalog]);
  const experiments = (catalog?.experiments ?? []).filter(exp =>
    !exp.started_at && (!isAdmin || exp.owner_id === currentUserId));
  const versions = useMemo(() => catalog?.versions ?? [], [catalog]);

  const { data: queue = [], error: queueError } = useQueueTasks(
    selectedExperimentId || undefined,
    targetQueueMode === 'existing',
  );

  const queueTasks = useMemo(() => {
    if (!editId) return queue;
    const children = new Map<string, string[]>();
    for (const task of queue) {
      for (const parent of Object.values(task.input_tasks)) {
        const list = children.get(parent) ?? [];
        list.push(task.id);
        children.set(parent, list);
      }
    }
    const excluded = new Set([editId]);
    for (const id of excluded) for (const child of children.get(id) ?? []) excluded.add(child);
    return queue.filter(task => !excluded.has(task.id));
  }, [queue, editId]);

  const checkpointVersions = useMemo(() => versions.filter((v) => v.format === 'checkpoint'), [versions]);
  const presetCheckpoint = preset?.resumeCheckpoint;
  const selectedCheckpoint = useMemo(
    () =>
      checkpointVersions.find((v) => v.id === resumeCheckpointId) ??
      (presetCheckpoint?.id === resumeCheckpointId ? presetCheckpoint : null),
    [checkpointVersions, resumeCheckpointId, presetCheckpoint],
  );

  const resumeSourceTask = selectedCheckpoint?.source_stage
    ? { id: selectedCheckpoint.source_run_id ?? '', stage: selectedCheckpoint.source_stage }
    : null;
  const resumeTotalSteps = selectedCheckpoint?.source_total_steps;
  const resumeAtEnd = selectedCheckpoint?.can_full_resume === false;
  const activeStage = forkMode === 'resume' && resumeSourceTask ? resumeSourceTask.stage : stage;
  const sourceId = forkMode === 'resume' ? resumeSourceTask?.id : undefined;

  const { data: sourceTask = null } = useSourceTask(sourceId);
  const submitTaskMutation = useSubmitTask();
  const [submitting, setSubmitting] = useState(false);

  function exampleFor(value?: string) {
    const version = versions.find((v) => 'ver:' + v.id === value);
    return version ? registeredExample(version, examples) : examples.find((e) => 'example:' + e.id === value);
  }

  function inputMetadata(slot: InputSlotKey): Record<string, unknown> | undefined {
    if (forkMode === 'resume') return sourceTask?.inputs?.[slot]?.metadata;
    const selected = inputs[slot];
    if (selected?.startsWith('task:')) return queueTasks.find(t => 'task:' + t.id === selected)?.virtual_output;
    return versions.find((v) => selected === 'ver:' + v.id)?.metadata ?? exampleFor(selected)?.metadata;
  }

  const currentConfig = forkMode === 'resume' ? (sourceTask?.config ?? {}) : draftConfig(config, rawJson, jsonMode);
  const checkGeneration = forkMode !== 'resume' && stage === 'grpo';
  const { data: contract } = useTrainingConfigSchema('grpo', checkGeneration);
  const workload = {
    dataset: inputMetadata(activeStage === 'prepare-data' ? 'source' : 'dataset'),
    model: inputMetadata('model'),
    baseline: inputMetadata('baseline'),
  };
  function planFor(config: Record<string, unknown>) {
    return resourcePlan(activeStage, capacities?.[activeStage], {...workload, config}, drafts[activeStage],
      forkMode === 'resume' && !sourceTask ? undefined : rates);
  }
  const plan = planFor(currentConfig);
  const grid = combinations(searching ? axes : []);
  const variants = grid.rows.map(overrides => {
    const variant = {...currentConfig, ...overrides};
    const profile = searching ? planFor(variant) : plan;
    const error = checkGeneration
      ? grpoBudgetError(variant, contract?.limits, asNumber(workload.model?.context_length)) : '';
    return { overrides, plan: profile, error: error || (searching ? profile.error : '') };
  });
  const invalid = variants.findIndex(v => v.error);
  const budgetError = grid.error || (invalid < 0 ? '' :
    (searching ? `组合 ${invalid+1} · ` : '') + variants[invalid].error);

  const outputKind = STAGE_OUTPUT_KIND[activeStage];
  const matchingOutputAssets = useMemo(() => assets.filter((a) => a.kind === outputKind), [assets, outputKind]);

  function handleStageChange(nextStage: Stage) {
    if (nextStage === stage) return;
    setStage(nextStage);
    setAxes([]);
    setSubmitError('');
    setInputs((current) =>
      Object.fromEntries(
        requiredSlotsFor(nextStage).flatMap(({ slot, formats }) => {
          const selected = current[slot];
          const example = exampleFor(selected);
          if (example) return supportsExample(example, slot, nextStage) ? [[slot, selected]] : [];
          const format = selected?.startsWith('ver:')
            ? versions.find((v) => 'ver:' + v.id === selected)?.format
            : queueTasks
                .map((t) => ({ value: 'task:' + t.id, format: t.virtual_output.format }))
                .find((t) => t.value === selected)?.format;
          return format && formats.includes(format) ? [[slot, selected]] : [];
        }),
      ),
    );
    const nextCfg = defaultStageConfig(nextStage);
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

  function handleQueueModeChange(nextMode: 'standalone' | 'existing' | 'new') {
    setTargetQueueMode(nextMode);
    setInputs(stripQueueTaskInputs);
  }

  function handleExperimentChange(nextExperimentId: string) {
    setSelectedExperimentId(nextExperimentId);
    setInputs(stripQueueTaskInputs);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if ((!searching && !plan.resources) || budgetError || submitting) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      let targetExperimentId: string | null = null;
      if (targetQueueMode === 'existing') {
        if (!selectedExperimentId) throw new Error('请选择目标实验队列');
        targetExperimentId = selectedExperimentId;
      }

      if (targetQueueMode === 'new' && !newQueueName.trim()) {
        throw new Error('请输入新实验队列名称');
      }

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
        if (invalidSplit(stage, parsedConfig)) throw new Error('请检查数据划分比例，确保训练集不为空。');
        validatePromptTemplate(stage, parsedConfig);
        if ('resources' in parsedConfig) {
          throw new Error('请在容器配置中填写资源。');
        }
        const resolvedInputs: Record<string, string | { task_id: string }> = {};
        const selections = new Map<InputSlotKey, OfficialExample>();
        for (const spec of requiredSlotsFor(stage)) {
          const val = inputs[spec.slot];
          if (!val) {
            if (spec.required) throw new Error(`请选择「${SLOT_LABELS[spec.slot] ?? spec.slot}」`);
            continue;
          }
          const item = exampleFor(val);
          if (spec.slot === 'model' || spec.slot === 'baseline') {
            const error = objectiveError(stage, parsedConfig, inputMetadata(spec.slot)?.objective, spec.slot === 'baseline');
            if (error) throw new Error(error);
          }
          if (item && !supportsExample(item, spec.slot, stage, parsedConfig.metric)) {
            throw new Error('请重新选择与任务匹配的官方示例');
          }
          if (val.startsWith('task:')) {
            if (!queueTasks.some((t) => 'task:' + t.id === val) || targetQueueMode !== 'existing') {
              throw new Error('请重新选择当前队列的上游任务');
            }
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

      const tasks = variants.map(({overrides, plan: profile}) => ({
        ...body,
        ...(searching ? {config: {...(body.config as Record<string,unknown>), ...overrides}} : {}),
        resources: profile.resources,
      }));
      if (targetQueueMode === 'new') {
        const created = await submitTaskMutation.mutateAsync({
          endpoint: '/experiments', payload: {name: newQueueName.trim(), tasks},
        });
        onTaskCreated(created.tasks![0].id, created.id);
      } else if (targetExperimentId) {
        const path = '/experiments/' + targetExperimentId;
        const result = await submitTaskMutation.mutateAsync({
          endpoint: editId ? `${path}/tasks/${editId}?revision=${preset.queueRevision}`
            : path + (searching ? '/batch' : '/tasks'),
          method: editId ? 'PUT' : 'POST',
          payload: searching ? {tasks} : tasks[0],
        });
        onTaskCreated(result.tasks?.[0].id ?? result.id, targetExperimentId);
      } else {
        const directImport = !outputAssetId && forkMode !== 'resume' && isImportStage(stage);
        const result = await submitTaskMutation.mutateAsync({
          endpoint: directImport ? '/imports/huggingface/' + stage.slice(7) : '/tasks',
          payload: directImport ? {...(body.config as Record<string, unknown>), resources:plan.resources} : tasks[0],
        });
        onTaskCreated(result.id, result.experiment_id ?? null);
      }
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  const error = budgetError || submitError || (targetQueueMode === 'existing' && queueError?.message) || (catalogError instanceof Error ? catalogError.message : '');

  const profilePicker = capacities && (
    <ContainerProfiles
      stage={activeStage}
      plan={plan}
      onChange={(fields) => setDrafts((current) => ({ ...current, [activeStage]: fields }))}
    />
  );

  return (
    <form className="composer-page" onSubmit={handleSubmit}>
      <section className="panel">
        <h2 className="panel-title">1. 任务方式</h2>
        <div className="fork-mode-grid">
          <label className={`fork-mode-card ${forkMode === 'weights' ? 'active' : ''}`}>
            <input
              type="radio"
              name="forkMode"
              disabled={!!editId}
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
              disabled={!!editId}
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
        {!preset?.experimentId && <Radio.Group aria-label="运行方式" className="queue-choices" value={targetQueueMode}
          onChange={e => handleQueueModeChange(e.target.value)}>
          <Radio value="standalone">独立任务</Radio>
          <Radio value="existing">加入已有队列</Radio>
          <Radio value="new">新建实验队列并加入</Radio>
        </Radio.Group>}
        {targetQueueMode !== 'standalone' && <p className="muted text-xs">
          加入后保存为草稿。可引用同队列的虚拟结果，点击「执行队列」后才开始调度。
        </p>}
        <div className="form-grid-2">
          {targetQueueMode === 'existing' && (
            <label className="form-field">
              <span>选择实验队列</span>
              <SelectField disabled={!!preset?.experimentId} value={selectedExperimentId} onChange={handleExperimentChange}>
                <option value="">请选择实验队列…</option>
                {experiments.map((exp) => (
                  <option key={exp.id} value={exp.id}>
                    {exp.name} ({shortId(exp.id, 6)})
                  </option>
                ))}
              </SelectField>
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
            <SelectField value={outputAssetId} onChange={setOutputAssetId}>
              <option value="">自动创建新资产</option>
              {matchingOutputAssets.map((a) => (
                <option key={a.id} value={a.id}>
                  追加到「{a.name}」(当前 v{a.version_count})
                </option>
              ))}
            </SelectField>
          </label>
        </div>
      </section>

      {forkMode === 'resume' ? (
        <section className="panel">
          <h2 className="panel-title">3. 选择检查点与容器配置</h2>
          <label className="form-field">
            <span>已登记的检查点版本</span>
            <SelectField value={resumeCheckpointId} onChange={setResumeCheckpointId}>
              <option value="">{loadingCatalog ? '正在加载检查点列表…' : '请选择检查点版本…'}</option>
              {checkpointVersions.map((v) => (
                <option key={v.id} value={v.id}>
                  {versionLabel(v)}
                </option>
              ))}
            </SelectField>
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
            <div className="stage-pills-bar" role="group" aria-label="选择任务阶段">
              {[...STAGES, ...IMPORTS].map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`stage-pill-btn ${stage === s.key ? 'active' : ''}`}
                  disabled={!!editId && stage !== s.key}
                  aria-pressed={stage === s.key}
                  onClick={() => handleStageChange(s.key)}
                >
                  {s.label}
                </button>
              ))}
            </div>

            {examplesFailed && <p role="status">官方示例加载失败，仍可选择已登记资产。</p>}
            <div className="form-grid-2" style={{ marginTop: '1rem' }}>
              {requiredSlotsFor(stage).map((spec) => {
                const options = examples.filter((item) => supportsExample(item, spec.slot, stage, currentConfig.metric)
                  && !objectiveError(stage, currentConfig, item.metadata.objective));
                const selected = exampleFor(inputs[spec.slot]);
                const compatibleVersions = versions.filter((v) => {
                  if (!spec.formats.includes(v.format)) return false;
                  if ((spec.slot === 'model' || spec.slot === 'baseline') &&
                      objectiveError(stage, currentConfig, v.metadata?.objective)) return false;
                  const item = registeredExample(v, examples);
                  return (
                    !item ||
                    (options.includes(item) && (isAdmin || 'ver:' + v.id === inputs[spec.slot] || v.name !== item.name))
                  );
                });
                const compatibleQueueTasks = queueTasks.filter((t) =>
                  spec.formats.includes(t.virtual_output.format)
                  && !objectiveError(stage, currentConfig, t.virtual_output.objective, spec.slot === 'baseline'),
                );
                return (
                  <label className="form-field" key={spec.slot + ':' + spec.formats.join(',')}>
                    <span>
                      {SLOT_LABELS[spec.slot] ?? spec.slot}
                      {spec.required ? ' *' : '（可选）'}
                    </span>
                    <SelectField
                      value={inputs[spec.slot] ?? ''}
                      onChange={(nextVal) => setInputs((prev) => ({ ...prev, [spec.slot]: nextVal }))}
                    >
                      <option value="">
                        {loadingCatalog
                          ? '正在加载资产版本…'
                          : spec.required
                            ? `请选择${SLOT_LABELS[spec.slot] ?? spec.slot}…`
                            : '不选择'}
                      </option>
                      {((inputs[spec.slot]?.startsWith('task:') &&
                        !compatibleQueueTasks.some(t => 'task:' + t.id === inputs[spec.slot])) ||
                        (selected && !options.includes(selected)) || (inputs[spec.slot]?.startsWith('ver:') &&
                        !compatibleVersions.some(v => 'ver:' + v.id === inputs[spec.slot]))) && (
                        <option disabled value={inputs[spec.slot]}>
                          请重新选择与任务匹配的输入
                        </option>
                      )}
                      {options.length > 0 && (
                        <optgroup label="官方示例">
                          {options.map((item) => (
                            <option key={item.id} value={'example:' + item.id}>
                              {item.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {compatibleQueueTasks.length > 0 && (
                        <optgroup label="队列虚拟结果 · 自动建立依赖">
                          {compatibleQueueTasks.map((t) => (
                            <option key={t.id} value={`task:${t.id}`}>
                              {queueTaskLabel(t)} · {ASSET_FORMAT_META[t.virtual_output.format].label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {compatibleVersions.length > 0 && (
                        <optgroup label="已登记资产版本">
                          {compatibleVersions.map((v) => (
                            <option key={v.id} value={`ver:${v.id}`}>
                              {versionLabel(v)}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </SelectField>
                    {selected && <span className="field-hint muted">{selected.description}</span>}
                    {!options.length && !compatibleVersions.length && !compatibleQueueTasks.length && !loadingCatalog && (
                      <span className="field-hint muted">
                        暂无兼容版本（需要：{spec.formats.map((f) => ASSET_FORMAT_META[f]?.label ?? f).join(' / ')}）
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
              <div key={stage} className="stage-description">
                <h2 className="panel-title">4. {stageMeta(stage).label}参数配置</h2>
                <p className="muted text-xs">{stageMeta(stage).desc}</p>
              </div>
              <div className="segmented">
                <button
                  type="button"
                  className={!jsonMode ? 'active' : ''}
                  onClick={() => {
                    if (!jsonMode) return;
                    try {
                      const parsed = JSON.parse(rawJson);
                      if (!isRecord(parsed)) throw new Error();
                      setConfig(parsed);
                      setJsonMode(false);
                      setSubmitError('');
                    } catch {
                      setSubmitError('JSON 格式有误，请修正后再切换回表单视图。');
                    }
                  }}
                >
                  可视化表单
                </button>
                <button
                  type="button"
                  className={jsonMode ? 'active' : ''}
                  onClick={() => {
                    if (jsonMode) return;
                    setRawJson(JSON.stringify(config, null, 2));
                    setJsonMode(true);
                  }}
                >
                  高级 JSON
                </button>
              </div>
            </div>

            <div className="stage-params" key={stage}>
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
                <TaskStageParams stage={stage} config={config} isAdmin={isAdmin} onUpdate={updateConfig}
                  sourceFields={inputMetadata('source')?.fields} />
              )}
            </div>
          </section>
        </>
      )}

      {canSearch && <ParameterGrid axes={axes} onChange={setAxes} variants={variants} />}

      {error && (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      )}

      <div className="composer-footer">
        {searching && !!variants.length && <span className="submit-cost">{variants.length} 个组合 · 逐项费率见预览</span>}
        {!searching && plan.cost && <span className="submit-cost">预计消耗 <strong>{credits(plan.cost.total)} 积分/小时</strong></span>}
        <button type="button" className="btn-secondary" onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          className="btn-primary"
          disabled={
            (!searching && !plan.resources) || !!budgetError || submitting || loadingCatalog || (forkMode === 'resume' && !selectedCheckpoint?.can_full_resume)
          }
        >
          {submitting ? '正在保存…' : editId ? '保存修改'
            : searching ? `加入队列（${variants.length} 个任务）`
            : targetQueueMode !== 'standalone' ? '加入队列'
            : forkMode === 'resume' ? '提交断点续训任务' : `提交${stageMeta(stage).label}任务`}
        </button>
      </div>
    </form>
  );
}
