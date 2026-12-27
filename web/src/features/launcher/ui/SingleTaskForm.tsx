import { useMemo, useState, type FormEvent } from 'react';
import { registerExample, useOfficialExamples } from '@/shared/api/examplesApi';
import { registeredExample, supportsExample, type OfficialExample } from '@/shared/domain/officialExamples';
import { draftConfig, resourcePlan, type ResourceDrafts } from '@/shared/domain/resources';
import {
  defaultStageConfig,
  IMPORTS,
  isImportStage,
  requiredSlotsFor,
  STAGE_OUTPUT_FORMAT,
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
import {
  useCreateLauncherQueue,
  useLauncherCatalog,
  useQueueTasks,
  useSourceTask,
  useSubmitTask,
  useTrainingConfigSchema,
} from '../api/launcherApi';
import { grpoBudgetError, validatePromptTemplate } from '../validation';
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
  isAdmin,
  preset,
  onClose,
  onTaskCreated,
}: {
  capacities: CapacityCatalog | null;
  isAdmin: boolean;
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
    return initial;
  });
  const [resumeCheckpointId, setResumeCheckpointId] = useState(preset?.resumeCheckpoint?.id ?? '');
  const [outputAssetId, setOutputAssetId] = useState(preset?.outputAssetId ?? '');
  const [config, setConfig] = useState<Record<string, unknown>>(() => ({
    ...defaultStageConfig(preset?.stage ?? 'sft'),
    ...(preset?.stage === 'prepare-data' && preset.sourceFields
      ? { fields: Object.fromEntries(preset.sourceFields.map(f => [f, f])) } : {}),
  }));
  const [jsonMode, setJsonMode] = useState(false);
  const [rawJson, setRawJson] = useState(() => JSON.stringify(config, null, 2));
  const [drafts, setDrafts] = useState<ResourceDrafts>({});
  const [submitError, setSubmitError] = useState('');

  const { data: catalog, isLoading: loadingCatalog, error: catalogError } = useLauncherCatalog(true);
  const { data: examples = [], isError: examplesFailed } = useOfficialExamples(true);
  const assets = useMemo(() => catalog?.assets ?? [], [catalog]);
  const experiments = useMemo(() => catalog?.experiments ?? [], [catalog]);
  const versions = useMemo(() => catalog?.versions ?? [], [catalog]);

  const { data: queueTasks = [] } = useQueueTasks(
    selectedExperimentId || undefined,
    targetQueueMode === 'existing',
  );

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
  const createQueueMutation = useCreateLauncherQueue();
  const submitTaskMutation = useSubmitTask();
  const submitting = createQueueMutation.isPending || submitTaskMutation.isPending;

  function exampleFor(value?: string) {
    const version = versions.find((v) => 'ver:' + v.id === value);
    return version ? registeredExample(version, examples) : examples.find((e) => 'example:' + e.id === value);
  }

  function inputMetadata(slot: InputSlotKey) {
    if (forkMode === 'resume') return sourceTask?.inputs?.[slot]?.metadata;
    const selected = inputs[slot];
    return versions.find((v) => selected === 'ver:' + v.id)?.metadata ?? exampleFor(selected)?.metadata;
  }

  const currentConfig = forkMode === 'resume' ? (sourceTask?.config ?? {}) : draftConfig(config, rawJson, jsonMode);
  const checkGeneration = forkMode !== 'resume' && stage === 'grpo';
  const { data: contract } = useTrainingConfigSchema('grpo', checkGeneration);
  const budgetError = checkGeneration
    ? grpoBudgetError(currentConfig, contract?.limits, asNumber(inputMetadata('model')?.context_length))
    : '';
  const plan = resourcePlan(
    activeStage,
    capacities?.[activeStage],
    {
      config: currentConfig,
      dataset: inputMetadata(activeStage === 'prepare-data' ? 'source' : 'dataset'),
      model: inputMetadata('model'),
      baseline: inputMetadata('baseline'),
    },
    drafts[activeStage],
  );

  const outputKind = STAGE_OUTPUT_KIND[activeStage];
  const matchingOutputAssets = useMemo(() => assets.filter((a) => a.kind === outputKind), [assets, outputKind]);

  function handleStageChange(nextStage: Stage) {
    if (nextStage === stage) return;
    setStage(nextStage);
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
                .map((t) => ({ value: 'task:' + t.id, format: STAGE_OUTPUT_FORMAT[t.stage] }))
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
    if (!plan.resources || budgetError) return;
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

      if (targetQueueMode === 'new') {
        const created = await createQueueMutation.mutateAsync(newQueueName.trim());
        targetExperimentId = created.id;
        setSelectedExperimentId(created.id);
        setTargetQueueMode('existing');
      }

      const directImport = !targetExperimentId && !outputAssetId && forkMode !== 'resume' && isImportStage(stage);
      const endpoint = directImport
        ? '/imports/huggingface/' + stage.slice(7)
        : targetExperimentId
          ? `/experiments/${targetExperimentId}/tasks`
          : '/tasks';
      const payload = {
        ...(directImport ? (body.config as Record<string, unknown>) : body),
        resources: plan.resources,
      };
      const result = await submitTaskMutation.mutateAsync({ endpoint, payload });
      onTaskCreated(result.id, result.experiment_id ?? targetExperimentId);
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const error = budgetError || submitError || (catalogError instanceof Error ? catalogError.message : '');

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
              onChange={(e) => handleQueueModeChange(e.target.value as 'standalone' | 'existing' | 'new')}
            >
              <option value="standalone">独立任务</option>
              <option value="existing">加入已有队列</option>
              <option value="new">新建实验队列并加入</option>
            </select>
          </label>

          {targetQueueMode === 'existing' && (
            <label className="form-field">
              <span>选择实验队列</span>
              <select value={selectedExperimentId} onChange={(e) => handleExperimentChange(e.target.value)}>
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
            <div className="stage-pills-bar" role="group" aria-label="选择任务阶段">
              {[...STAGES, ...IMPORTS].map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`stage-pill-btn ${stage === s.key ? 'active' : ''}`}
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
                const options = examples.filter((item) => supportsExample(item, spec.slot, stage, config.metric));
                const selected = exampleFor(inputs[spec.slot]);
                const compatibleVersions = versions.filter((v) => {
                  if (!spec.formats.includes(v.format)) return false;
                  const item = registeredExample(v, examples);
                  return (
                    !item ||
                    (options.includes(item) && (isAdmin || 'ver:' + v.id === inputs[spec.slot] || v.name !== item.name))
                  );
                });
                const compatibleQueueTasks = queueTasks.filter((t) =>
                  spec.formats.includes(STAGE_OUTPUT_FORMAT[t.stage]),
                );
                return (
                  <label className="form-field" key={spec.slot + ':' + spec.formats.join(',')}>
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
                        <option disabled value={inputs[spec.slot]}>
                          请重新选择与任务匹配的示例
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
          disabled={
            !plan.resources || !!budgetError || submitting || loadingCatalog || (forkMode === 'resume' && !selectedCheckpoint?.can_full_resume)
          }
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
  );
}
