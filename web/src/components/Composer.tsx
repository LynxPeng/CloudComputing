import { TrainingFields } from './TrainingFields';
import { ContainerProfiles } from './ContainerProfiles';
import { draftConfig, resourcePlan, type ResourceDrafts } from '../resources';
import React, { useState, type FormEvent } from 'react';
import { api, post } from '../api';
import {
  formatBytes,
  formatParameters,
  isRecord,
  STAGES,
  stageMeta,
  type Experiment,
  type CapacityCatalog,
  type PipelineStage as Stage,
} from '../types';

type DraftStage = {
  stage: Stage;
  config: Record<string, unknown>;
  jsonMode: boolean;
  rawJson: string;
  jsonError: string;
};

type UploadedDataset = { id: string; name: string; bytes: number; format: string };
type UploadedReward = { id: string; name: string; functions: string[] };
type UploadedModel = { id: string; name: string; bytes: number };

type RewardItem = {
  type: 'unique_characters' | 'exact_match' | 'python';
  weight: number;
  target_field?: string;
  plugin_id?: string;
  function?: string;
};

function defaultConfigFor(stage: Stage, assetId?: string): Record<string, unknown> {
  switch (stage) {
    case 'prepare-data':
      return {
        ...(assetId ? { asset_id: assetId } : {}),
        fields: { text: 'text' },
        validation_fraction: 0.1,
        test_fraction: 0.1,
        seed: 42,
      };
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
        sequence_length: 128,
        seed: 42,
        bf16: false,
      };
    case 'sft':
      return {
        steps: 20,
        batch_size: 1,
        gradient_accumulation: 1,
        learning_rate: 0.0002,
        sequence_length: 128,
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
        max_prompt_length: 256,
        max_completion_length: 32,
        learning_rate: 0.00001,
        beta: 0.0,
        temperature: 1.0,
        top_p: 1.0,
        rewards: [{ type: 'unique_characters', weight: 1.0 }],
      };
    case 'evaluate':
      return {
        split: 'test',
        metric: 'perplexity',
        text_field: 'text',
        sequence_length: 128,
      };
  }
}

function makeDraft(stage: Stage, assetId?: string): DraftStage {
  const cfg = defaultConfigFor(stage, assetId);
  return {
    stage,
    config: cfg,
    jsonMode: false,
    rawJson: JSON.stringify(cfg, null, 2),
    jsonError: '',
  };
}

function cleanEmptyStrings(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === '' || val === undefined || val === null) continue;
    if (isRecord(val)) {
      const cleaned = cleanEmptyStrings(val);
      if (Object.keys(cleaned).length > 0) result[key] = cleaned;
    } else {
      result[key] = val;
    }
  }
  return result;
}

export function Composer({
  capacities,
  isAdmin,
  onClose,
  onCreated,
}: {
  capacities: CapacityCatalog | null;
  isAdmin: boolean;
  onClose: () => void;
  onCreated: (item: Experiment) => void;
}) {
  const [name, setName] = useState('');
  const [steps, setSteps] = useState<DraftStage[]>([makeDraft('prepare-data')]);
  const [drafts, setDrafts] = useState<ResourceDrafts>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dataset, setDataset] = useState<UploadedDataset | null>(null);
  const [rewardPlugin, setRewardPlugin] = useState<UploadedReward | null>(null);
  const [modelAsset, setModelAsset] = useState<UploadedModel | null>(null);

  const configs = steps.map(step => draftConfig(step.config, step.rawJson, step.jsonMode));
  const modelIndex = steps.findIndex(step => step.stage === 'prepare-model');
  const plans = steps.map(({ stage }, index) => resourcePlan(stage, capacities?.[stage], {
    config: configs[index],
    dataset: dataset ? { bytes: dataset.bytes } : undefined,
    model: modelAsset && modelIndex < 0 ? { bytes: modelAsset.bytes } : undefined,
    upstreamModel: modelIndex >= 0 && modelIndex < index ? configs[modelIndex] : undefined,
  }, drafts[stage]));
  const profilesReady = plans.every(plan => plan.resources);

  const selectedStageSet = new Set(steps.map((s) => s.stage));

  function updateStageConfig(stage: Stage, updater: (prev: Record<string, unknown>) => Record<string, unknown>) {
    setSteps((current) =>
      current.map((item) => {
        if (item.stage !== stage) return item;
        const next = updater(item.config);
        return { ...item, config: next, rawJson: JSON.stringify(next, null, 2), jsonError: '' };
      }),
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
    setSteps(
      STAGES.filter((s) => stageKeys.includes(s.key)).map((s) => {
        const existing = steps.find((item) => item.stage === s.key);
        return existing ?? makeDraft(s.key, dataset?.id);
      }),
    );
  }

  function toggleStage(stage: Stage, checked: boolean) {
    setSteps((previous) =>
      checked
        ? STAGES.flatMap(({ key }) => {
            const existing = previous.find((item) => item.stage === key);
            if (existing) return [existing];
            if (key === stage) return [makeDraft(stage, dataset?.id)];
            return [];
          })
        : previous.filter((item) => item.stage !== stage),
    );
  }

  async function upload(file: File | undefined, kind: 'dataset' | 'reward' | 'model') {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      if (kind === 'reward') {
        const response = await api<{ plugin_id: string; functions: string[] }>(
          '/rewards',
          post({ source: await file.text() }),
        );
        setRewardPlugin({ id: response.plugin_id, name: file.name, functions: response.functions ?? ['reward'] });
      } else if (kind === 'model') {
        const response = await api<{ model_asset_id: string; bytes: number }>('/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/gzip' },
          body: file,
        });
        setModelAsset({ id: response.model_asset_id, name: file.name, bytes: response.bytes ?? file.size });
      } else {
        const isParquet = file.name.toLowerCase().endsWith('.parquet');
        const response = await api<{ asset_id: string; bytes: number; source_format: string }>('/datasets', {
          method: 'POST',
          headers: {
            'Content-Type': isParquet ? 'application/vnd.apache.parquet' : 'application/x-ndjson',
          },
          body: file,
        });
        setDataset({
          id: response.asset_id,
          name: file.name,
          bytes: response.bytes ?? file.size,
          format: (response.source_format ?? (isParquet ? 'parquet' : 'jsonl')).toUpperCase(),
        });
        updateStageConfig('prepare-data', (prev) => ({ ...prev, asset_id: response.asset_id }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!profilesReady) return;
    setBusy(true);
    setError('');
    try {
      const payloadStages = steps.map((step, index) => {
        const resources = plans[index].resources;
        if (step.jsonMode) {
          const parsed = JSON.parse(step.rawJson);
          if (!isRecord(parsed)) {
            throw new Error(`「${stageMeta(step.stage).label}」配置必须是 JSON 对象`);
          }
          return { stage: step.stage, config: parsed, resources };
        }
        return { stage: step.stage, config: cleanEmptyStrings(step.config), resources };
      });
      const item = await api<{ id: string }>('/pipelines', post({ name: name.trim(), stages: payloadStages }));
      onCreated({ id: item.id, name: name.trim(), created_at: new Date().toISOString() });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="composer-page" onSubmit={submit}>
      <section className="panel">
        <h2 className="panel-title">1. 基本信息与文件资产</h2>
        <div className="form-row">
          <label className="form-field">
            <span>实验名称</span>
            <input
              required
              maxLength={128}
              placeholder="例如：GPT2 微型英文预训练与 GRPO 对齐实验"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        </div>

        <div className="upload-grid">
          <label className={`upload-card ${dataset ? 'uploaded' : ''}`}>
            <span className="upload-title">训练数据集</span>
            <span className="upload-hint">支持 JSONL / NDJSON / Parquet（最大 16 MiB）</span>
            <input
              type="file"
              accept=".jsonl,.ndjson,.parquet"
              disabled={busy}
              onChange={(e) => upload(e.target.files?.[0], 'dataset')}
            />
            {dataset && (
              <div className="upload-badge">
                <strong>{dataset.name}</strong>
                <span className="mono">
                  {dataset.format} · {formatBytes(dataset.bytes)}
                </span>
              </div>
            )}
          </label>

          {isAdmin && (
            <label className={`upload-card ${rewardPlugin ? 'uploaded' : ''}`}>
              <span className="upload-title">GRPO 奖励插件（管理员）</span>
              <span className="upload-hint">上传 Python 文件 (.py)，供 GRPO 阶段调用</span>
              <input type="file" accept=".py" disabled={busy} onChange={(e) => upload(e.target.files?.[0], 'reward')} />
              {rewardPlugin && (
                <div className="upload-badge">
                  <strong>{rewardPlugin.name}</strong>
                  <span className="mono">入口函数：{rewardPlugin.functions.join(', ')}</span>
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
              onChange={(e) => upload(e.target.files?.[0], 'model')}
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
            <h2 className="panel-title">2. 选择运行阶段</h2>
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
          <h2 className="section-caption">3. 阶段参数配置</h2>
          {steps.map((step, index) => {
            const meta = stageMeta(step.stage);
            const hasUpstreamData = steps.slice(0, index).some((s) => s.stage === 'prepare-data');
            const hasUpstreamModel = steps
              .slice(0, index)
              .some((s) => ['prepare-model', 'pretrain', 'continue-pretrain', 'sft', 'grpo'].includes(s.stage));

            return (
              <div className="panel stage-config-card" key={step.stage}>
                <div className="panel-head-row">
                  <div>
                    <h3 className="stage-config-title">
                      {meta.label}
                      <span className="muted text-sm">（{step.stage}）</span>
                    </h3>
                    <p className="muted text-xs">{meta.desc}</p>
                  </div>
                  <div className="segmented">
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

                {capacities && (
                  <ContainerProfiles stage={step.stage} plan={plans[index]}
                    onChange={(fields) => setDrafts((current) => ({ ...current, [step.stage]: fields }))} />
                )}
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
                  <StageFormFields
                    stage={step.stage}
                    config={step.config}
                    onChange={(updater) => updateStageConfig(step.stage, updater)}
                    hasUpstreamData={hasUpstreamData}
                    hasUpstreamModel={hasUpstreamModel}
                    isAdmin={isAdmin}
                    rewardPlugin={rewardPlugin}
                    modelAsset={modelAsset}
                  />
                )}
              </div>
            );
          })}
        </section>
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
        <button type="submit" className="btn-primary" disabled={busy || !profilesReady || !steps.length || !name.trim()}>
          {busy ? '正在提交…' : `提交训练实验（共 ${steps.length} 个阶段）`}
        </button>
      </div>
    </form>
  );
}

function StageFormFields({
  stage,
  config,
  onChange,
  hasUpstreamData,
  hasUpstreamModel,
  isAdmin,
  rewardPlugin,
  modelAsset,
}: {
  stage: Stage;
  config: Record<string, unknown>;
  onChange: (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => void;
  hasUpstreamData: boolean;
  hasUpstreamModel: boolean;
  isAdmin: boolean;
  rewardPlugin: UploadedReward | null;
  modelAsset: UploadedModel | null;
}) {
  const setField = (key: string, value: unknown) => onChange((prev) => ({ ...prev, [key]: value }));

  if (stage === 'prepare-data') {
    const fields = isRecord(config.fields) ? (config.fields as Record<string, string>) : { text: 'text' };
    const fieldEntries = Object.entries(fields);
    const valFrac = Number(config.validation_fraction ?? 0.1);
    const testFrac = Number(config.test_fraction ?? 0.1);
    const trainFrac = Math.max(0, 1 - valFrac - testFrac);

    return (
      <div className="stage-form-body">
        <div className="form-grid-2">
          <label className="form-field">
            <span>上传数据资产 ID</span>
            <input
              className="mono"
              placeholder="请先在上方上传 JSONL 或 Parquet 文件"
              value={String(config.asset_id ?? '')}
              onChange={(e) => setField('asset_id', e.target.value.trim())}
            />
          </label>
          <label className="form-field">
            <span>随机划分种子 (Seed)</span>
            <input
              type="number"
              value={Number(config.seed ?? 42)}
              onChange={(e) => setField('seed', Number(e.target.value) || 0)}
            />
          </label>
        </div>

        <div className="form-grid-3">
          <label className="form-field">
            <span>验证集比例 (0 ~ 0.9)</span>
            <input
              type="number"
              step="0.05"
              min="0"
              max="0.9"
              value={valFrac}
              onChange={(e) => setField('validation_fraction', Number(e.target.value))}
            />
          </label>
          <label className="form-field">
            <span>测试集比例 (0 ~ 0.9)</span>
            <input
              type="number"
              step="0.05"
              min="0"
              max="0.9"
              value={testFrac}
              onChange={(e) => setField('test_fraction', Number(e.target.value))}
            />
          </label>
          <div className="form-field">
            <span>训练集比例（自动计算）</span>
            <div className="readonly-pill">{(trainFrac * 100).toFixed(1)}%</div>
          </div>
        </div>

        <div className="field-mapper">
          <div className="field-mapper-head">
            <span>字段映射（输出字段名 ← 原始数据列名）</span>
            <div className="preset-bar">
              <button type="button" className="btn-ghost btn-xs" onClick={() => setField('fields', { text: 'text' })}>
                纯文本 (text)
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setField('fields', { prompt: 'prompt', completion: 'completion' })}
              >
                指令对 (prompt/completion)
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setField('fields', { messages: 'messages' })}
              >
                对话 (messages)
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setField('fields', { prompt: 'prompt', target: 'target' })}
              >
                GRPO (prompt/target)
              </button>
            </div>
          </div>
          {fieldEntries.map(([outKey, inKey], idx) => (
            <div className="mapping-row" key={idx}>
              <input
                className="mono"
                placeholder="输出字段名"
                value={outKey}
                onChange={(e) => {
                  const nextKey = e.target.value;
                  const rebuilt: Record<string, string> = {};
                  fieldEntries.forEach(([k, v], i) => {
                    rebuilt[i === idx ? nextKey : k] = v;
                  });
                  setField('fields', rebuilt);
                }}
              />
              <span className="muted">←</span>
              <input
                className="mono"
                placeholder="源文件列名"
                value={inKey}
                onChange={(e) => setField('fields', { ...fields, [outKey]: e.target.value })}
              />
              {fieldEntries.length > 1 && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => {
                    const copy = { ...fields };
                    delete copy[outKey];
                    setField('fields', copy);
                  }}
                >
                  移除
                </button>
              )}
            </div>
          ))}
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => setField('fields', { ...fields, [`field_${fieldEntries.length + 1}`]: '' })}
          >
            + 添加字段映射
          </button>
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
    const estimatedParams = (vocab + context) * hidden + layers * (12 * hidden ** 2 + 13 * hidden) + 2 * hidden;
    const divisible = heads > 0 && hidden % heads === 0;

    const setGpt2 = (k: string, v: number) => setField('gpt2', { ...gpt2, [k]: v });

    return (
      <div className="stage-form-body">
        {!hasUpstreamData && (
          <div className="form-grid-2">
            <label className="form-field">
              <span>已有数据集 Run ID（无上游数据准备阶段时必填）</span>
              <input
                className="mono"
                placeholder="UUID"
                value={String(config.dataset_run_id ?? '')}
                onChange={(e) => setField('dataset_run_id', e.target.value.trim())}
              />
            </label>
            <label className="form-field">
              <span>数据集尝试次序</span>
              <input
                type="number"
                min={1}
                value={Number(config.dataset_attempt ?? 1)}
                onChange={(e) => setField('dataset_attempt', Number(e.target.value) || 1)}
              />
            </label>
          </div>
        )}

        <div className="form-grid-3">
          <label className="form-field">
            <span>分词文本字段</span>
            <input
              className="mono"
              value={String(config.text_field ?? 'text')}
              onChange={(e) => setField('text_field', e.target.value)}
            />
          </label>
          <label className="form-field">
            <span>词表大小 (260 ~ 65536)</span>
            <input
              type="number"
              min={260}
              max={65536}
              value={vocab}
              onChange={(e) => setField('vocab_size', Number(e.target.value) || 260)}
            />
          </label>
          <label className="form-field">
            <span>样本打包序列长度</span>
            <input
              type="number"
              min={8}
              max={context}
              value={Number(config.sequence_length ?? 128)}
              onChange={(e) => setField('sequence_length', Number(e.target.value) || 8)}
            />
          </label>
        </div>

        <div className="form-grid-4">
          <label className="form-field">
            <span>层数 (n_layer)</span>
            <input
              type="number"
              min={1}
              max={24}
              value={layers}
              onChange={(e) => setGpt2('n_layer', Number(e.target.value) || 1)}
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
              onChange={(e) => setGpt2('n_embd', Number(e.target.value) || 32)}
            />
          </label>
          <label className="form-field">
            <span>注意力头数 (n_head)</span>
            <input
              type="number"
              min={1}
              max={16}
              value={heads}
              onChange={(e) => setGpt2('n_head', Number(e.target.value) || 1)}
            />
          </label>
          <label className="form-field">
            <span>上下文上限 (n_positions)</span>
            <input
              type="number"
              min={16}
              max={4096}
              value={context}
              onChange={(e) => setGpt2('n_positions', Number(e.target.value) || 16)}
            />
          </label>
        </div>

        <div className="inline-hint-bar">
          <span>
            预计模型参数量：<strong className="mono">{formatParameters(estimatedParams)}</strong>（约{' '}
            {estimatedParams.toLocaleString('zh-CN')}）
          </span>
          {!divisible && <span className="tone-danger">隐藏维度 n_embd 必须能被注意力头数 n_head 整除</span>}
        </div>
      </div>
    );
  }

  if (stage === 'pretrain' || stage === 'continue-pretrain' || stage === 'sft') {
    return (
      <div className="stage-form-body">
        {(!hasUpstreamData || !hasUpstreamModel) && (
          <div className="form-grid-2">
            {!hasUpstreamData && (
              <label className="form-field">
                <span>已有数据集 Run ID</span>
                <input
                  className="mono"
                  placeholder="UUID"
                  value={String(config.dataset_run_id ?? '')}
                  onChange={(e) => setField('dataset_run_id', e.target.value.trim())}
                />
              </label>
            )}
            {!hasUpstreamModel && (
              <label className="form-field">
                <span>
                  已有模型 Run ID 或导入资产 ID
                  {modelAsset && (
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => onChange((prev) => ({ ...prev, model_asset_id: modelAsset.id, model_run_id: '' }))}
                    >
                      使用已上传模型
                    </button>
                  )}
                </span>
                <input
                  className="mono"
                  placeholder="输入 model_run_id (UUID)"
                  value={String(config.model_run_id ?? config.model_asset_id ?? '')}
                  onChange={(e) => {
                    const val = e.target.value.trim();
                    if (modelAsset && val === modelAsset.id) {
                      onChange((prev) => ({ ...prev, model_asset_id: val, model_run_id: '' }));
                    } else {
                      onChange((prev) => ({ ...prev, model_run_id: val, model_asset_id: '' }));
                    }
                  }}
                />
              </label>
            )}
          </div>
        )}

        <TrainingFields stage={stage} config={config} change={(next) => onChange(() => next)} />
      </div>
    );
  }

  if (stage === 'grpo') {
    const rewards: RewardItem[] = Array.isArray(config.rewards)
      ? (config.rewards as RewardItem[])
      : [{ type: 'unique_characters', weight: 1.0 }];
    const updateReward = (idx: number, patch: Partial<RewardItem>) => {
      const next = rewards.map((r, i) =>
        i === idx ? (patch.type ? { weight: r.weight, ...patch, type: patch.type } : { ...r, ...patch }) : r,
      );
      setField('rewards', next);
    };

    return (
      <div className="stage-form-body">
        {(!hasUpstreamData || !hasUpstreamModel) && (
          <div className="form-grid-2">
            {!hasUpstreamData && (
              <label className="form-field">
                <span>已有数据集 Run ID</span>
                <input
                  className="mono"
                  placeholder="UUID"
                  value={String(config.dataset_run_id ?? '')}
                  onChange={(e) => setField('dataset_run_id', e.target.value.trim())}
                />
              </label>
            )}
            {!hasUpstreamModel && (
              <label className="form-field">
                <span>已有模型 Run ID</span>
                <input
                  className="mono"
                  placeholder="UUID"
                  value={String(config.model_run_id ?? '')}
                  onChange={(e) => setField('model_run_id', e.target.value.trim())}
                />
              </label>
            )}
          </div>
        )}

        <div className="reward-builder">
          <div className="field-mapper-head">
            <span>奖励函数组合（1 ~ 8 项，按权重加权求和）</span>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={rewards.length >= 8}
              onClick={() => setField('rewards', [...rewards, { type: 'unique_characters', weight: 1.0 }])}
            >
              + 添加奖励函数
            </button>
          </div>

          {rewards.map((item, idx) => (
            <div className="reward-editor-row" key={idx}>
              <div className="form-grid-3">
                <label className="form-field">
                  <span>奖励类型</span>
                  <select
                    value={item.type}
                    onChange={(e) => {
                      const nextType = e.target.value as RewardItem['type'];
                      if (nextType === 'python' && rewardPlugin) {
                        updateReward(idx, {
                          type: nextType,
                          plugin_id: rewardPlugin.id,
                          function: rewardPlugin.functions[0] ?? 'reward',
                        });
                      } else if (nextType === 'exact_match') {
                        updateReward(idx, { type: nextType, target_field: 'target' });
                      } else {
                        updateReward(idx, { type: nextType });
                      }
                    }}
                  >
                    <option value="unique_characters">字符多样性（内置模板）</option>
                    <option value="exact_match">精确匹配（内置模板）</option>
                    {isAdmin && <option value="python">自定义 Python 插件（管理员）</option>}
                  </select>
                </label>

                <label className="form-field">
                  <span>权重 (weight)</span>
                  <input
                    type="number"
                    step="0.1"
                    value={item.weight}
                    onChange={(e) => updateReward(idx, { weight: Number(e.target.value) })}
                  />
                </label>

                {item.type === 'exact_match' && (
                  <label className="form-field">
                    <span>参考答案字段</span>
                    <input
                      className="mono"
                      value={item.target_field ?? 'target'}
                      onChange={(e) => updateReward(idx, { target_field: e.target.value })}
                    />
                  </label>
                )}

                {item.type === 'python' && (
                  <label className="form-field">
                    <span>入口函数名</span>
                    <input
                      className="mono"
                      value={item.function ?? 'reward'}
                      onChange={(e) => updateReward(idx, { function: e.target.value })}
                    />
                  </label>
                )}
              </div>

              {item.type === 'python' && (
                <div className="form-row">
                  <label className="form-field">
                    <span>
                      插件 ID (plugin_id)
                      {rewardPlugin && (
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() =>
                            updateReward(idx, {
                              plugin_id: rewardPlugin.id,
                              function: rewardPlugin.functions[0] ?? 'reward',
                            })
                          }
                        >
                          填入已上传插件
                        </button>
                      )}
                    </span>
                    <input
                      className="mono"
                      placeholder="请上传 .py 文件或粘贴 plugin_id"
                      value={item.plugin_id ?? ''}
                      onChange={(e) => updateReward(idx, { plugin_id: e.target.value.trim() })}
                    />
                  </label>
                </div>
              )}

              {rewards.length > 1 && (
                <button
                  type="button"
                  className="btn-ghost btn-xs reward-remove"
                  onClick={() =>
                    setField(
                      'rewards',
                      rewards.filter((_, i) => i !== idx),
                    )
                  }
                >
                  删除该奖励项
                </button>
              )}
            </div>
          ))}
        </div>

        <TrainingFields stage={stage} config={config} change={(next) => onChange(() => next)} />
      </div>
    );
  }

  // evaluate
  const metric = String(config.metric ?? 'perplexity');
  return (
    <div className="stage-form-body">
      <div className="form-grid-3">
        <label className="form-field">
          <span>评估分集</span>
          <select value={String(config.split ?? 'test')} onChange={(e) => setField('split', e.target.value)}>
            <option value="test">测试集 (test)</option>
            <option value="validation">验证集 (validation)</option>
            <option value="train">训练集 (train)</option>
          </select>
        </label>
        <label className="form-field">
          <span>评估指标</span>
          <select value={metric} onChange={(e) => setField('metric', e.target.value)}>
            <option value="perplexity">困惑度 (Perplexity)</option>
            <option value="exact_match">精确匹配率 (Exact Match)</option>
          </select>
        </label>
        <label className="form-field">
          <span>基线模型 Run ID（可选对比）</span>
          <input
            className="mono"
            placeholder="留空则仅评估当前模型"
            value={String(config.baseline_model_run_id ?? '')}
            onChange={(e) => setField('baseline_model_run_id', e.target.value.trim())}
          />
        </label>
      </div>

      {metric === 'perplexity' ? (
        <div className="form-grid-2">
          <label className="form-field">
            <span>评估文本字段名</span>
            <input
              className="mono"
              value={String(config.text_field ?? 'text')}
              onChange={(e) => setField('text_field', e.target.value)}
            />
          </label>
          <label className="form-field">
            <span>评估序列长度</span>
            <input
              type="number"
              min={2}
              value={Number(config.sequence_length ?? 128)}
              onChange={(e) => setField('sequence_length', Number(e.target.value) || 2)}
            />
          </label>
        </div>
      ) : (
        <div className="form-grid-3">
          <label className="form-field">
            <span>目标字段名</span>
            <input
              className="mono"
              value={String(config.target_field ?? 'completion')}
              onChange={(e) => setField('target_field', e.target.value)}
            />
          </label>
          <label className="form-field">
            <span>提示模板</span>
            <input
              className="mono"
              value={String(config.prompt_template ?? '{prompt}\n')}
              onChange={(e) => setField('prompt_template', e.target.value)}
            />
          </label>
          <label className="form-field">
            <span>最大生成 Token 数</span>
            <input
              type="number"
              min={1}
              value={Number(config.max_new_tokens ?? 16)}
              onChange={(e) => setField('max_new_tokens', Number(e.target.value) || 1)}
            />
          </label>
        </div>
      )}
    </div>
  );
}
