import { useEffect, useState } from 'react';
import { Alert, Button, Modal, Space, Spin, Typography } from 'antd';
import { ExperimentOutlined } from '@ant-design/icons';
import { api, ApiError } from '../api';
import type { OfficialExample } from '../officialExamples';

export type ExampleVersion = { id: string; asset_id: string };

export function registerExample(item: OfficialExample) {
  return api<ExampleVersion>(`/examples/${encodeURIComponent(item.id)}/use?revision=${item.revision}`, { method: 'POST' });
}

export function OfficialExamples({ kind, onSelect, onUnauthorized }: {
  kind: OfficialExample['kind'];
  onSelect: (version: ExampleVersion) => void;
  onUnauthorized: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<OfficialExample[]>();
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    let obsolete = false;
    setItems(undefined);
    setError('');
    api<OfficialExample[]>('/examples').then((data) => {
      if (!obsolete) setItems(data.filter((item) => item.kind === kind));
    }).catch((cause) => {
      if (obsolete) return;
      if (cause instanceof ApiError && cause.status === 401) return onUnauthorized();
      setError(cause.message);
    });
    return () => { obsolete = true; };
  }, [open, kind, onUnauthorized]);

  async function select(item: OfficialExample) {
    setPending(item.id);
    setError('');
    try {
      const version = await registerExample(item);
      setOpen(false);
      onSelect(version);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) return onUnauthorized();
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending('');
    }
  }

  return (
    <>
      <Button block icon={<ExperimentOutlined aria-hidden />} onClick={() => setOpen(true)}>官方示例</Button>
      <Modal title={kind === 'model' ? '官方示例模型' : '官方示例数据集'} open={open}
        footer={null} onCancel={() => !pending && setOpen(false)}>
        <Space orientation="vertical" size="large" style={{ width: '100%' }}>
          <Typography.Text type="secondary">首次使用会加入你的资产，重复选择会打开同一版本。</Typography.Text>
          {error && <Alert type="error" showIcon title={error} />}
          {!items && !error && <Spin />}
          {items?.map((item) => {
            const { parameters, context_length, fields, counts } = item.metadata;
            return (
              <section key={item.id}>
                <Typography.Text strong>{item.name}</Typography.Text>
                <Typography.Paragraph>{item.description}</Typography.Paragraph>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
                  <Typography.Text className="muted">
                    {counts
                      ? <>训练 {counts.train} · 验证 {counts.validation} · 测试 {counts.test}<br />{fields?.join(', ')}</>
                      : `${parameters?.toLocaleString('zh-CN')} 个参数 · 上下文 ${context_length}`}
                  </Typography.Text>
                  <Button type="primary" style={{ flexShrink: 0 }} loading={pending === item.id} disabled={!!pending}
                    onClick={() => select(item)}>使用示例</Button>
                </div>
              </section>
            );
          })}
        </Space>
      </Modal>
    </>
  );
}
