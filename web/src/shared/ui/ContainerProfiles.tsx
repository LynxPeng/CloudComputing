import { stageMeta } from '@/shared/domain/stages';
import type { Stage, TaskResources } from '@/shared/domain/types';
import type { ResourceFields, ResourcePlan } from '@/shared/domain/resources';

function formatMib(mib: number) {
  if (mib % 256 === 0) return `${mib / 1024} GiB`;
  return `${mib} MiB`;
}

export function ProfileSummary({ resources }: { resources: TaskResources }) {
  return (
    <div className="profile-summary">
      <strong>容器配置（{resources.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU'}）</strong>
      <span>CPU {resources.cpu_cores} 核</span>
      <span>内存 {formatMib(resources.memory_mib)}</span>
      <span>临时磁盘 {formatMib(resources.disk_mib)}</span>
    </div>
  );
}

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
  const { fields, recommended, estimateTooLarge, capacity, error, resources } = plan;
  const caps = capacity?.capacities;
  const unit = (amount: number) => Math.floor((amount / 1024) * 100) / 100;
  return (
    <fieldset className="container-profiles" aria-label={stageMeta(stage).label + '容器配置'}>
      <legend>
        容器配置 {capacity && <span className="muted">{capacity.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU'}</span>}
      </legend>
      <div className="form-grid-3">
        {controls.map(([key, label, unitName]) => (
          <label className="form-field" key={key}>
            <span>
              {label}（{unitName}）
            </span>
            <input
              type="number"
              required
              min={key === 'cpu' ? 1 : 0}
              step={key === 'cpu' ? 1 : 'any'}
              value={fields[key]}
              onChange={(event) => onChange({ ...fields, [key]: event.target.value })}
            />
          </label>
        ))}
      </div>
      <div className="resource-advice">
        <div>
          <strong>
            {estimateTooLarge ? '预计需要' : '建议使用'} {recommended.cpu} 核 CPU、{recommended.memory} GiB 内存和{' '}
            {recommended.disk} GiB 临时磁盘。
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
      {estimateTooLarge && (
        <div className="alert alert-warn" role="alert">
          预计用量超过单节点容量，建议减小任务规模。手动调低资源可能导致任务中断。
        </div>
      )}
      {error && (!estimateTooLarge || plan.edited) && (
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
