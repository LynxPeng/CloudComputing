import { useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { Button, Input, Modal } from 'antd';
import {
  ApartmentOutlined, CloudServerOutlined, DatabaseOutlined, FieldTimeOutlined,
  FolderOpenOutlined, LineChartOutlined, RadarChartOutlined,
} from '@ant-design/icons';
import { api, post } from '@/shared/api/client';
import { formatBytes, formatDateTime, formatNumber } from '@/shared/domain/types';
import type { ClusterPod } from '../api/clusterApi';
import './components.css';

const services = {
  redis: [DatabaseOutlined, '内存缓存'],
  hdfs: [FolderOpenOutlined, '分布式存储'],
  kafka: [ApartmentOutlined, '事件投递'],
  flink: [LineChartOutlined, '流式计算'],
  kueue: [FieldTimeOutlined, '任务准入'],
  postgres: [CloudServerOutlined, '平台数据库'],
} as const;
const statuses = { ok: '正常', paused: '已暂停', warning: '需关注', unknown: '不可用', stale: '已过期' };
const outcomes = { queued: '已排队', running: '执行中', succeeded: '成功', failed: '失败', unknown: '待核实' };
const actions = {
  inspect: '立即巡检', snapshot: '保存快照', failover: '切换主备', checkpoint: '创建检查点',
  pause: '暂停投递', hold: '暂停准入', resume: '恢复', analyze: '更新统计',
};
type Action = keyof typeof actions;
type Service = keyof typeof services;
type Item = {
  id: Service; label: string; namespace: string; status: keyof typeof statuses; sampled_at: string | null;
  actions: Action[]; expected: string; ready: number; required: number; pods: ClusterPod[];
  values: Record<string, unknown>;
};
type RecordRow = {
  id: string; component: Service; action: Action; state: keyof typeof outcomes;
  actor_name: string; reason: string; result: string; created_at: string;
};
type Report = { items: Item[]; history: RecordRow[]; active: number };
type Intent = { item: Item; action: Action; id: string };
const path = '/admin/components';
const pending = (row: RecordRow) => row.state === 'queued' || row.state === 'running';
const time = (value: unknown) => value ? formatDateTime(new Date(value as number | string).toISOString()) : '—';
const bytes = (value: unknown) => typeof value === 'number' ? formatBytes(value) : '—';

function metrics({ id, values: v, expected }: Item): [string, string][] {
  const n = formatNumber;
  switch (id) {
    case 'redis':
      return [['主节点', expected], ['已连接副本', n(v.replicas)], ['哨兵一致票', n(v.votes) + ' / 3'],
        ['内存占用 / 上限', bytes(v.memory) + ' / ' + bytes(v.limit)], ['AOF 写入', v.aof === 'ok' ? '正常' : '异常'],
        ['上次 RDB 快照', time(Number(v.snapshot) * 1000)], ['缓存命中', n(v.hits)], ['缓存未命中', n(v.misses)]];
    case 'hdfs':
      return [['活动 NameNode', expected], ['在线 DataNode', n(v.nodes)], ['低冗余块', n(v.degraded)],
        ['剩余 / 总容量', bytes(v.remaining) + ' / ' + bytes(v.total)]];
    case 'kafka':
      return [['主题', expected], ['分区', n(v.partitions)], ['分区末尾偏移量之和', n(v.offset)],
        ['消费积压', n(v.lag)], ['发件箱待投递', n(v.pending)], ['自动恢复时间', time(v.paused_until)]];
    case 'flink':
      return [['作业状态', String(v.state)], ['检查点成功 / 失败', n(v.completed) + ' / ' + n(v.failed)],
        ['创建中', n(v.in_progress)], ['最近完成', time(v.last_at)], ['最近耗时 (ms)', n(v.duration)],
        ['待处理事件', n(v.processing)]];
    case 'kueue':
      return [['集群队列', String(v.queue)], ['准入策略', expected === 'None' ? '开放' : expected],
        ['待准入', n(v.pending)], ['已准入', n(v.admitted)]];
    case 'postgres':
      return [['主版本', n(v.version)], ['角色', v.standby ? '只读备库' : '主库'],
        ['当前连接 / 实例上限', n(v.connections) + ' / ' + n(v.maximum)], ['数据库大小', bytes(v.bytes)]];
  }
}

function role(item: Item, name: string) {
  if (item.status === 'stale' || item.status === 'unknown') return '—';
  switch (item.id) {
    case 'redis': return name === item.expected ? '主节点 · 哨兵' : '副本 · 哨兵';
    case 'hdfs': {
      const roles = item.values.roles as Record<string, string>;
      return name.startsWith('nn-') ? 'NameNode · ' + roles[name] :
        name.startsWith('dn-') ? 'DataNode' : name.startsWith('jn-') ? 'JournalNode' : 'ZooKeeper';
    }
    case 'postgres': return item.values.standby ? '备库' : '主库';
    case 'flink': return '流处理作业';
    case 'kueue': return '队列控制器';
    case 'kafka': return 'Broker';
  }
}

function impact({ action, item }: Intent) {
  switch (action) {
    case 'failover': return '当前主节点为 ' + item.expected + '。切换期间读写可能短暂中断，请确认没有任务即将启动。';
    case 'pause': return '暂停向 Kafka 投递 5 分钟。期间新事件保留在发件箱，实时分析会有延迟。';
    case 'hold': return '暂停 training 队列的新任务准入。已准入任务继续运行，需手动恢复准入。';
    case 'resume': return item.id === 'kueue' ? '恢复准入后，等待中的任务可能立即启动。' : '恢复投递并处理积压事件。';
    case 'snapshot': return '在 Redis 主节点后台保存 RDB 快照，会短时增加内存和磁盘负载。';
    case 'checkpoint': return '为当前 Flink 作业创建一次额外的检查点，不改变周期配置。';
    case 'analyze': return '更新任务、用量和发件箱表的查询统计，可能短暂增加数据库负载。';
  }
}

export function ComponentConsole() {
  const [selected, select] = useState<Service>('redis');
  const [intent, setIntent] = useState<Intent>();
  const [reason, setReason] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const query = useQuery({
    queryKey: ['admin', 'components'],
    queryFn: ({ signal }) => api<Report>(path, { signal }),
    refetchInterval: q => q.state.data?.history.some(pending) ? 2000 : 10000,
  });
  const send = useMutation({
    mutationFn: ({ item, action, id }: Intent) => api<{id: string}>(path + '/actions', post({
      component: item.id, action, request_id: id, expected: item.expected, confirmation: item.label,
      reason: action === 'inspect' ? '管理员主动巡检' : reason.trim(),
    })),
    onSettled: async () => { setIntent(undefined); await query.refetch(); },
    retry: false,
  });
  const data = query.data;
  const item = data?.items.find(i => i.id === selected);
  if (!data || !item) return <div role="status">{query.isError ? '组件数据获取失败，请刷新重试' : '正在读取组件状态…'}</div>;
  const busy = data.history.find(pending);
  const recent = busy || data.history.find(row => row.id === send.data?.id);
  const locked = !!busy || send.isPending || query.isError;
  const risky = intent && ['hold', 'pause', 'failover'].includes(intent.action);
  const unavailable = item.status === 'unknown' || item.status === 'stale';
  function start(target: Item, action: Action) {
    const command = { item: target, action, id: crypto.randomUUID() };
    if (action === 'inspect') { send.mutate(command); return; }
    setReason('');
    setConfirmation('');
    setIntent(command);
  }

  return <div className="ops-console">
    {(query.isError || send.error) && <div className="alert alert-danger" role="alert">
      {query.isError ? '状态更新失败，操作已锁定，请刷新。' : send.error?.message}
    </div>}
    {recent && <div className={'ops-feedback ' + recent.state} role="status">
      {data.items.find(i => i.id === recent.component)?.label} · {actions[recent.action]} · {outcomes[recent.state]} · {recent.result}
    </div>}
    <div className="ops-split">
      <aside aria-label="组件列表">
        <div className="ops-caption">平台组件 <small>{data.items.filter(i => i.status === 'ok').length} / {data.items.length} 正常</small></div>
        {data.items.map(i => {
          const [Icon, label] = services[i.id];
          return <button key={i.id} aria-pressed={selected === i.id} onClick={() => select(i.id)}>
            <Icon /><span><b>{i.label}</b><small>{label}</small></span>
            <span className={'ops-state ' + i.status}>{statuses[i.status]}</span>
          </button>;
        })}
      </aside>
      <section className="ops-detail">
        <div className="ops-head">
          <div><h2>{item.label} <span className={'ops-state ' + item.status}>{statuses[item.status]}</span></h2>
            <small>{item.namespace} · 采样于 {time(item.sampled_at)}</small></div>
          <div className="ops-actions">
            {item.actions.map(action => <Button key={action} disabled={locked}
              danger={action === 'failover'} icon={action === 'inspect' ? <RadarChartOutlined /> : undefined}
              type={['snapshot', 'checkpoint', 'analyze', 'resume'].includes(action) ? 'primary' : 'default'}
              onClick={() => start(item, action)}>{actions[action]}</Button>)}
          </div>
        </div>
        {unavailable ? <div className="alert alert-warn">{item.status === 'stale' ? '采样已过期，请检查采集服务。' : '暂无有效采样，请检查组件和采集服务。'}</div>
          : <dl>{metrics(item).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
        {data.active > 0 && ['redis','hdfs','kafka'].includes(item.id) &&
          <p className="alert alert-warn">有 {data.active} 个活动任务，暂时禁止切换主备或暂停投递。</p>}
        {item.status === 'paused' && <p className="alert alert-warn">{item.id === 'kueue' ? '新任务准入已暂停，请在维护后手动恢复。' : '投递已暂停，发件箱继续保留新事件。'}</p>}
        <div className="ops-caption">运行实例 <small>{item.pods.length ? item.ready + ' / ' + item.pods.length + ' 就绪' : '未获取到实例'} · 预期 {item.required}</small></div>
        {item.pods.length > 0 && <div className="table-wrap"><table className="data-table">
          <thead><tr>{['实例 / 节点','角色','容器就绪','重启','CPU (核)','内存'].map(h => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{item.pods.map(p => <tr key={p.name}>
            <td>{p.name}<small className="table-secondary">{p.node}</small></td><td>{role(item, p.name)}</td>
            <td>{p.ready} / {p.containers}{p.phase !== 'Running' && ' · ' + p.phase}</td>
            <td>{p.restarts}</td><td>{formatNumber(p.cpu_used, 3)}</td><td>{bytes(p.memory_used)}</td>
          </tr>)}</tbody>
        </table></div>}
      </section>
    </div>
    <section className="ops-history">
      <div className="ops-caption">操作记录 <small>最近 20 条</small></div>
      {data.history.length === 0 ? <p className="muted">暂无操作记录</p> :
        <div className="table-wrap"><table className="data-table">
          <thead><tr>{['提交时间','操作人','组件','操作','状态','原因','执行结果'].map(h => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{data.history.map(row => <tr key={row.id}>
            <td>{time(row.created_at)}</td><td>{row.actor_name}</td>
            <td>{data.items.find(i => i.id === row.component)?.label}</td><td>{actions[row.action]}</td>
            <td><span className={'ops-state ' + row.state}>{outcomes[row.state]}</span></td>
            <td>{row.reason}</td><td>{row.result || '—'}</td>
          </tr>)}</tbody>
        </table></div>}
    </section>
    {intent && <Modal open title={intent.item.label + ' · ' + actions[intent.action]}
      onCancel={() => setIntent(undefined)} onOk={() => send.mutate(intent)}
      cancelText="取消" okText="确认执行" confirmLoading={send.isPending}
      okButtonProps={{ danger: !!risky, disabled: locked || reason.trim().length < 2 ||
        (!!risky && confirmation !== intent.item.label) || !item.actions.includes(intent.action) ||
        item.expected !== intent.item.expected }}>
      <p>{impact(intent)}</p>
      <label>操作原因<Input.TextArea value={reason} maxLength={160} rows={2} placeholder="填写原因，至少 2 个字符"
        onChange={e => setReason(e.target.value)} /></label>
      {risky && <p><label>输入 {intent.item.label} 确认操作<Input value={confirmation} autoComplete="off"
        onChange={e => setConfirmation(e.target.value)} /></label></p>}
    </Modal>}
  </div>;
}
