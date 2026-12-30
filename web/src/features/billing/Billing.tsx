import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Form, InputNumber, Modal, Select, Space, Switch, Table, Tag } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { api, post } from '@/shared/api/client';
import { stageMeta } from '@/shared/domain/stages';
import type { Rates } from '@/shared/domain/resources';
import { STATUS_META, type Account, type JobState, type Stage } from '@/shared/domain/types';
import { useAdminUsers } from '@/shared/api/adminApi';
import './billing.css';

const quotas = {
  max_tasks: '并发任务', cpu_cores: 'CPU 核数', memory_mib: '内存 MiB',
  disk_mib: '临时磁盘 MiB', gpu_slots: 'GPU 额度',
};
const rateUnits = { cpu: 'CPU 核', memory: '内存 GiB', disk: '临时磁盘 GiB', gpu: 'GPU 额度' };
type Quota = Record<keyof typeof quotas, number>;
type Settings = { enabled: boolean; policy: Quota & { rates: Rates } };
type Item = Omit<Quota, 'max_tasks'> & {
  run_id: string; attempt: number; stage: Stage; status: JobState; reserved_at: string;
  started_at: string | null; ended_at: string | null; settled_at: string | null;
  seconds: string | null; credits: string | null; rates: Rates;
};
type Bill = Settings & {
  id: string; username: string; occupied: Quota; total: number; credits: string;
  cpu_hours: string; memory_gib_hours: string; disk_gib_hours: string; gpu_slot_hours: string;
  items: Item[];
};
const quotaKeys = Object.keys(quotas) as (keyof Quota)[];
const rateKeys = Object.keys(rateUnits) as (keyof Rates)[];
const number = (value: string | number) => Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 6 });
const time = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
const rateText = (rates: Rates) => rateKeys.map(key => rateUnits[key] + ' ' + rates[key]).join(' · ');

function TenantEditor({ bill, admin, close }: { bill: Bill; admin: boolean; close: () => void }) {
  const [form] = Form.useForm<Settings>();
  const client = useQueryClient();
  const { message } = App.useApp();
  const save = useMutation({
    mutationFn: (data: Settings) => api<void>('/admin/tenants/' + bill.id, { ...post(data), method: 'PUT' }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['billing', bill.id] });
      message.success('已更新租户设置');
      close();
    },
  });
  return (
    <Modal open title={'租户设置 · ' + bill.username} okText="保存设置" cancelText="取消"
      onOk={() => form.submit()} onCancel={close} confirmLoading={save.isPending} width={600}>
      <Form form={form} layout="vertical" initialValues={{ policy: bill.policy, enabled: bill.enabled }}
        onFinish={(data) => save.mutate(data)}>
        <Form.Item name="enabled" valuePropName="checked" label="账号访问"
          extra="停用后立即退出所有会话，暂停新任务准入。已获配额的任务将继续执行和计费。">
          <Switch disabled={admin} checkedChildren="启用" unCheckedChildren="停用" />
        </Form.Item>
        <h2>并发配额</h2>
        <div className="bill-fields">
          {quotaKeys.map(key => <Form.Item key={key} name={['policy', key]} label={quotas[key]} rules={[{ required: true }]}>
            <InputNumber min={key === 'gpu_slots' ? 0 : 1} max={2147483647} precision={0} />
          </Form.Item>)}
        </div>
        <h2>每小时模拟积分单价</h2>
        <div className="bill-fields">
          {rateKeys.map(key => <Form.Item key={key} name={['policy', 'rates', key]} label={rateUnits[key]} rules={[{ required: true }]}>
            <InputNumber min={0} max={1000000} precision={0} />
          </Form.Item>)}
        </div>
        <p>调整只影响后续获准执行的任务，历史账单和已预留的费率保持不变。</p>
        {save.error && <Alert type="error" title={save.error.message} />}
      </Form>
    </Modal>
  );
}

function TenantPicker({ id, change }: { id: string; change: (user: Account) => void }) {
  const { data, error } = useAdminUsers();
  if (error) return <Alert type="error" title={error.message} />;
  return <Select aria-label="选择租户" value={id} loading={!data} style={{ width: 195 }}
    showSearch={{ optionFilterProp: 'label' }}
    options={data?.map(user => ({ label: user.username, value: user.id }))}
    onChange={value => { const user = data?.find(u => u.id === value); if (user) change(user); }} />;
}

export default function Billing({ account, onTask }: { account: Account; onTask: (id: string) => void }) {
  const admin = account.role === 'admin';
  const [tenant, setTenant] = useState(account);
  const [editing, setEditing] = useState(false);
  const [page, setPage] = useState(1);
  const { data: bill, error, isFetching, refetch } = useQuery({
    queryKey: ['billing', tenant.id, page],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => api<Bill>(`/billing?tenant_id=${tenant.id}&offset=${(page - 1) * 20}`, { signal }),
    refetchInterval: 15000,
  });
  return <main className="admin-shell bill-page">
    <header>
      <Space><h1>用量与账单</h1><Tag color="blue">模拟计费</Tag></Space>
      <Space wrap>
        {admin && <TenantPicker id={tenant.id} change={user => { setTenant(user); setPage(1); }} />}
        {admin && <Button type="primary" disabled={!bill} onClick={() => setEditing(true)}>租户设置</Button>}
        <Button icon={<ReloadOutlined />} aria-label="刷新账单" loading={isFetching} onClick={() => void refetch()} />
      </Space>
    </header>
    {error && <Alert type="error" title={error.message} />}
    {!bill && !error && (
      <div className="tc-skel-stack" role="status" aria-label="正在加载账单">
        <div className="tc-skel tc-skel-panel" style={{ minHeight: 148 }} />
        <div className="tc-skel tc-skel-panel" style={{ minHeight: 162 }} />
        <div className="tc-skel tc-skel-panel" style={{ minHeight: 240 }} />
      </div>
    )}
    {bill && <>
      {editing && admin && <TenantEditor bill={bill} admin={tenant.role === 'admin'} close={() => setEditing(false)} />}
      <section>
        <h2>{bill.username} · 累计结算 {!bill.enabled && <Tag color="red">已停用</Tag>}</h2>
        <div className="bill-grid">
          {[
            ['模拟积分', bill.credits], ['CPU 核时', bill.cpu_hours], ['内存 GiB·时', bill.memory_gib_hours],
            ['临时磁盘 GiB·时', bill.disk_gib_hours], ['GPU 额度时', bill.gpu_slot_hours],
          ].map(([label, value]) => <div key={label}>{label}<strong>{number(value)}</strong></div>)}
        </div>
        <p>排队不计费，重试单独结算。双机任务显示资源合计与两台容器的平均运行秒数，按各自实际用时计费。</p>
      </section>
      <section>
        <h2>当前占用与配额</h2>
        <div className="bill-grid">
          {quotaKeys.map(key => <div key={key}>{quotas[key]}
            <strong>{number(bill.occupied[key])} <small>/ {number(bill.policy[key])}</small></strong>
            <progress aria-label={quotas[key]} max={bill.policy[key] || 1} value={bill.occupied[key]} />
          </div>)}
        </div>
        <p>每小时单价（积分） {rateText(bill.policy.rates)}</p>
      </section>
      <section>
        <h2>执行明细</h2>
        <Table<Item> rowKey={row => row.run_id + '-' + row.attempt} dataSource={bill.items} scroll={{ x: 800 }}
          locale={{ emptyText: '暂无获准执行的任务' }}
          pagination={{ current: page, total: bill.total, pageSize: 20, showSizeChanger: false, onChange: setPage, hideOnSinglePage: true }}
          expandable={{ expandedRowRender: row => <div className="bill-detail">
            <p>任务 ID {row.run_id}</p>
            <p>运行开始 {time(row.started_at)}  计费截止 {time(row.ended_at)}</p>
            <p>本次单价（积分 / 小时） {rateText(row.rates)}</p>
            {row.settled_at && row.credits === null && <p>没有完整的运行时间记录，本次不扣费。</p>}
          </div> }}
          columns={[
            { title: '任务', render: (_, row) => <Button type="link" size="small" onClick={() => onTask(row.run_id)}>
              {stageMeta(row.stage).label} · 第 {row.attempt} 次</Button> },
            { title: '准入时间', render: (_, row) => time(row.reserved_at) },
            { title: '状态', render: (_, row) => STATUS_META[row.status].label },
            { title: 'CPU / 内存 / 临时磁盘 / GPU', render: (_, row) =>
              `${row.cpu_cores} 核 / ${row.memory_mib} MiB / ${row.disk_mib} MiB / ${row.gpu_slots}` },
            { title: '时长（秒）', align: 'right', render: (_, row) => row.seconds === null ? '—' : number(row.seconds) },
            { title: '积分', align: 'right', render: (_, row) => row.credits !== null ? number(row.credits) : row.settled_at ? '未计费' : '待结算' },
          ]} />
      </section>
    </>}
  </main>;
}
