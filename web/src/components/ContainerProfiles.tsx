import React from 'react';
import { stageMeta, type ContainerProfile, type Stage } from '../types';
import type { ResourceFields, ResourcePlan } from '../resources';

function cpu(value: string) {
  return (value.endsWith('m') ? Number(value.slice(0, -1)) / 1000 : value) + ' 核';
}

function memory(value: string) {
  if (value.endsWith('Mi') && Number(value.slice(0, -2)) % 256 === 0) return Number(value.slice(0, -2)) / 1024 + ' GiB';
  return value.replace(/(Mi|Gi)$/, ' $1B');
}

function device(profile: ContainerProfile) {
  return profile.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU';
}

function Resources({ profile }: { profile: ContainerProfile }) {
  if (profile.disk_mib != null) return (
    <>
      <span>CPU {cpu(profile.cpu_request)}</span>
      <span>内存 {memory(profile.memory_request)}</span>
      <span>临时磁盘 {memory(profile.disk_mib + 'Mi')}</span>
    </>
  );
  return (
    <>
      <span>CPU 请求 {cpu(profile.cpu_request)}，{profile.cpu_limit ? '上限 ' + cpu(profile.cpu_limit) : '未设上限'}</span>
      <span>
        {profile.memory_request === profile.memory_limit
          ? '内存请求及上限 ' + memory(profile.memory_limit)
          : '内存请求 ' + memory(profile.memory_request) + '，上限 ' + memory(profile.memory_limit)}
      </span>
    </>
  );
}

export function ProfileSummary({ profile }: { profile: ContainerProfile }) {
  return (
    <div className="profile-summary">
      <strong>容器配置 · {profile.name}（{device(profile)}）</strong>
      <Resources profile={profile} />
    </div>
  );
}

const controls = [
  ['cpu', 'CPU', '核'],
  ['memory', '内存', 'GiB'],
  ['disk', '临时磁盘', 'GiB'],
] as const;

export function ContainerProfiles({ stage, plan, onChange }: {
  stage: Stage;
  plan: ResourcePlan;
  onChange: (fields?: ResourceFields) => void;
}) {
  const { fields, recommended, estimateTooLarge, capacity, error, resources } = plan;
  const caps = capacity?.capacities;
  const unit = (amount: number) => Math.floor(amount / 1024 * 100) / 100;
  return (
    <fieldset className="container-profiles" aria-label={stageMeta(stage).label + '容器配置'}>
      <legend>容器配置 {capacity && <span className="muted">{capacity.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU'}</span>}</legend>
      <div className="form-grid-3">
        {controls.map(([key, label, unitName]) => (
          <label className="form-field" key={key}>
            <span>{label}（{unitName}）</span>
            <input type="number" required min={key === 'cpu' ? 1 : 0}
              step={key === 'cpu' ? 1 : 'any'} value={fields[key]}
              onChange={(event) => onChange({ ...fields, [key]: event.target.value })} />
          </label>
        ))}
      </div>
      <div className="resource-advice">
        <div>
          <strong>{estimateTooLarge ? '预计需要' : '建议使用'} {recommended.cpu} 核 CPU、{recommended.memory} GiB 内存和 {recommended.disk} GiB 临时磁盘。</strong>
          <div className="muted">{recommended.reason}。建议值为估算，{plan.edited ? '已保留手动配置。' : '随任务参数更新。'}</div>
        </div>
        {plan.edited && !estimateTooLarge && capacity && caps?.length !== 0 && (
          <button className="btn-secondary btn-xs" type="button" onClick={() => onChange()}>使用推荐值</button>
        )}
      </div>
      {estimateTooLarge && <div className="alert alert-warn" role="alert">
        预计用量超过单节点容量，建议减小任务规模。手动调低资源可能导致任务中断。
      </div>}
      {error && (!estimateTooLarge || plan.edited) && <div className="alert alert-warn" role="alert">{error}</div>}
      {caps && caps.length > 0 && (
        <div className="muted text-xs">单节点容量（CPU / 内存 / 临时磁盘） {caps.map(c =>
          `${c.cpu_cores} 核 / ${unit(c.memory_mib)} GiB / ${unit(c.disk_mib)} GiB`
        ).join(' 或 ')}。资源忙时将排队。</div>
      )}
      {caps === null && <div className="muted text-xs">暂时无法读取单节点容量，提交后由调度器检查。</div>}
      {resources && (Number(fields.memory) * 1024 !== resources.memory_mib || Number(fields.disk) * 1024 !== resources.disk_mib) &&
        <div className="muted text-xs">向上取整后申请内存 {resources.memory_mib} MiB、临时磁盘 {resources.disk_mib} MiB。</div>}
      <div className="muted text-xs">虚机按 vCPU 计核。临时磁盘用于缓存、日志和临时文件，模型与检查点另存于共享卷。</div>
    </fieldset>
  );
}
