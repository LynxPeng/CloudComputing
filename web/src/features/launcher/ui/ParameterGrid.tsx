import { Button } from 'antd';
import { credits, type ResourcePlan } from '@/shared/domain/resources';
import { SelectField } from '@/shared/ui/SelectField';

const fields = {
  learning_rate: ['学习率', 0, 1, '1e-5, 3e-5, 1e-4'],
  batch_size: ['批大小', 1, 32, '1, 2, 4'],
  gradient_accumulation: ['梯度累积步数', 1, 128, '1, 2'],
  weight_decay: ['权重衰减', 0, 1, '0, 0.01'],
  seed: ['随机种子', 0, 2147483647, '42, 43'],
} as const;
type Field = keyof typeof fields;
const keys = Object.keys(fields) as Field[];
export type Axis = { key: Field; values: string };

export function combinations(axes: Axis[]) {
  let rows: Partial<Record<Field, number>>[] = [{}];
  for (const {key, values} of axes) {
    const [label, min, max] = fields[key];
    const candidates = values.trim().split(/[\s,，、]+/);
    const numbers = candidates.map(Number);
    if (candidates.some(v => !/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v))
      || numbers.some(n => !Number.isFinite(n) || n < min || n > max ||
        (key === 'learning_rate' && !n) || (max > 1 && !Number.isInteger(n)))) {
      return { rows: [], error: `${label}请填写${key === 'learning_rate' ? '大于 0 且不超过 1 的数值' :
        `${min} 至 ${max} 的${max > 1 ? '整数' : '数值'}`}，用逗号分隔。` };
    }
    if (new Set(numbers).size !== numbers.length) return { rows: [], error: `${label}含有重复的候选值。` };
    if (rows.length * numbers.length > 32) return { rows: [], error: '每批最多 32 个组合，请减少候选值或分批加入。' };
    rows = rows.flatMap(row => numbers.map(n => ({...row, [key]: n})));
  }
  return { rows, error: '' };
}

export function ParameterGrid({ axes, onChange, variants }: {
  axes: Axis[];
  onChange: (axes: Axis[]) => void;
  variants: { overrides: Partial<Record<Field, number>>; plan: ResourcePlan }[];
}) {
  const next = keys.find(k => !axes.some(a => a.key === k));
  return (
    <section className="panel search-grid">
      <div className="panel-head-row">
        <div>
          <h2 className="panel-title">5. 参数网格</h2>
          <p className="muted text-xs">每个组合生成一个任务，覆盖上方同名参数。加入后可逐个调整容器。</p>
        </div>
        {next && <Button htmlType="button" onClick={() => onChange([...axes, {key:next, values:''}])}>添加搜索参数</Button>}
      </div>
      {axes.map(({key,values},i) => (
        <div key={i} className="grid-axis">
          <label className="form-field">
            <span>搜索参数 {i + 1}</span>
            <SelectField value={key} onChange={nextKey => onChange(axes.map((a,j) => i === j ? {key:nextKey as Field, values:''} : a))}>
              {keys.map(k => <option key={k} disabled={k !== key && axes.some(a => a.key === k)} value={k}>{fields[k][0]}</option>)}
            </SelectField>
          </label>
          <label className="form-field">
            <span>{fields[key][0]}候选值</span>
            <input placeholder={fields[key][3]} value={values}
              onChange={e => onChange(axes.map((a,j) => i === j ? {...a, values:e.target.value} : a))} />
          </label>
          <Button htmlType="button" onClick={() => onChange(axes.filter((_,j) => i !== j))}>移除</Button>
        </div>
      ))}
      {!!axes.length && !!variants.length && <div className="queue-table-scroll">
        <table className="queue-table" aria-label="参数组合预览">
          <thead><tr><th>组合</th>{axes.map(a => <th key={a.key}>{fields[a.key][0]}</th>)}
            <th>每个容器</th><th>模拟积分 / 小时</th></tr></thead>
          <tbody>{variants.map(({overrides,plan}, i) => (
            <tr key={i}>
              <td>{i+1}</td>{axes.map(a => <td key={a.key}>{overrides[a.key]}</td>)}
              <td>{plan.resources ? `${plan.fields.cpu} 核 · ${plan.fields.memory} GiB · 磁盘 ${plan.fields.disk} GiB` : plan.error}</td>
              <td>{plan.cost ? credits(plan.cost.total) : '—'}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>}
    </section>
  );
}
