import React from 'react';
import { asNumber, asString, formatNumber, isRecord, type Run } from '../types';

export const FIELD_LABELS: Record<string, string> = {
  repo_id: 'Hub 仓库',
  revision: '版本',
  subset: '子集',
  splits: '数据划分',
  max_rows_per_split: '每个分集最多读取行数',
  data_seed: '数据随机种子',
  optim: '优化器',
  weight_decay: '权重衰减',
  adam_beta1: 'Adam β₁',
  adam_beta2: 'Adam β₂',
  adam_epsilon: 'Adam ε',
  lr_scheduler_type: '学习率调度',
  warmup_steps: '预热步数',
  warmup_ratio: '预热比例',
  max_grad_norm: '梯度裁剪阈值',
  gradient_checkpointing: '梯度检查点',
  fp16: 'FP16 混合精度',
  eval_strategy: '验证策略',
  eval_steps: '验证间隔',
  eval_batch_size: '验证批大小',
  save_total_limit: '临时检查点保留数',
  logging_steps: '指标记录间隔',
  dataloader_num_workers: '数据加载进程数',
  dataloader_pin_memory: '锁页内存',
  top_k: '采样 Top-k',
  repetition_penalty: '重复惩罚',
  num_iterations: '每批策略更新次数',
  epsilon: '裁剪下界 ε',
  epsilon_high: '裁剪上界 ε',
  scale_rewards: '奖励缩放',
  asset_id: '上传数据资产 ID',
  validation_fraction: '验证集比例',
  test_fraction: '测试集比例',
  seed: '随机种子',
  dataset_run_id: '指定数据集 Run ID',
  dataset_attempt: '数据集尝试次序',
  model_run_id: '指定模型 Run ID',
  model_attempt: '模型尝试次序',
  model_asset_id: '导入模型资产 ID',
  text_field: '文本字段名',
  prompt_field: '提示词字段名',
  target_field: '目标字段名',
  vocab_size: '词表大小',
  sequence_length: '序列长度',
  steps: '训练总步数',
  batch_size: '单卡批大小 (Batch Size)',
  gradient_accumulation: '梯度累积步数',
  learning_rate: '学习率',
  save_steps: '检查点保存间隔',
  bf16: 'BF16 混合精度',
  prompt_template: '指令提示模板',
  chat_template: '对话模板 (Jinja)',
  num_generations: '每组生成数 (G)',
  max_prompt_length: '最大提示词长度',
  max_completion_length: '最大生成长度',
  beta: 'KL 惩罚系数 (β)',
  temperature: '采样温度',
  top_p: '核采样 (Top-p)',
  loss_type: '策略损失类型',
  split: '评估分集',
  metric: '评估指标',
  max_new_tokens: '最大生成 Token 数',
  baseline_model_run_id: '基线模型 Run ID',
  baseline_model_attempt: '基线模型尝试次序',
};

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
    if (key === 'split') {
      const map: Record<string, string> = {
        train: '训练集 (train)',
        validation: '验证集 (validation)',
        test: '测试集 (test)',
      };
      return map[value] ?? value;
    }
    if (key === 'metric') {
      const map: Record<string, string> = {
        perplexity: '困惑度 (perplexity)',
        exact_match: '精确匹配率 (exact_match)',
      };
      return map[value] ?? value;
    }
    return value;
  }
  return JSON.stringify(value);
}

export function ConfigView({ run }: { run: Run }) {
  const config = run.config ?? {};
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
  const gpt2 = isRecord(config.gpt2) ? config.gpt2 : null;
  const rewards = Array.isArray(config.rewards) ? config.rewards.filter(isRecord) : null;

  const scalarEntries = entries.filter(([key]) => !['fields', 'gpt2', 'rewards'].includes(key));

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

      {gpt2 && (
        <div className="subpanel">
          <h4 className="subpanel-title">GPT-2 模型结构配置</h4>
          <div className="stat-grid">
            <div className="stat-card">
              <span className="stat-label">Transformer 层数 (n_layer)</span>
              <strong className="stat-value">{formatNumber(asNumber(gpt2.n_layer) ?? 6, 0)}</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">隐藏层维度 (n_embd)</span>
              <strong className="stat-value">{formatNumber(asNumber(gpt2.n_embd) ?? 384, 0)}</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">注意力头数 (n_head)</span>
              <strong className="stat-value">{formatNumber(asNumber(gpt2.n_head) ?? 6, 0)}</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">最大位置长度 (n_positions)</span>
              <strong className="stat-value">{formatNumber(asNumber(gpt2.n_positions) ?? 256, 0)}</strong>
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
                      <span>
                        参数：<code className="mono">{JSON.stringify(params)}</code>
                      </span>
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
