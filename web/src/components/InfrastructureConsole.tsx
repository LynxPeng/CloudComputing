import React, { useMemo, useState } from 'react';
import { formatBytes, formatDateTime, formatNumber } from '../types';
import { usePolling } from './WorkspaceHome';
import { useNavIndicator } from '../motion';

type Identity = { name: string; namespace?: string; created_at?: string };
type Node = Identity & {
  cpu_model: string | null;
  devices: {
    name: string;
    uuid: string;
    memory_total: number;
    memory_used: number;
    utilization: number | null;
    temperature: number | null;
  }[];
  ready: boolean;
  unschedulable: boolean;
  cpu_capacity: number;
  cpu_used: number | null;
  memory_capacity: number;
  memory_used: number | null;
  gpu: Record<string, { allocatable: number; requested: number }>;
  gpu_model: string | null;
  pod_count: number;
  pod_capacity: number;
  version: string;
  os: string;
  kernel: string;
  runtime: string;
  architecture: string;
  environment: string;
  addresses: { type: string; address: string }[];
  metrics_at: string | null;
};
type Pod = Identity & {
  node: string;
  phase: string;
  reason: string | null;
  ready: number;
  containers: number;
  restarts: number;
  cpu_used: number | null;
  memory_used: number | null;
};
type Snapshot = {
  status: string;
  updated_at: string;
  sources: Record<string, string>;
  nodes: Node[];
  pods: Pod[];
  workloads: (Identity & { kind: string; ready: number; desired: number })[];
  network: (Identity & {
    kind: string;
    type: string;
    addresses: string[];
    cluster_ip: string;
    hosts: string[];
    ports: { port: number; protocol: string; node_port: number | null }[];
  })[];
  volumes: (Identity & { phase: string; capacity: string; storage_class: string; access_modes: string[] })[];
  virtual_machines: (Identity & { status: string; node: string; vcpus: number; memory: string })[];
  events: (Identity & { reason: string; message: string; object: string; time: string })[];
};
const sections = [
  { key: 'overview', label: '集群概览' },
  { key: 'nodes', label: '节点与硬件' },
  { key: 'workloads', label: '工作负载' },
  { key: 'network', label: '网关与服务' },
  { key: 'storage', label: '存储' },
  { key: 'vms', label: '虚拟机' },
  { key: 'events', label: '事件' },
] as const;
const sourceLabel: Record<string, string> = {
  not_installed: '未接入',
  forbidden: '无读取权限',
  unavailable: '采集不可用',
  truncated: '部分数据',
  stale: '数据已过期',
};
function Source({ status, name }: { status?: string; name: string }) {
  return status && status !== 'ok' ? (
    <span className="pill pill-warn">
      {name} · {sourceLabel[status] || status}
    </span>
  ) : null;
}
function Meter({
  label,
  used,
  total,
  bytes = false,
  unit = '核',
  resource = 'cpu',
}: {
  label: string;
  used: number | null;
  total: number;
  bytes?: boolean;
  unit?: string;
  resource?: 'cpu' | 'memory' | 'gpu';
}) {
  const percent = used === null || !total ? null : (used / total) * 100;
  const level = percent === null ? null : Math.max(0, Math.min(100, percent));
  return (
    <div className={'resource-meter ' + resource}>
      <div>
        <span>{label}</span>
        <strong>
          {percent !== null && percent > 85 && <span className="pressure">高负载 </span>}
          {percent === null ? '—' : percent.toFixed(1) + '%'}
        </strong>
      </div>
      {level !== null && (
        <div
          className="meter-track"
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={level}
        >
          <span style={{ transform: `scaleX(${level / 100})` }} />
        </div>
      )}
      <small>
        {used === null ? '用量未采集' : bytes ? formatBytes(used) : formatNumber(used) + ' ' + unit}
        {unit !== '%' && ' / ' + (bytes ? formatBytes(total) : formatNumber(total) + ' ' + unit)}
      </small>
    </div>
  );
}

export function InfrastructureConsole({ onUnauthorized }: { onUnauthorized: () => void }) {
  const { data, error, loading, refresh } = usePolling<Snapshot>('/admin/cluster', onUnauthorized, 20000);
  const [section, setSection] = useState<(typeof sections)[number]['key']>('overview');
  const nav = useNavIndicator(section);
  const [namespace, setNamespace] = useState('');
  const [search, setSearch] = useState('');
  const namespaces = useMemo(
    () => [...new Set(data?.pods.map((p) => p.namespace).filter(Boolean) ?? [])].sort(),
    [data],
  );
  const match = (r: Identity) =>
    (!namespace || r.namespace === namespace) && (!search || r.name.toLowerCase().includes(search.toLowerCase()));
  const visible = data && {
    workloads: data.workloads.filter(match),
    pods: data.pods.filter(match),
    network: data.network.filter(match),
    storage: data.volumes.filter(match),
    vms: data.virtual_machines.filter(match),
    events: data.events.filter(match),
  };
  const cpuTotal = data?.nodes.reduce((n, x) => n + x.cpu_capacity, 0) ?? 0;
  const memTotal = data?.nodes.reduce((n, x) => n + x.memory_capacity, 0) ?? 0;
  const cpuUsed =
    data?.sources.node_metrics !== 'stale' && data?.nodes.length && data.nodes.every((n) => n.cpu_used !== null)
      ? data.nodes.reduce((n, x) => n + (x.cpu_used ?? 0), 0)
      : null;
  const memUsed =
    data?.sources.node_metrics !== 'stale' && data?.nodes.length && data.nodes.every((n) => n.memory_used !== null)
      ? data.nodes.reduce((n, x) => n + (x.memory_used ?? 0), 0)
      : null;
  const gpu = data?.nodes.flatMap((n) => Object.values(n.gpu)) ?? [];
  const gpuTotal = gpu.reduce((n, g) => n + g.allocatable, 0);
  const gpuBusy = gpu.reduce((n, g) => n + g.requested, 0);
  const nodesAvailable = data?.sources.nodes === 'ok';
  return (
    <main className="overview-page infrastructure-page">
      <header className="page-heading">
        <div>
          <h1>集群管理</h1>
          <span className="update-time">
            {data ? `更新于 ${formatDateTime(data.updated_at)}` : error ? '' : '正在读取集群数据…'}
          </span>
        </div>
        <button className="btn-secondary" disabled={loading} onClick={refresh}>
          刷新
        </button>
      </header>
      {error && (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      )}
      {data?.status === 'partial' && <div className="alert alert-warn">部分集群数据暂不可用</div>}
      <nav ref={nav} className="section-tabs" aria-label="集群视图">
        {sections.map((s) => (
          <button
            key={s.key}
            aria-current={section === s.key ? 'page' : undefined}
            className={section === s.key ? 'active' : ''}
            onClick={() => {
              setSection(s.key);
              setSearch('');
              setNamespace('');
            }}
          >
            {s.label}
            <span aria-hidden="true" className="nav-indicator" />
          </button>
        ))}
      </nav>
      {data && visible && (
        <>
          {(section === 'overview' || section === 'nodes') && (
            <>
              <section className="overview-totals" aria-label="集群资源">
                <div className="overview-total ready">
                  <span>就绪节点</span>
                  <strong>
                    {nodesAvailable ? `${data.nodes.filter((n) => n.ready).length} / ${data.nodes.length}` : '—'}
                  </strong>
                </div>
                <div className="overview-total cpu">
                  <span>CPU 容量</span>
                  <strong>
                    {nodesAvailable ? formatNumber(cpuTotal, 0) : '—'} <small>核</small>
                  </strong>
                </div>
                <div className="overview-total memory">
                  <span>内存容量</span>
                  <strong>{nodesAvailable ? formatBytes(memTotal) : '—'}</strong>
                </div>
                <div className="overview-total gpu">
                  <span>GPU 调度额度</span>
                  <strong>{nodesAvailable ? `${gpuBusy} / ${gpuTotal}` : '—'}</strong>
                  <small>已分配 / 总额度</small>
                </div>
              </section>
              <div className="resource-overview panel">
                <Meter label="CPU 使用率" used={cpuUsed} total={cpuTotal} />
                <Meter resource="memory" label="内存使用率" used={memUsed} total={memTotal} bytes />
                <div className="cluster-facts">
                  <span>
                    运行中 Pod{' '}
                    <strong>
                      {data.sources.pods === 'ok' ? data.pods.filter((p) => p.phase === 'Running').length : '—'}
                    </strong>
                  </span>
                  <span>
                    待调度 Pod{' '}
                    <strong>
                      {data.sources.pods === 'ok' ? data.pods.filter((p) => p.phase === 'Pending').length : '—'}
                    </strong>
                  </span>
                  <Source status={data.sources.node_metrics} name="节点指标" />
                </div>
              </div>
              <section className="panel">
                <div className="panel-head-row">
                  <h2>节点与硬件</h2>
                  <Source status={data.sources.nodes} name="节点" />
                </div>
                <div className="node-grid">
                  {data.nodes.map((node) => (
                    <article className="node-card" key={node.name}>
                      <div className="panel-head-row">
                        <h3>{node.name}</h3>
                        <span className={`pill pill-${node.ready ? 'success' : 'danger'}`}>
                          {node.ready ? '就绪' : '未就绪'}
                        </span>
                      </div>
                      {node.cpu_model && <div className="hardware-name">{node.cpu_model}</div>}
                      <div className="node-tags">
                        <span>{node.environment}</span>
                        <span>{node.architecture}</span>
                        <span>{node.version}</span>
                        {node.unschedulable && <span>已停止调度</span>}
                      </div>
                      <div className="node-meters">
                        <Meter
                          label="CPU"
                          used={data.sources.node_metrics === 'stale' ? null : node.cpu_used}
                          total={node.cpu_capacity}
                        />
                        <Meter
                          resource="memory"
                          label="内存"
                          used={data.sources.node_metrics === 'stale' ? null : node.memory_used}
                          total={node.memory_capacity}
                          bytes
                        />
                      </div>
                      {Object.entries(node.gpu).map(([resource, g]) => (
                        <div className="gpu-allocation" key={resource}>
                          <span>
                            {node.gpu_model || 'NVIDIA GPU'}
                            <small>{resource.includes('shared') ? '共享调度' : 'GPU 调度'}</small>
                          </span>
                          <strong>
                            {g.requested} / {g.allocatable}
                          </strong>
                        </div>
                      ))}
                      {data.sources.hardware !== 'stale' &&
                        node.devices.map((device) => (
                          <div className="physical-gpu" key={device.uuid}>
                            <h4>{device.name}</h4>
                            <div className="node-meters">
                              <Meter
                                resource="gpu"
                                label="GPU 使用率"
                                used={device.utilization}
                                total={100}
                                unit="%"
                              />
                              <Meter
                                resource="gpu"
                                label="显存"
                                used={device.memory_used}
                                total={device.memory_total}
                                bytes
                              />
                            </div>
                            <small>
                              温度 {device.temperature === null ? '—' : `${formatNumber(device.temperature)} °C`}
                            </small>
                          </div>
                        ))}
                      <Source status={data.sources.hardware} name="硬件指标" />
                      <details>
                        <summary>节点详情</summary>
                        <dl className="node-details">
                          <dt>系统</dt>
                          <dd>{node.os}</dd>
                          <dt>内核</dt>
                          <dd>{node.kernel}</dd>
                          <dt>容器运行时</dt>
                          <dd>{node.runtime}</dd>
                          <dt>地址</dt>
                          <dd>{node.addresses.map((a) => a.address).join(' / ')}</dd>
                          <dt>Pod</dt>
                          <dd>
                            {node.pod_count} / {node.pod_capacity}
                          </dd>
                          <dt>指标时间</dt>
                          <dd>{node.metrics_at ? formatDateTime(node.metrics_at) : '—'}</dd>
                        </dl>
                      </details>
                    </article>
                  ))}
                </div>
                {!data.nodes.length && (
                  <div className="empty-card">{nodesAvailable ? '暂无节点' : '节点数据不可用'}</div>
                )}
              </section>
            </>
          )}
          {section === 'overview' && (
            <div className="overview-columns">
              <section className="panel">
                <div className="panel-head-row">
                  <h2>平台服务</h2>
                  <button className="btn-link" onClick={() => setSection('workloads')}>
                    全部负载
                  </button>
                </div>
                <div className="service-list">
                  {!data.workloads.some((w) => w.namespace === 'traincloud') && (
                    <span className="muted">暂无服务数据</span>
                  )}
                  {data.workloads
                    .filter((w) => w.namespace === 'traincloud')
                    .map((w) => (
                      <div key={w.kind + w.name}>
                        <strong>{w.name}</strong>
                        <span className={`pill pill-${w.ready >= w.desired ? 'success' : 'warn'}`}>
                          {w.ready} / {w.desired}
                        </span>
                      </div>
                    ))}
                </div>
              </section>
              <section className="panel">
                <div className="panel-head-row">
                  <h2>最近异常事件</h2>
                  <button className="btn-link" onClick={() => setSection('events')}>
                    全部事件
                  </button>
                </div>
                <div className="event-list">
                  {data.events.slice(0, 3).map((e, i) => (
                    <div key={i}>
                      <strong>{e.reason}</strong>
                      <span>{e.object}</span>
                      <small>{formatDateTime(e.time)}</small>
                    </div>
                  ))}
                  {!data.events.length && (
                    <span className="muted">
                      {data.sources.events === 'ok' ? '暂无异常事件' : '事件数据不可用'}
                    </span>
                  )}
                </div>
              </section>
            </div>
          )}
          {!['overview', 'nodes'].includes(section) && (
            <div className="inventory-tools">
              <input
                aria-label="搜索资源"
                type="search"
                placeholder="搜索资源名称"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select aria-label="命名空间" value={namespace} onChange={(e) => setNamespace(e.target.value)}>
                <option value="">全部命名空间</option>
                {namespaces.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </div>
          )}
          {section === 'workloads' && (
            <>
              <section className="panel">
                <div className="panel-head-row">
                  <h2>工作负载</h2>
                  <Source status={data.sources.deployments} name="Deployment" />
                  <Source status={data.sources.statefulsets} name="StatefulSet" />
                  <Source status={data.sources.daemonsets} name="DaemonSet" />
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>名称</th>
                        <th>命名空间</th>
                        <th>类型</th>
                        <th>就绪副本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {!visible.workloads.length && (
                        <tr>
                          <td colSpan={4}>{search || namespace ? '没有匹配的资源' : '暂无数据'}</td>
                        </tr>
                      )}
                      {visible.workloads.map((w) => (
                        <tr key={`${w.namespace}/${w.kind}/${w.name}`}>
                          <td>{w.name}</td>
                          <td>{w.namespace}</td>
                          <td>{w.kind}</td>
                          <td>
                            <span className={`pill pill-${w.ready >= w.desired ? 'success' : 'warn'}`}>
                              {w.ready} / {w.desired}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
              <section className="panel">
                <div className="panel-head-row">
                  <h2>Pod</h2>
                  <Source status={data.sources.pod_metrics} name="Pod 指标" />
                  <Source status={data.sources.pods} name="Pod" />
                </div>
                <div className="table-wrap inventory-table">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>名称</th>
                        <th>命名空间 / 节点</th>
                        <th>状态</th>
                        <th>CPU 核</th>
                        <th>内存</th>
                        <th>重启</th>
                      </tr>
                    </thead>
                    <tbody>
                      {!visible.pods.length && (
                        <tr>
                          <td colSpan={6}>{search || namespace ? '没有匹配的资源' : '暂无数据'}</td>
                        </tr>
                      )}
                      {visible.pods
                        .sort((a, b) => Number(b.phase === 'Running') - Number(a.phase === 'Running'))
                        .map((p) => (
                          <tr key={`${p.namespace}/${p.name}`}>
                            <td>{p.name}</td>
                            <td>
                              {p.namespace}
                              <small className="table-secondary">{p.node || '待调度'}</small>
                            </td>
                            <td>
                              <span
                                className={`pill pill-${p.phase === 'Running' ? 'active' : p.phase === 'Pending' ? 'waiting' : p.phase === 'Succeeded' ? 'success' : p.phase === 'Failed' ? 'danger' : 'neutral'}`}
                              >
                                {p.reason || p.phase}
                              </span>
                            </td>
                            <td>{p.cpu_used === null ? '—' : formatNumber(p.cpu_used, 3)}</td>
                            <td>{p.memory_used === null ? '—' : formatBytes(p.memory_used)}</td>
                            <td>{p.restarts}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
          {section === 'network' && (
            <section className="panel">
              <div className="panel-head-row">
                <h2>网关与服务</h2>
                <Source status={data.sources.gateways} name="Gateway API" />
                <Source status={data.sources.ingresses} name="Ingress" />
                <Source status={data.sources.services} name="Service" />
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>命名空间</th>
                      <th>资源 / 类型</th>
                      <th>地址</th>
                      <th>端口</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!visible.network.length && (
                      <tr>
                        <td colSpan={5}>{search || namespace ? '没有匹配的资源' : '暂无数据'}</td>
                      </tr>
                    )}
                    {visible.network.map((n) => (
                      <tr key={`${n.namespace}/${n.kind}/${n.name}`}>
                        <td>{n.name}</td>
                        <td>{n.namespace}</td>
                        <td>
                          {n.kind}
                          <small className="table-secondary">{n.type}</small>
                        </td>
                        <td>{[...n.hosts, ...n.addresses].join(', ') || n.cluster_ip || '—'}</td>
                        <td>
                          {n.ports
                            .map((p) => `${p.port}/${p.protocol}${p.node_port ? ` (${p.node_port})` : ''}`)
                            .join(', ') || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          {section === 'storage' && (
            <section className="panel">
              <div className="panel-head-row">
                <h2>持久卷</h2>
                <Source status={data.sources.volumes} name="存储" />
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>命名空间</th>
                      <th>状态</th>
                      <th>容量</th>
                      <th>存储类</th>
                      <th>访问模式</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!visible.storage.length && (
                      <tr>
                        <td colSpan={6}>{search || namespace ? '没有匹配的资源' : '暂无数据'}</td>
                      </tr>
                    )}
                    {visible.storage.map((v) => (
                      <tr key={`${v.namespace}/${v.name}`}>
                        <td>{v.name}</td>
                        <td>{v.namespace}</td>
                        <td>{v.phase}</td>
                        <td className="storage-capacity">{v.capacity || '—'}</td>
                        <td>{v.storage_class}</td>
                        <td>{v.access_modes.join(', ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          {section === 'vms' && (
            <section className="panel">
              <div className="panel-head-row">
                <h2>虚拟机</h2>
                <Source status={data.sources.virtual_machines} name="KubeVirt" />
              </div>
              {visible.vms.length ? (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>名称</th>
                        <th>命名空间</th>
                        <th>状态</th>
                        <th>节点</th>
                        <th>vCPU</th>
                        <th>内存</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.vms.map((v) => (
                        <tr key={`${v.namespace}/${v.name}`}>
                          <td>{v.name}</td>
                          <td>{v.namespace}</td>
                          <td>{v.status}</td>
                          <td>{v.node || '—'}</td>
                          <td>{v.vcpus}</td>
                          <td>{v.memory || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="empty-card">
                  <strong>
                    {data.sources.virtual_machines === 'not_installed'
                      ? '未接入虚拟机管理'
                      : data.sources.virtual_machines === 'ok'
                        ? search || namespace
                          ? '没有匹配的虚拟机'
                          : '暂无虚拟机'
                        : '虚拟机数据不可用'}
                  </strong>
                </div>
              )}
              <div className="runtime-list">
                {data.nodes
                  .filter((n) => n.environment === 'WSL2')
                  .map((n) => (
                    <div key={n.name}>
                      <span className="pill pill-neutral">WSL2</span>
                      <strong>{n.name}</strong>
                      <span>{n.os}</span>
                    </div>
                  ))}
              </div>
            </section>
          )}
          {section === 'events' && (
            <section className="panel">
              <div className="panel-head-row">
                <h2>异常事件</h2>
                <Source status={data.sources.events} name="事件" />
              </div>
              <div className="event-list full">
                {visible.events.map((e, i) => (
                  <article key={i}>
                    <div>
                      <strong>{e.reason}</strong>
                      <time>{formatDateTime(e.time)}</time>
                    </div>
                    <span>
                      {e.namespace} / {e.object}
                    </span>
                    <p>{e.message}</p>
                  </article>
                ))}
                {!visible.events.length && (
                  <div className="empty-card">
                    {data.sources.events === 'ok'
                      ? search || namespace
                        ? '没有匹配的事件'
                        : '暂无异常事件'
                      : '事件数据不可用'}
                  </div>
                )}
              </div>
            </section>
          )}
        </>
      )}
    </main>
  );
}
