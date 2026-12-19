import React from 'react';
import { formatDateTime } from '../types';

export type PoolSnapshot = {
  stale: boolean;
  error?: string | null;
  updated: string;
  pending: number | null;
  rate: number;
  limit: number;
  idleSeconds: number;
  sku: string;
  nodes: {
    name: string;
    id?: string;
    sku: string;
    started: string;
    phase: string;
    idle: number | null;
    jobs: number;
    rate: number;
  }[];
  events: {name: string; action: string; time: string}[];
};

export function ElasticPool({pool}: {pool?: PoolSnapshot}) {
  if (!pool) return <section className="panel"><div className="empty-card">当前集群未启用弹性计算池。</div></section>;
  if (pool.stale || pool.error) return <div className="alert alert-warn" role="status">
    弹性计算池状态暂不可用{pool.error ? ' · ' + pool.error : ''}。请在阿里云核对仍在计费的实例。
  </div>;
  const jobs = pool.nodes.reduce((n, node) => n + node.jobs, 0);
  return <>
    <section className="overview-totals" aria-label="弹性计算池">
      <div className="overview-total"><span>计算节点</span><strong>{pool.nodes.length}</strong><small>含初始化及释放中的实例</small></div>
      <div className="overview-total"><span>已分配容器</span><strong>{jobs}</strong><small>每个独立任务使用一个容器</small></div>
      <div className="overview-total"><span>等待分配</span><strong>{pool.pending ?? '—'}</strong><small>优先复用现有节点</small></div>
      <div className="overview-total"><span>预估单价 · 元/小时</span><strong>{pool.rate.toFixed(3)} / {pool.limit}</strong><small>计算实例及系统盘，不含主节点</small></div>
    </section>
    <section className="panel">
      <div className="panel-head-row"><h2>按量计算节点</h2><span className="update-time">连续空闲 {pool.idleSeconds/60} 分钟后释放 · {formatDateTime(pool.updated)}</span></div>
      {pool.nodes.length ? <div className="table-wrap"><table className="data-table">
        <thead><tr><th>节点名称</th><th>规格</th><th>状态</th><th>已分配</th><th>元/小时</th><th>申请时间</th><th>距释放</th></tr></thead>
        <tbody>{pool.nodes.map(n=><tr key={n.name}>
          <td title={n.id}>{n.name}</td><td>{n.sku}</td><td>{n.phase}</td><td>{n.jobs}</td>
          <td>{n.rate.toFixed(3)}</td><td>{formatDateTime(n.started)}</td>
          <td>{n.phase === '空闲' && n.idle !== null ? Math.max(0,Math.ceil((pool.idleSeconds-n.idle)/60)) + ' 分钟' : '—'}</td>
        </tr>)}</tbody>
      </table></div> : <div className="empty-card">暂无计算节点。任务就绪时自动申请，首选 {pool.sku}。</div>}
    </section>
    <section className="panel"><h2>最近伸缩记录</h2><div className="event-list full">
      {pool.events.map((e,i)=><article key={i}><div><strong>{e.action}</strong><time>{formatDateTime(e.time)}</time></div><span>{e.name}</span></article>)}
      {!pool.events.length && <div className="empty-card">暂无伸缩记录</div>}
    </div></section>
  </>;
}
