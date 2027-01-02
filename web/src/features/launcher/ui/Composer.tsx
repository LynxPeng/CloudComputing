import { useMemo, useState, type FormEvent } from 'react';
import { queueTaskLabel } from '@/shared/domain/queue';
import { draftConfig, resourcePlan, type Rates, type ResourceDrafts } from '@/shared/domain/resources';
import {
  cleanEmptyStrings,
  defaultStageConfig,
  requiredSlotsFor,
  STAGE_OUTPUT_FORMAT,
  STAGES,
  stageMeta,
  type InputSlotKey,
} from '@/shared/domain/stages';
import {
  ASSET_FORMAT_META,
  asNumber,
  formatBytes,
  isRecord,
  SLOT_LABELS,
  type AssetVersion,
  type CapacityCatalog,
  type Experiment,
  type LaunchPreset,
  type PipelineStage as Stage,
} from '@/shared/domain/types';
import { ContainerProfiles } from '@/shared/ui/ContainerProfiles';
import { DatasetUpload } from '@/shared/ui/DatasetUpload';
import { SelectField } from '@/shared/ui/SelectField';
import { uploadComposerAsset, useCreateExperimentBatch, useLauncherCatalog, useQueueTasks, useTrainingConfigSchema } from '../api/launcherApi';
import { grpoBudgetError, invalidSplit, missingMappedFields, objectiveError, validatePromptTemplate } from '../validation';
import { TaskStageParams } from './TaskStageParams';
import { PipelineReview } from './PipelineReview';
import { modelSettings } from '@/shared/api/gallery';

type DraftStage = {
  stage: Stage;
  inputs: Partial<Record<InputSlotKey, string>>;
  config: Record<string, unknown>;
  jsonMode: boolean;
  rawJson: string;
  jsonError: string;
};

type UploadedDataset = { id: string; name: string; bytes: number; format: string };
type UploadedModel = { id: string; name: string; bytes: number };
type UploadedReward = { id: string; name: string; functions: string[] };

function makeDraft(stage: Stage, patch: Record<string, unknown> = {}): DraftStage {
  const cfg = { ...defaultStageConfig(stage), ...patch };
  return {
    stage,
    inputs: {},
    config: cfg,
    jsonMode: false,
    rawJson: JSON.stringify(cfg, null, 2),
    jsonError: '',
  };
}

function versionLabel(v: AssetVersion): string {
  const fmt = ASSET_FORMAT_META[v.format]?.label ?? v.format;
  const stepText = v.step !== null && v.step !== undefined ? ` · 第 ${v.step} 步` : '';
  return `${v.name ?? ''} · v${v.version} (${fmt}${stepText})`;
}

function defaultSlotValue(
  slot: InputSlotKey,
  formats: string[],
  priorSteps: DraftStage[],
  datasetId?: string,
  modelId?: string,
): string {
  if (slot === 'baseline') return '';
  for (let i = priorSteps.length - 1; i >= 0; i -= 1) {
    if (formats.includes(STAGE_OUTPUT_FORMAT[priorSteps[i].stage])) {
      return `step:${i}`;
    }
  }
  if (slot === 'source' && datasetId) return `ver:${datasetId}`;
  if (slot === 'model' && modelId && formats.includes('model')) return `ver:${modelId}`;
  return '';
}

function selectStages(previous: DraftStage[], keys: Stage[]): DraftStage[] {
  const order = STAGES.map(({ key }) => key).filter((key) => keys.includes(key));
  return order.map((stage) => {
    const current = previous.find((item) => item.stage === stage);
    if (!current) return makeDraft(stage);
    const inputs = { ...current.inputs };
    // Explicit links follow their source through insertions. Don't silently
    // replace a removed source with a different model or dataset.
    for (const { slot } of requiredSlotsFor(stage)) {
      const value = inputs[slot];
      if (!value?.startsWith('step:')) continue;
      const source = previous[Number(value.slice(5))];
      const index = source ? order.indexOf(source.stage) : -1;
      inputs[slot] = index < 0 ? '' : `step:${index}`;
    }
    return { ...current, inputs };
  });
}

function gallerySteps(preset?: LaunchPreset): DraftStage[] {
  if (!preset?.architecture) {
    return STAGES.map(({key}) => makeDraft(key));
  }
  const settings = modelSettings(preset.architecture);
  const prepare = makeDraft('prepare-model', settings);
  const train = makeDraft('pretrain', {sequence_length:settings.sequence_length,
    ...(settings.architecture === 'bert_mlm' ? {objective:'masked_lm'} : {})});
  if (preset.inputs?.source) {
    const fields = preset.sourceFields;
    const raw = makeDraft('prepare-data', {fields:{text:fields?.includes('text') ? 'text' : fields?.[0] ?? 'text'}});
    raw.inputs.source = 'ver:' + preset.inputs.source;
    return [raw, prepare, train];
  }
  if (preset.inputs?.dataset) {
    prepare.inputs.dataset = train.inputs.dataset = 'ver:' + preset.inputs.dataset;
  }
  return [prepare, train];
}

export function Composer({
  preset,
  capacities,
  rates,
  isAdmin,
  onClose,
  onCreated,
}: {
  preset?: LaunchPreset;
  capacities: CapacityCatalog | null;
  rates?: Rates;
  isAdmin: boolean;
  onClose: () => void;
  onCreated: (item: Experiment, first: string) => void;
}) {
  const [newName, setName] = useState(preset?.architecture ? preset.architecture.name + ' 预训练' : '');
  const [steps, setSteps] = useState<DraftStage[]>(() => gallerySteps(preset));
  const [drafts, setDrafts] = useState<ResourceDrafts>({});
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [dataset, setDataset] = useState<UploadedDataset | null>(null);
  const [datasetDialog, openDataset] = useState(false);
  const [rewardPlugin, setRewardPlugin] = useState<UploadedReward | null>(null);
  const [modelAsset, setModelAsset] = useState<UploadedModel | null>(null);

  const { data: catalog } = useLauncherCatalog(true);
  const queue = catalog?.experiments.find(e => e.id === preset?.experimentId && !e.started_at);
  const { data: cart = [] } = useQueueTasks(preset?.experimentId, !!queue);
  const name = preset?.experimentId ? queue?.name ?? '' : newName;
  const versions = useMemo(() => catalog?.versions ?? [], [catalog]);
  const versionNames = new Map(versions.map((v) => ['ver:' + v.id, `${v.name ?? '资产'} · v${v.version}`]));
  for (const item of [dataset, modelAsset]) {
    if (item && !versionNames.has('ver:' + item.id)) versionNames.set('ver:' + item.id, item.name);
  }
  for (const task of cart) versionNames.set('task:' + task.id, '队列 ' + queueTaskLabel(task));
  const createExperiment = useCreateExperimentBatch(queue);
  const busy = uploading || createExperiment.isPending;

  const configs = steps.map((step) => draftConfig(step.config, step.rawJson, step.jsonMode));
  const inputs = steps.map((step, index) => Object.fromEntries(requiredSlotsFor(step.stage).map((spec) => [
    spec.slot,
    step.inputs[spec.slot] ?? defaultSlotValue(spec.slot, spec.formats, steps.slice(0, index), dataset?.id, modelAsset?.id),
  ])));
  function modelInfo(source?: string) {
    while (source?.startsWith('step:')) {
      const owner = Number(source.slice(5));
      if (steps[owner].stage === 'prepare-model') {
        const config = configs[owner];
        const shape = config.shape;
        return { upstreamModel: config, objective: config.architecture === 'bert_mlm' ? 'masked_lm' : 'causal_lm',
          context: isRecord(shape) ? asNumber(shape.n_positions) ?? 256 : 256 };
      }
      source = inputs[owner].model;
    }
    if (source?.startsWith('task:')) {
      const task = cart.find(t => t.id === source.slice(5));
      return {objective: task?.virtual_output.objective};
    }
    const model = versions.find((version) => source === 'ver:' + version.id)?.metadata ??
      (modelAsset && source === 'ver:' + modelAsset.id ? { bytes: modelAsset.bytes } : undefined);
    return { model, objective: model?.objective, context: asNumber(model?.context_length) };
  }
  const modelInputs = inputs.map(input => modelInfo(input.model));
  const { data: contract } = useTrainingConfigSchema('grpo', steps.some((step) => step.stage === 'grpo'));
  const budgetErrors = steps.map((step, index) => step.stage === 'grpo'
    ? grpoBudgetError(configs[index], contract?.limits, modelInputs[index].context) : '');
  const budgetError = budgetErrors.some(Boolean);
  const plans = steps.map(({ stage }, index) =>
    resourcePlan(
      stage,
      capacities?.[stage],
      {
        config: configs[index],
        dataset: versions.find((v) => (inputs[index].dataset ?? inputs[index].source) === 'ver:' + v.id)?.metadata ??
          (dataset && inputs[index].source === 'ver:' + dataset.id ? { bytes: dataset.bytes } : undefined),
        ...modelInputs[index],
      },
      drafts[stage],
      rates,
    ),
  );
  const profilesReady = plans.every((plan) => plan.resources);
  const selectedStageSet = new Set(steps.map((s) => s.stage));

  function updateStageConfig(stage: Stage, patch: Record<string, unknown>) {
    setSteps((current) =>
      current.map((item) => {
        if (item.stage !== stage) return item;
        const next = { ...item.config, ...patch };
        for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
        return { ...item, config: next, rawJson: JSON.stringify(next, null, 2), jsonError: '' };
      }),
    );
  }

  function updateStageInput(stage: Stage, slot: InputSlotKey, value: string) {
    setSteps((current) =>
      current.map((item) => (item.stage === stage ? { ...item, inputs: { ...item.inputs, [slot]: value } } : item)),
    );
  }

  function toggleJsonMode(stage: Stage, nextJsonMode: boolean) {
    setSteps((current) =>
      current.map((item) => {
        if (item.stage !== stage) return item;
        if (nextJsonMode) {
          return { ...item, jsonMode: true, rawJson: JSON.stringify(item.config, null, 2), jsonError: '' };
        }
        try {
          const parsed = JSON.parse(item.rawJson);
          if (!isRecord(parsed)) {
            return { ...item, jsonError: '配置必须是 JSON 对象 ({ ... })' };
          }
          return { ...item, jsonMode: false, config: parsed, jsonError: '' };
        } catch (err) {
          return { ...item, jsonError: `JSON 语法错误：${err instanceof Error ? err.message : String(err)}` };
        }
      }),
    );
  }

  function applyPreset(stageKeys: Stage[]) {
    setSteps((previous) => selectStages(previous, stageKeys));
  }

  function toggleStage(stage: Stage, checked: boolean) {
    const keys = [...selectedStageSet];
    applyPreset(checked ? [...keys, stage] : keys.filter((key) => key !== stage));
  }

  async function upload(file: File | undefined, kind: 'reward' | 'model') {
    if (!file) return;
    setUploading(true);
    setError('');
    try {
      const uploaded = await uploadComposerAsset(file, kind);
      if (uploaded.kind === 'reward') {
        setRewardPlugin({ id: uploaded.id, name: uploaded.name, functions: uploaded.functions });
      } else {
        setModelAsset({ id: uploaded.id, name: uploaded.name, bytes: uploaded.bytes });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUploading(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!profilesReady || budgetError || (preset?.experimentId && !queue)) return;
    setError('');
    try {
      const tasks = steps.map((step, index) => {
        const resources = plans[index].resources;
        const resolvedInputs: Record<string, string | { task_index: number } | { task_id: string }> = {};
        for (const spec of requiredSlotsFor(step.stage)) {
          const rawVal = inputs[index][spec.slot];
          if (!rawVal) {
            if (spec.required) {
              throw new Error(`请为「${stageMeta(step.stage).label}」选择「${SLOT_LABELS[spec.slot] ?? spec.slot}」`);
            }
            continue;
          }
          if (rawVal.startsWith('step:')) {
            resolvedInputs[spec.slot] = { task_index: Number(rawVal.slice(5)) };
          } else if (rawVal.startsWith('task:')) {
            resolvedInputs[spec.slot] = {task_id:rawVal.slice(5)};
          } else {
            resolvedInputs[spec.slot] = rawVal.startsWith('ver:') ? rawVal.slice(4) : rawVal;
          }
        }
        let cfg: Record<string, unknown>;
        if (step.jsonMode) {
          const parsed = JSON.parse(step.rawJson);
          if (!isRecord(parsed)) {
            throw new Error(`「${stageMeta(step.stage).label}」配置必须是 JSON 对象`);
          }
          cfg = parsed;
        } else {
          cfg = cleanEmptyStrings(step.config);
        }
        if (invalidSplit(step.stage, cfg)) throw new Error('请检查数据划分比例，确保训练集不为空。');
        validatePromptTemplate(step.stage, cfg);
        const incompatible = objectiveError(step.stage, cfg, modelInputs[index].objective) ||
          objectiveError(step.stage, cfg, modelInfo(inputs[index].baseline).objective, true);
        if (incompatible) throw new Error(incompatible);
        const data = resolvedInputs.dataset;
        if (typeof data === 'object' && 'task_index' in data) {
          const missing = missingMappedFields(step.stage, cfg, configs[data.task_index].fields);
          if (missing.length) throw new Error(
            `「${stageMeta(step.stage).label}」需要字段 ${missing.join('、')}，请在数据准备中保留这些字段或另选数据集。`,
          );
        }
        return { stage: step.stage, inputs: resolvedInputs, config: cfg, resources };
      });
      const created = await createExperiment.mutateAsync({ name: name.trim(), tasks });
      onCreated(created,created.tasks[0].id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <form className="composer-page" onSubmit={submit}>
      <p className="muted">模板用于批量添加任务。保存后还可以添加、复制或修改任务，确认后再执行队列。</p>
      <section className="panel">
        <h2 className="panel-title">1. 基本信息与文件资产</h2>
        <div className="form-row">
          <label className="form-field">
            <span>{preset?.experimentId ? '当前队列' : '实验名称'}</span>
            <input
              required
              readOnly={!!preset?.experimentId}
              maxLength={128}
              placeholder="例如：GPT2 微型英文预训练与 GRPO 对齐实验"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        </div>

        <div className="upload-grid">
          <div className={`upload-card ${dataset ? 'uploaded' : ''}`}>
            <span className="upload-title">上传训练数据集（可选）</span>
            <span className="upload-hint">支持 JSONL / NDJSON / Parquet，也可在下方选择已有资产</span>
            <button type="button" className="btn-secondary" disabled={busy} onClick={()=>openDataset(true)}>
              上传或续传个人数据集
            </button>
            {dataset && (
              <div className="upload-badge">
                <strong>{dataset.name}</strong>
                <span className="mono">
                  {dataset.format} · {formatBytes(dataset.bytes)}
                </span>
              </div>
            )}
          </div>
          {datasetDialog && <DatasetUpload close={()=>openDataset(false)} done={(result,filename)=>{
            setDataset({id:result.version_id,name:filename,bytes:result.bytes,format:result.source_format.toUpperCase()});
            updateStageInput('prepare-data','source',`ver:${result.version_id}`);
            openDataset(false);
            setError('');
          }}/>}

          {isAdmin && (
            <label className={`upload-card ${rewardPlugin ? 'uploaded' : ''}`}>
              <span className="upload-title">GRPO 奖励插件（管理员）</span>
              <span className="upload-hint">上传 Python 文件 (.py)，供 GRPO 阶段调用</span>
              <input
                type="file"
                accept=".py"
                disabled={busy}
                onChange={(e) => void upload(e.target.files?.[0], 'reward')}
              />
              {rewardPlugin && (
                <div className="upload-badge">
                  <strong>{rewardPlugin.name}</strong>
                  <span className="mono">
                    ID: {rewardPlugin.id} · 函数：{rewardPlugin.functions.join(', ')}
                  </span>
                </div>
              )}
            </label>
          )}

          <label className={`upload-card ${modelAsset ? 'uploaded' : ''}`}>
            <span className="upload-title">导入已有模型（可选）</span>
            <span className="upload-hint">Hugging Face 模型归档 (.tar.gz / .tgz)</span>
            <input
              type="file"
              accept=".tar.gz,.tgz"
              disabled={busy}
              onChange={(e) => void upload(e.target.files?.[0], 'model')}
            />
            {modelAsset && (
              <div className="upload-badge">
                <strong>{modelAsset.name}</strong>
                <span className="mono">{formatBytes(modelAsset.bytes)}</span>
              </div>
            )}
          </label>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head-row">
          <div>
            <h2 className="panel-title">2. 选择模板任务</h2>
          </div>
          <div className="preset-bar">
            <span className="muted text-xs">快捷组合：</span>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => applyPreset(['prepare-data', 'prepare-model', 'pretrain', 'evaluate'])}
            >
              数据 + 预训练 + 评估
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => applyPreset(['prepare-data', 'sft', 'evaluate'])}
            >
              指令微调 (SFT)
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => applyPreset(['prepare-data', 'grpo', 'evaluate'])}
            >
              GRPO 对齐
            </button>
            <button type="button" className="btn-ghost btn-xs" onClick={() => applyPreset(STAGES.map((s) => s.key))}>
              全部七阶段
            </button>
          </div>
        </div>

        <div className="stage-picker-grid">
          {STAGES.map((stage, index) => {
            const checked = selectedStageSet.has(stage.key);
            return (
              <label key={stage.key} className={`stage-pick-card ${checked ? 'checked' : ''}`}>
                <div className="stage-pick-top">
                  <input type="checkbox" checked={checked} onChange={(e) => toggleStage(stage.key, e.target.checked)} />
                  <span className="stage-num">{String(index + 1).padStart(2, '0')}</span>
                  <strong>{stage.label}</strong>
                </div>
                <span className="stage-pick-desc">{stage.desc}</span>
              </label>
            );
          })}
        </div>
      </section>

      {steps.length > 0 && (
        <section className="stage-config-list">
          <h2 className="section-caption">3. 阶段输入与参数配置</h2>
          {steps.map((step, index) => {
            const meta = stageMeta(step.stage);
            const prior = steps.slice(0, index);
            const slots = requiredSlotsFor(step.stage);

            return (
              <div className="panel stage-config-card" key={step.stage} id={'stage-' + step.stage} tabIndex={-1}>
                <div className="panel-head-row">
                  <div>
                    <h3 className="stage-config-title">
                      #{index + 1} {meta.label}
                      <span className="muted text-sm">（{step.stage}）</span>
                    </h3>
                    <p className="muted text-xs">{meta.desc}</p>
                  </div>
                  <div className="segmented">
                    {steps.length > 1 && (
                      <button type="button" onClick={() => document.getElementById('pipeline-review')?.focus()}>
                        核对流水线
                      </button>
                    )}
                    <button
                      type="button"
                      className={!step.jsonMode ? 'active' : ''}
                      onClick={() => toggleJsonMode(step.stage, false)}
                    >
                      可视化表单
                    </button>
                    <button
                      type="button"
                      className={step.jsonMode ? 'active' : ''}
                      onClick={() => toggleJsonMode(step.stage, true)}
                    >
                      高级 JSON
                    </button>
                  </div>
                </div>

                <div className="form-grid-2" style={{ marginBottom: '0.75rem' }}>
                  {slots.map((spec) => {
                    const selected = inputs[index][spec.slot];
                    const compatiblePrior = prior
                      .map((p, idx) => ({ idx, stage: p.stage }))
                      .filter((p) => spec.formats.includes(STAGE_OUTPUT_FORMAT[p.stage]));
                    const compatibleTasks = cart.filter(t => spec.formats.includes(t.virtual_output.format) &&
                      !objectiveError(step.stage, configs[index], t.virtual_output.objective, spec.slot === 'baseline'));
                    const compatibleVersions = versions.filter((v) => spec.formats.includes(v.format));

                    return (
                      <label className="form-field" key={spec.slot}>
                        <span>
                          {SLOT_LABELS[spec.slot] ?? spec.slot}
                          {spec.required ? ' *' : '（可选）'}
                        </span>
                        <SelectField
                          value={selected}
                          onChange={(nextVal) => updateStageInput(step.stage, spec.slot, nextVal)}
                        >
                          <option value="">
                            {spec.required ? `请选择${SLOT_LABELS[spec.slot] ?? spec.slot}…` : '不选择'}
                          </option>
                          {compatiblePrior.length > 0 && (
                            <optgroup label="虚拟结果 · 自动建立依赖">
                              {compatiblePrior.map((p) => (
                                <option key={p.idx} value={`step:${p.idx}`}>
                                  阶段 #{p.idx + 1} · {stageMeta(p.stage).label}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {!!compatibleTasks.length && (
                            <optgroup label="当前队列的虚拟结果">
                              {compatibleTasks.map(t => (
                                <option key={t.id} value={'task:' + t.id}>{versionNames.get('task:' + t.id)}</option>
                              ))}
                            </optgroup>
                          )}
                          {spec.slot === 'source' && dataset && (
                            <optgroup label="本次刚上传">
                              <option value={`ver:${dataset.id}`}>{dataset.name}（新上传）</option>
                            </optgroup>
                          )}
                          {spec.slot === 'model' && modelAsset && spec.formats.includes('model') && (
                            <optgroup label="本次刚上传">
                              <option value={`ver:${modelAsset.id}`}>{modelAsset.name}（新上传）</option>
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
                      </label>
                    );
                  })}
                </div>

                {capacities && (
                  <ContainerProfiles
                    stage={step.stage}
                    plan={plans[index]}
                    onChange={(fields) => setDrafts((current) => ({ ...current, [step.stage]: fields }))}
                  />
                )}
                {budgetErrors[index] && <div className="alert alert-danger" role="alert">{budgetErrors[index]}</div>}
                {step.jsonError && (
                  <div className="alert alert-danger" role="alert">
                    {step.jsonError}
                  </div>
                )}

                {step.jsonMode ? (
                  <label className="form-field">
                    <span>原始 JSON 配置</span>
                    <textarea
                      rows={7}
                      spellCheck={false}
                      className="mono"
                      value={step.rawJson}
                      onChange={(e) => {
                        const value = e.target.value;
                        setSteps((prev) =>
                          prev.map((item) =>
                            item.stage === step.stage ? { ...item, rawJson: value, jsonError: '' } : item,
                          ),
                        );
                      }}
                    />
                  </label>
                ) : (
                  <TaskStageParams
                    stage={step.stage}
                    config={step.config}
                    sourceFields={versions.find(v => 'ver:' + v.id === step.inputs.source)?.metadata.fields}
                    isAdmin={isAdmin}
                    onUpdate={(patch) => updateStageConfig(step.stage, patch)}
                  />
                )}
              </div>
            );
          })}
        </section>
      )}

      {steps.length > 1 && (
        <PipelineReview name={name.trim()} versionNames={versionNames}
          rows={steps.map(({stage}, index) => ({
            stage, inputs: inputs[index], config: configs[index],
            budgetError: budgetErrors[index],
            resources: plans[index].resources, gpu: capacities?.[stage]?.gpu_resource,
            hourly: plans[index].cost?.total,
          }))}
        />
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
        <button type="submit" className="btn-primary" disabled={busy || !profilesReady || !!budgetError || !steps.length || !name.trim()}>
          {busy ? '正在保存…' : queue ? `加入当前队列（${steps.length} 个任务）` : `保存草稿队列（共 ${steps.length} 个任务）`}
        </button>
      </div>
    </form>
  );
}
