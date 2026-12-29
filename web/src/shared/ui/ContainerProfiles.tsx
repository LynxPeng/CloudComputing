import { stageMeta } from '@/shared/domain/stages';
import type { Stage } from '@/shared/domain/types';
import { RangeField } from './ParameterFields';
import { credits, perMinute, type ResourceFields, type ResourcePlan } from '@/shared/domain/resources';

const controls = [
  ['cpu', 'CPU', '核'],
  ['memory', '内存', 'GiB'],
  ['disk', '临时磁盘', 'GiB'],
] as const;

export function ContainerProfiles({
  stage,
  plan,
  onChange,
}: {
  stage: Stage;
  plan: ResourcePlan;
  onChange: (fields?: ResourceFields) => void;
}) {
  const { fields, recommended, estimateTooLarge, capacity, error, resources, nodes, cost } = plan;
  const caps = capacity?.capacities;
  const unit = (amount: number) => Math.floor((amount / 1024) * 100) / 100;
  function sliderMax(key: keyof ResourceFields) {
    const ceilings = caps?.map(c => key === 'cpu' ? c.cpu_cores : unit(key === 'memory' ? c.memory_mib : c.disk_mib))
      .sort((a, b) => b - a);
    return ceilings?.[nodes - 1] ?? ceilings?.[0] ?? {cpu: 8, memory: 16, disk: 32}[key];
  }
  return (
    <fieldset className="container-profiles" aria-label={stageMeta(stage).label + '容器配置'}>
      <legend>
        容器配置 {capacity && <span className="muted">{capacity.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU'}</span>}
        {nodes === 2 && <span className="muted">每个节点</span>}
      </legend>
      <div className="form-grid-3">
        {controls.map(([key, label, unitName]) => (
          <RangeField key={key} label={label + '（' + unitName + '）'} value={fields[key]} required
            min={key === 'cpu' ? 1 : 0} max={key === 'cpu' ? 2147483647 : 2147483647 / 1024}
            step={key === 'cpu' ? 1 : undefined} dragMin={key === 'cpu' ? 1 : 0.25}
            dragStep={key === 'cpu' ? 1 : 0.25} dragMax={sliderMax(key)}
            onChange={value => onChange({ ...fields, [key]: value })} />
        ))}
      </div>
      {cost && <div className="rate-preview">
        <div className="rate-total" aria-live="polite" aria-atomic="true">
          <span>预计消耗</span>
          <strong>{credits(cost.total)} 积分/小时</strong>
          {nodes === 2 && <span>双机合计</span>}
          <span>约 {perMinute(cost.total)} 积分/分钟</span>
        </div>
        <div className="rate-parts">
          <span>每小时模拟积分</span>
          <span>CPU {credits(cost.cpu)}</span>
          <span>内存 {credits(cost.memory)}</span>
          <span>临时磁盘 {credits(cost.disk)}</span>
          {capacity?.gpu_resource && <span>GPU {credits(cost.gpu)}</span>}
        </div>
        <div className="muted text-xs">按当前账号单价估算。以任务获准执行时的单价和容器实际运行时长结算，排队不计费。</div>
      </div>}
      <div className="resource-advice">
        <div>
          <strong>
            {nodes === 2 && '每台'}{estimateTooLarge ? '预计需要' : '建议使用'} {recommended.cpu} 核 CPU、{recommended.memory} GiB 内存和{' '}
            {recommended.disk} GiB 临时磁盘。
            {plan.suggestedHourly != null && <> 推荐配置{nodes === 2 && '合计'} {credits(plan.suggestedHourly)} 积分/小时。</>}
          </strong>
          <div className="muted">
            {recommended.reason}。建议值为估算，{plan.edited ? '已保留手动配置。' : '随任务参数更新。'}
          </div>
        </div>
        {plan.edited && !estimateTooLarge && capacity && caps?.length !== 0 && (
          <button className="btn-secondary btn-xs" type="button" onClick={() => onChange()}>
            使用推荐值
          </button>
        )}
      </div>
      {estimateTooLarge && nodes === 1 && (
        <div className="alert alert-warn" role="alert">
          预计用量超过单节点容量，建议减小任务规模。手动调低资源可能导致任务中断。
        </div>
      )}
      {error && (nodes === 2 || !estimateTooLarge || plan.edited) && (
        <div className="alert alert-warn" role="alert">
          {error}
        </div>
      )}
      {caps && caps.length > 0 && (
        <div className="muted text-xs">
          单节点容量（CPU / 内存 / 临时磁盘）{' '}
          {caps.map((c) => `${c.cpu_cores} 核 / ${unit(c.memory_mib)} GiB / ${unit(c.disk_mib)} GiB`).join(' 或 ')}
          。资源忙时将排队。
        </div>
      )}
      {caps === null && <div className="muted text-xs">暂时无法读取单节点容量，提交后由调度器检查。</div>}
      {resources &&
        (Number(fields.memory) * 1024 !== resources.memory_mib || Number(fields.disk) * 1024 !== resources.disk_mib) && (
          <div className="muted text-xs">
            向上取整后申请内存 {resources.memory_mib} MiB、临时磁盘 {resources.disk_mib} MiB。
          </div>
        )}
      <div className="muted text-xs">虚机按 vCPU 计核。临时磁盘用于缓存、日志和临时文件，模型与检查点另存于共享卷。</div>
    </fieldset>
  );
}
