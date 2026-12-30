import { RangeField, ToggleField } from '@/shared/ui/ParameterFields';
import { SelectField } from '@/shared/ui/SelectField';
import { estimateGptParameters, isImportStage } from '@/shared/domain/stages';
import { formatParameters, isRecord, type Stage } from '@/shared/domain/types';
import { HubFields, Rewards } from './HubFields';
import { TrainingFields } from './TrainingFields';
import { EvaluationFields } from './EvaluationFields';
import { modelSettings, useGallery } from '@/shared/api/gallery';
import { invalidSplit } from '../validation';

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
          <RangeField label="验证集比例" min={0} max={1} dragMax={0.99} dragStep={0.01} percent value={valFrac}
            onChange={v => onUpdate({ validation_fraction: Number(v) })} />
          <RangeField label="测试集比例" min={0} max={1} dragMax={0.99} dragStep={0.01} percent value={testFrac}
            onChange={v => onUpdate({ test_fraction: Number(v) })} />
          <label className="form-field">
            <span>随机种子</span>
            <input
              type="number"
              value={Number(config.seed ?? 42)}
              onChange={(e) => onUpdate({ seed: Number(e.target.value) || 0 })}
            />
          </label>
        </div>
        {invalidSplit(stage, config)
          ? <div className="alert alert-warn" role="alert">验证集与测试集之和须小于 100%，请为训练集留出数据。</div>
          : <div className="profile-summary">
              <div aria-hidden="true" className="split-ratio">
                <i style={{width: (100 * (1 - valFrac - testFrac)) + '%'}} />
                <i style={{width: 100 * valFrac + '%'}} />
                <i style={{width: 100 * testFrac + '%'}} />
              </div>
              <strong>训练集 {+(100 * (1 - valFrac - testFrac)).toFixed(3)}%</strong>
              <span>验证集 {+(100 * valFrac).toFixed(3)}%</span>
              <span>测试集 {+(100 * testFrac).toFixed(3)}%</span>
            </div>}
        <div className="form-grid-3">
          {([['trim', '去除首尾空白'], ['deduplicate', '删除重复记录'], ['shuffle', '划分前打乱']] as const).map(([key,label]) =>
            <ToggleField key={key} label={label} checked={config[key] !== false}
              onChange={checked => onUpdate({ [key]: checked })} />)}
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
              <SelectField required value={columns.includes(value) ? value : ''} onChange={nextVal => {
                const next = { ...fields, [key]:nextVal };
                if (!nextVal) delete next[key];
                onUpdate({fields:next});
              }}>
                {!columns.includes(value) && <option value="" disabled>请选择原始字段</option>}
                {columns.map(field => <option key={field} value={field}>{field}</option>)}
                {Object.keys(fields).length > 1 && <option value="">移除此字段</option>}
              </SelectField>
            </label>)}
        </div>}
      </div>
    );
  }

  if (stage === 'prepare-model') {
    const models = gallery.data?.architectures ?? [];
    const current = models.find(m => m.id === config.gallery_id && m.version === config.gallery_version);
    const custom = !config.gallery_id && models.find(m => m.engine === (config.architecture ?? 'gpt2'));
    const shape = isRecord(config.shape) ? config.shape : {};
    const layers = Number(shape.n_layer ?? 6);
    const hidden = Number(shape.n_embd ?? 384);
    const heads = Number(shape.n_head ?? 6);
    const rotary = config.architecture === 'llama' || config.architecture === 'qwen2';
    const multiple = (Number.isInteger(heads) && heads >= 1 && heads <= 16 ? heads : 1) * (rotary ? 2 : 1);
    const context = Number(shape.n_positions ?? 256);
    const vocab = Number(config.vocab_size ?? 8192);
    const params = estimateGptParameters(config);
    return (
      <div className="stage-form-body">
        <div className="form-grid-4">
          <label className="form-field">
            <span>模型架构</span>
            <SelectField required value={current?.id ?? (custom ? 'custom' : '')}
              onChange={nextVal => {
                const model = gallery.data?.architectures.find(m => m.id === nextVal);
                if (model) onUpdate(modelSettings(model));
              }}>
              <option value="" disabled>请选择已上架架构</option>
              {custom && <option value="custom">{custom.family} · 自定义</option>}
              {models.map(m => <option value={m.id} key={m.id}>{m.name} · {m.family}</option>)}
            </SelectField>
          </label>
          <RangeField label="注意力头数" min={1} max={16} step={1} value={heads}
            onChange={v => onUpdate({ shape: { ...shape, n_head: Number(v) } })} />
          <RangeField label="上下文长度" min={16} max={4096} step={1} dragStep={16} value={context}
            onChange={v => onUpdate({ shape: { ...shape, n_positions: Number(v) } })} />
          <label className="form-field"><span>训练文本字段</span>
            <input required value={String(config.text_field ?? 'text')} onChange={e => onUpdate({text_field:e.target.value})} />
          </label>
        </div>
        <div className="form-grid-4">
          <label className="form-field">
            <span>词表大小</span>
            <input
              type="number"
              min={config.architecture === 'bert_mlm' ? 263 : 260}
              max={65536}
              value={vocab}
              onChange={(e) => onUpdate({ vocab_size: Number(e.target.value) || (config.architecture === 'bert_mlm' ? 263 : 260) })}
            />
          </label>
          <RangeField label="序列长度" min={8} max={context} step={1} dragStep={8}
            value={Number(config.sequence_length ?? 128)} onChange={v => onUpdate({ sequence_length: Number(v) })} />
          <RangeField label="层数 (n_layer)" min={1} max={24} step={1} value={layers}
            onChange={v => onUpdate({ shape: { ...shape, n_layer: Number(v) } })} />
          <RangeField label="隐藏维度 (n_embd)" min={32} max={1024} step={1} value={hidden}
            dragStep={multiple} dragMin={Math.ceil(32 / multiple) * multiple} dragMax={Math.floor(1024 / multiple) * multiple}
            error={hidden % multiple ? '请调整为 ' + multiple + ' 的倍数，以匹配注意力头数。' : undefined}
            onChange={v => onUpdate({ shape: { ...shape, n_embd: Number(v) } })} />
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

  if (stage === 'evaluate') return <EvaluationFields config={config} isAdmin={isAdmin} onUpdate={onUpdate} />;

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
