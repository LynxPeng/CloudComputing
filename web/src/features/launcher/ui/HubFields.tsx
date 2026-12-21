import { isRecord } from '@/shared/domain/types';

type Props = { config: Record<string, unknown>; update: (patch: Record<string, unknown>) => void };

export function HubFields({ stage, config, update }: Props & { stage: string }) {
  const dataset = stage === 'import-dataset';
  const fields = isRecord(config.fields) ? config.fields : {};
  const splits = isRecord(config.splits) ? config.splits : {};
  const entries = Object.entries(fields);
  return (
    <div className="stage-form-body">
      <div className="form-grid-3">
        <label className="form-field">
          <span>Hugging Face 仓库</span>
          <input
            required
            placeholder={dataset ? 'Salesforce/wikitext' : '组织名/模型名'}
            value={String(config.repo_id ?? '')}
            onChange={(e) => update({ repo_id: e.target.value.trim() })}
          />
        </label>
        <label className="form-field">
          <span>分支、标签或提交</span>
          <input
            placeholder="main"
            value={String(config.revision ?? '')}
            onChange={(e) => update({ revision: e.target.value || undefined })}
          />
        </label>
        {dataset && (
          <label className="form-field">
            <span>子集</span>
            <input
              placeholder="默认子集"
              value={String(config.subset ?? '')}
              onChange={(e) => update({ subset: e.target.value || undefined })}
            />
          </label>
        )}
      </div>
      {dataset && (
        <>
          <div className="form-grid-4">
            {['train', 'validation', 'test'].map((key, i) => (
              <label className="form-field" key={key}>
                <span>{['训练集', '验证集', '测试集'][i]}</span>
                <input
                  required={!i}
                  value={String(splits[key] ?? '')}
                  placeholder={i ? '不导入' : key}
                  onChange={(e) => {
                    const next = { ...splits };
                    if (e.target.value) next[key] = e.target.value;
                    else delete next[key];
                    update({ splits: next });
                  }}
                />
              </label>
            ))}
            <label className="form-field">
              <span>每个分集最多读取行数</span>
              <input
                type="number"
                min={1}
                max={1000000}
                placeholder="10000"
                value={String(config.max_rows_per_split ?? '')}
                onChange={(e) => update({ max_rows_per_split: e.target.value ? Number(e.target.value) : undefined })}
              />
            </label>
          </div>
          {entries.map(([key, value], i) => (
            <div className="form-grid-3" key={i}>
              <label className="form-field">
                <span>平台字段</span>
                <input
                  required
                  value={key}
                  onChange={(e) => {
                    const name = e.target.value;
                    if (name !== key && Object.hasOwn(fields, name)) return;
                    const nextEntries = entries.map((entry, idx) => (idx === i ? [name, value] : entry));
                    update({ fields: Object.fromEntries(nextEntries) });
                  }}
                />
              </label>
              <label className="form-field">
                <span>仓库源列</span>
                <input
                  required
                  value={String(value)}
                  onChange={(e) => update({ fields: { ...fields, [key]: e.target.value } })}
                />
              </label>
              <button
                type="button"
                className="btn-ghost"
                disabled={entries.length === 1}
                onClick={() => update({ fields: Object.fromEntries(entries.filter((_, j) => i !== j)) })}
              >
                移除映射
              </button>
            </div>
          ))}
          <button
            type="button"
            className="btn-secondary"
            disabled={entries.length >= 32 || Object.hasOwn(fields, '')}
            onClick={() => update({ fields: { ...fields, '': '' } })}
          >
            添加字段映射
          </button>
        </>
      )}
    </div>
  );
}

export function Rewards({ config, update, isAdmin }: Props & { isAdmin: boolean }) {
  const items = Array.isArray(config.rewards) ? config.rewards.filter(isRecord) : [];
  const add = () => update({ rewards: [...items, { type: 'unique_characters', weight: 1 }] });
  return (
    <div className="stage-form-body">
      {items.map((item, i) => {
        const replace = (next: Record<string, unknown>) =>
          update({ rewards: items.map((r, j) => (i === j ? next : r)) });
        return (
          <div key={i} className="form-grid-4">
            <label className="form-field">
              <span>奖励类型</span>
              <select
                value={String(item.type)}
                onChange={(e) => replace({ type: e.target.value, weight: item.weight ?? 1 })}
              >
                <option value="unique_characters">字符多样性</option>
                <option value="exact_match">精确匹配</option>
                {isAdmin && <option value="python">Python 插件</option>}
              </select>
            </label>
            <label className="form-field">
              <span>权重</span>
              <input
                required
                type="number"
                step="any"
                value={String(item.weight ?? 1)}
                onChange={(e) => replace({ ...item, weight: Number(e.target.value) })}
              />
            </label>
            {item.type === 'exact_match' && (
              <label className="form-field">
                <span>目标字段</span>
                <input
                  required
                  value={String(item.target_field ?? 'target')}
                  onChange={(e) => replace({ ...item, target_field: e.target.value })}
                />
              </label>
            )}
            {item.type === 'python' && (
              <label className="form-field">
                <span>插件 ID</span>
                <input
                  required
                  value={String(item.plugin_id ?? '')}
                  onChange={(e) => replace({ ...item, plugin_id: e.target.value })}
                />
              </label>
            )}
            {items.length > 1 && (
              <button
                className="btn-ghost"
                type="button"
                onClick={() => update({ rewards: items.filter((_, j) => i !== j) })}
              >
                移除奖励
              </button>
            )}
          </div>
        );
      })}
      <button className="btn-secondary" type="button" disabled={items.length >= 8} onClick={add}>
        添加奖励
      </button>
    </div>
  );
}
