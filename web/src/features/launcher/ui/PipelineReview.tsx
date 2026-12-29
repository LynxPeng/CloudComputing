import { stageMeta, type InputSlotKey } from '@/shared/domain/stages';
import { methodLabels } from '@/shared/domain/fieldLabels';
import { credits } from '@/shared/domain/resources';
import { metricLabels } from '@/shared/domain/evaluation';
import { asNumber, type ContainerResources, type PipelineStage } from '@/shared/domain/types';

type ReviewStage = {
  stage: PipelineStage;
  inputs: Partial<Record<InputSlotKey, string>>;
  config: Record<string, unknown>;
  resources: ContainerResources | null;
  budgetError?: string;
  gpu?: string | null;
  hourly?: number;
};

function settings({stage, config}: ReviewStage) {
  switch (stage) {
    case 'prepare-data':
      return config.shuffle === false ? '按原始顺序划分' : '打乱后划分';
    case 'prepare-model': {
      const architecture = String(config.architecture ?? 'gpt2');
      const labels: Record<string, string> = { gpt2: 'GPT-2', bert: 'BERT 因果解码', bert_mlm: 'BERT 双向编码', llama: 'Llama', qwen2: 'Qwen2' };
      return `${labels[architecture] ?? architecture} · 词表目标 ${config.vocab_size ?? 8192}`;
    }
    case 'evaluate': {
      const split = config.split === 'train' ? '训练集' : config.split === 'validation' ? '验证集' : '测试集';
      return `${split} · ${metricLabels[String(config.metric ?? 'perplexity')] ?? config.metric}`;
    }
    case 'grpo':
      return `${config.steps ?? 10} 步 · 每组 ${config.num_generations ?? 2} 条`;
    default:
      return `${methodLabels[String(config.training_method ?? 'full')]} · ${config.steps ?? 20} 步 · ${config.dataset_storage === 'hdfs' ? 'HDFS' : '共享卷'}`;
  }
}

export function PipelineReview({ name, rows, versionNames }: {
  name: string;
  rows: ReviewStage[];
  versionNames: Map<string, string>;
}) {
  function source(value?: string) {
    if (!value) return '待选择';
    if (!value.startsWith('step:')) return versionNames.get(value) ?? '待确认版本';
    const index = Number(value.slice(5));
    return `#${index + 1} ${stageMeta(rows[index].stage).label}`;
  }

  return (
    <section className="panel pipeline-review" id="pipeline-review" tabIndex={-1}>
      <h2 className="panel-title">4. 提交前核对{name && ` · ${name}`}</h2>
      <div className="table-wrap">
        <table className="data-table" aria-label="流水线核对">
          <thead>
            <tr><th>阶段</th><th>输入数据</th><th>输入模型</th><th>运行设置</th><th>计算资源</th><th className="review-cost">预计消耗</th></tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const { stage, inputs, resources, config, gpu } = row;
              const nodes = asNumber(config.workers) ?? 1;
              return (
                <tr key={stage}>
                  <td>
                    <button type="button" className="btn-link" onClick={() => document.getElementById('stage-' + stage)?.focus()}>
                      {index + 1} · {stageMeta(stage).label}
                    </button>
                  </td>
                  <td>{source(inputs.source ?? inputs.dataset)}</td>
                  <td>
                    {inputs.model === undefined ? '—' : source(inputs.model)}
                    {inputs.baseline && <div className="muted text-xs">基线 {source(inputs.baseline)}</div>}
                  </td>
                  <td>{row.budgetError
                    ? <span className="tone-warn" title={row.budgetError}>请检查生成参数</span>
                    : settings(row)}</td>
                  <td>
                    {resources ? <>
                      {nodes > 1 && <strong>{nodes} 节点 · 各 </strong>}
                      {resources.cpu_cores} 核 · {resources.memory_mib / 1024} GiB{gpu && ' · GPU'}
                    </> : '请检查配置'}
                  </td>
                  <td className="review-cost">{row.hourly == null ? '—' : credits(row.hourly) + ' 积分/小时'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted text-xs">点击阶段名称可返回修改。各阶段依次执行，按各自的准入单价和实际运行时间结算模拟积分。</p>
    </section>
  );
}
