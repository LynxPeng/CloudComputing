import { FIELD_LABELS, methodLabels, objectiveLabels } from '@/shared/domain/fieldLabels';
import { metricLabels } from '@/shared/domain/evaluation';
import { asNumber, asString, formatNumber, isRecord, type Run } from '@/shared/domain/types';

const REWARD_TYPE_LABELS: Record<string, string> = {
  unique_characters: '字符多样性奖励（内置模板）',
  exact_match: '精确匹配奖励（内置模板）',
  python: '自定义 Python 奖励插件',
};

function formatConfigValue(key: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  if (typeof value === 'number') {
    if (key === 'validation_fraction' || key === 'test_fraction') {
      return `${(value * 100).toFixed(1)}%`;
    }
    if (key === 'learning_rate') {
      return value < 0.001 ? value.toExponential(2) : String(value);
    }
    if (key === 'beta' && value === 0) {
      return '0（关闭参考模型 KL 约束）';
    }
    return String(value);
  }
  if (typeof value === 'string') {
    if (key === 'training_method') return methodLabels[value] ?? value;
    if (key === 'objective') return objectiveLabels[value] ?? value;
    if (key === 'prompt_style') return value === 'standard' ? '含任务说明' : '精简题面';
    if (key === 'answer_extraction') return value === 'strict' ? '严格匹配数值' : '无 #### 时取最后一个数值';
    if (key === 'split') {
      const map: Record<string, string> = {
        train: '训练集 (train)',
        validation: '验证集 (validation)',
        test: '测试集 (test)',
      };
      return map[value] ?? value;
    }
    if (key === 'metric') {
      return metricLabels[value] ?? value;
    }
    return value;
  }
  return JSON.stringify(value);
}

export function ConfigView({ run }: { run: Run }) {
  const config = run.config;
  const entries = Object.entries(config);

  if (entries.length === 0) {
    return (
      <div className="empty-card">
        <strong>使用平台默认配置</strong>
        <p className="muted">使用默认参数</p>
      </div>
    );
  }

  const fieldsMap = isRecord(config.fields) ? config.fields : null;
  const shape = isRecord(config.shape) ? config.shape : null;
  const rewards = Array.isArray(config.rewards) ? config.rewards.filter(isRecord) : null;
  const scalarEntries = entries.filter(([key]) => !['fields', 'shape', 'rewards'].includes(key));

  return (
    <div className="result-stack">
      {scalarEntries.length > 0 && (
        <div className="subpanel">
          <h4 className="subpanel-title">基础参数与超参数</h4>
          <dl className="config-grid">
            {scalarEntries.map(([key, value]) => {
              const isMono = key.endsWith('_id') || key.includes('template') || typeof value === 'number';
              return (
                <div className="config-item" key={key}>
                  <dt>{FIELD_LABELS[key] ?? key}</dt>
                  <dd className={isMono ? 'mono' : ''}>{formatConfigValue(key, value)}</dd>
                </div>
              );
            })}
          </dl>
        </div>
      )}

      {fieldsMap && (
        <div className="subpanel">
          <h4 className="subpanel-title">字段映射规则（输出字段 ← 原始字段）</h4>
          <div className="chip-list">
            {Object.entries(fieldsMap).map(([outKey, inKey]) => (
              <div className="mapping-chip" key={outKey}>
                <span className="mono">{outKey}</span>
                <span className="muted">←</span>
                <span className="mono">{String(inKey)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {shape && (
        <div className="subpanel">
          <h4 className="subpanel-title">{String(config.architecture ?? 'gpt2').toUpperCase()} 模型结构配置</h4>
          <div className="stat-grid">
            <div className="stat-card">
              <span className="stat-label">Transformer 层数 (n_layer)</span>
              <strong className="stat-value">{formatNumber(asNumber(shape.n_layer), 0)}</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">隐藏层维度 (n_embd)</span>
              <strong className="stat-value">{formatNumber(asNumber(shape.n_embd), 0)}</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">注意力头数 (n_head)</span>
              <strong className="stat-value">{formatNumber(asNumber(shape.n_head), 0)}</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">最大位置长度 (n_positions)</span>
              <strong className="stat-value">{formatNumber(asNumber(shape.n_positions), 0)}</strong>
            </div>
          </div>
        </div>
      )}

      {rewards && rewards.length > 0 && (
        <div className="subpanel">
          <h4 className="subpanel-title">GRPO 奖励函数配置（共 {rewards.length} 项）</h4>
          <div className="reward-card-list">
            {rewards.map((item, idx) => {
              const type = asString(item.type) ?? 'unknown';
              const weight = asNumber(item.weight) ?? 1;
              const targetField = asString(item.target_field);
              const pluginId = asString(item.plugin_id);
              const fnName = asString(item.function);
              const params = isRecord(item.parameters) ? item.parameters : null;
              return (
                <div className="reward-card" key={idx}>
                  <div className="reward-card-head">
                    <strong>{REWARD_TYPE_LABELS[type] ?? type}</strong>
                    <span className="pill pill-active">权重 {weight}</span>
                  </div>
                  <div className="reward-card-meta">
                    {targetField && (
                      <span>
                        目标字段：<code className="mono">{targetField}</code>
                      </span>
                    )}
                    {pluginId && (
                      <span>
                        插件 ID：<code className="mono">{pluginId}</code>
                      </span>
                    )}
                    {fnName && (
                      <span>
                        入口函数：<code className="mono">{fnName}()</code>
                      </span>
                    )}
                    {params && Object.keys(params).length > 0 && (
                      <details className="provenance-details">
                        <summary>奖励参数</summary>
                        <code>{JSON.stringify(params)}</code>
                      </details>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <details className="raw-json-drawer">
        <summary>
          <span>查看原始运行配置 JSON</span>
        </summary>
        <div className="raw-json-body">
          <pre className="code-block">{JSON.stringify(config, null, 2)}</pre>
        </div>
      </details>
    </div>
  );
}
