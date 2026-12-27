import { estimateGptParameters, isImportStage } from '@/shared/domain/stages';
import { formatParameters, isRecord, type Stage } from '@/shared/domain/types';
import { HubFields, Rewards } from './HubFields';
import { TrainingFields } from './TrainingFields';
import { modelSettings, useGallery } from '@/shared/api/gallery';

export function TaskStageParams({
  stage,
  config,
  sourceFields,
  isAdmin,
  onUpdate,
}: {
  stage: Stage;
  config: Record<string, unknown>;
  sourceFields?: unknown;
  isAdmin: boolean;
  onUpdate: (patch: Record<string, unknown>) => void;
}) {
  const gallery = useGallery(stage === 'prepare-model');
  if (stage === 'prepare-data') {
    const valFrac = Number(config.validation_fraction ?? 0.1);
    const testFrac = Number(config.test_fraction ?? 0.1);
    const fields = isRecord(config.fields) ? (config.fields as Record<string, string>) : { text: 'text' };
    const columns = Array.isArray(sourceFields) ? sourceFields.filter((key): key is string => typeof key === 'string') : [];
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
          {([['trim', '去除首尾空白'], ['deduplicate', '删除重复记录'], ['shuffle', '划分前打乱']] as const).map(([key,label]) =>
            <label key={key}><input type="checkbox" checked={config[key] !== false}
              onChange={e => onUpdate({ [key]: e.target.checked })} /> {label}</label>)}
        </div>
        <div className="preset-bar">
          <span className="muted text-xs">字段映射预设：</span>
          {columns.length > 0 && <button type="button" className="btn-ghost btn-xs"
            onClick={() => onUpdate({ fields:Object.fromEntries(columns.map(key => [key,key])) })}>保留全部字段</button>}
          <button type="button" className="btn-ghost btn-xs" onClick={() => onUpdate({ fields: { text: 'text' } })}>
            纯文本 (text)
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={!!columns.length && (!columns.includes('prompt') || !columns.includes('completion'))}
            onClick={() => onUpdate({ fields: { prompt: 'prompt', completion: 'completion' } })}
          >
            SFT (prompt/completion)
          </button>
          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={!!columns.length && (!columns.includes('prompt') || !columns.includes('target'))}
            onClick={() => onUpdate({ fields: { prompt: 'prompt', target: 'target' } })}
          >
            GRPO (prompt/target)
          </button>
          {!columns.length && <details className="provenance-details">
            <summary>当前映射</summary>
            <code>{JSON.stringify(fields)}</code>
          </details>}
        </div>
        {columns.length > 0 && <div className="form-grid-3">
          {Object.entries(fields).map(([key, value]) =>
            <label key={key} className="form-field"><span>输出 {key} 的来源</span>
              <select required value={columns.includes(value) ? value : ''} onChange={event => {
                const next = { ...fields, [key]:event.target.value };
                if (!event.target.value) delete next[key];
                onUpdate({fields:next});
              }}>
                {!columns.includes(value) && <option value="" disabled>请选择原始字段</option>}
                {columns.map(field => <option key={field} value={field}>{field}</option>)}
                {Object.keys(fields).length > 1 && <option value="">移除此字段</option>}
              </select>
            </label>)}
        </div>}
      </div>
    );
  }

  if (stage === 'prepare-model') {
    const models = gallery.data?.architectures ?? [];
    const current = models.find(m => m.id === config.gallery_id && m.version === config.gallery_version);
    const custom = !config.gallery_id && models.find(m => m.engine === (config.architecture ?? 'gpt2'));
    const gpt2 = isRecord(config.shape) ? config.shape : isRecord(config.gpt2) ? config.gpt2 : {};
    const layers = Number(gpt2.n_layer ?? 6);
    const hidden = Number(gpt2.n_embd ?? 384);
    const heads = Number(gpt2.n_head ?? 6);
    const context = Number(gpt2.n_positions ?? 256);
    const vocab = Number(config.vocab_size ?? 8192);
    const params = estimateGptParameters(config);
    return (
      <div className="stage-form-body">
        <div className="form-grid-4">
          <label className="form-field">
            <span>模型架构</span>
            <select required value={current?.id ?? (custom ? 'custom' : '')}
              onChange={e => {
                const model = gallery.data?.architectures.find(m => m.id === e.target.value);
                if (model) onUpdate({ ...modelSettings(model), gpt2: undefined });
              }}>
              <option value="" disabled>请选择已上架架构</option>
              {custom && <option value="custom">{custom.family} · 自定义</option>}
              {models.map(m => <option value={m.id} key={m.id}>{m.name} · {m.family}</option>)}
            </select>
          </label>
          <label className="form-field"><span>注意力头数</span>
            <input type="number" min={1} max={16} value={heads}
              onChange={e => onUpdate({ shape: { ...gpt2, n_head: Number(e.target.value) }, gpt2: undefined })} />
          </label>
          <label className="form-field"><span>上下文长度</span>
            <input type="number" min={16} max={4096} value={context}
              onChange={e => onUpdate({ shape: { ...gpt2, n_positions: Number(e.target.value) }, gpt2: undefined })} />
          </label>
          <label className="form-field"><span>训练文本字段</span>
            <input required value={String(config.text_field ?? 'text')} onChange={e => onUpdate({text_field:e.target.value})} />
          </label>
        </div>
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
              onChange={(e) => onUpdate({ gpt2: undefined, shape: { ...gpt2, n_layer: Number(e.target.value) || 1 } })}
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
              onChange={(e) => onUpdate({ gpt2: undefined, shape: { ...gpt2, n_embd: Number(e.target.value) || 32 } })}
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
      <div className="form-grid-3 evaluation-fields">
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
          <select value={metric} onChange={(e) => onUpdate(e.target.value === 'exact_match'
            ? { metric: 'exact_match', sequence_length: undefined, text_field: undefined }
            : { metric: 'perplexity', max_new_tokens: undefined, prompt_template: undefined, target_field: undefined })}>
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
          <>
            <label className="form-field">
              <span>最大生成 Token 数</span>
              <input
                type="number"
                min={1}
                value={Number(config.max_new_tokens ?? 16)}
                onChange={(e) => onUpdate({ max_new_tokens: Number(e.target.value) || 1 })}
              />
            </label>
            <label className="form-field">
              <span>参考答案字段</span>
              <input value={String(config.target_field ?? '')} placeholder="completion"
                onChange={(e) => onUpdate({target_field: e.target.value || undefined})} />
            </label>
            <label className="form-field">
              <span>评估提示模板</span>
              <textarea rows={2} placeholder="默认在 {prompt} 后换行" value={String(config.prompt_template ?? '')}
                onChange={(e) => onUpdate({prompt_template: e.target.value || undefined})} />
            </label>
            <p className="muted text-xs">模板须包含一个 <code>{'{prompt}'}</code>。请与训练时的提问格式保持一致，包括换行。</p>
          </>
        )}
      </div>
    );
  }

  if (isImportStage(stage)) return <HubFields stage={stage} config={config} update={onUpdate} />;
  return (
    <>
      <TrainingFields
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
