import { useState } from 'react';
import { Alert, Button, Modal, Space, Spin, Typography } from 'antd';
import { ExperimentOutlined } from '@ant-design/icons';
import { registerExample, useOfficialExamples } from '../api/examplesApi';
import type { ExampleVersion, OfficialExample } from '../domain/officialExamples';

export function OfficialExamples({
  kind,
  onSelect,
}: {
  kind: OfficialExample['kind'];
  onSelect: (version: ExampleVersion) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState('');
  const [actionError, setActionError] = useState('');

  const { data: allItems, isLoading, error: queryError } = useOfficialExamples(open);
  const items = allItems?.filter((item) => item.kind === kind);
  const error = actionError || (queryError instanceof Error ? queryError.message : '');

  async function select(item: OfficialExample) {
    setPending(item.id);
    setActionError('');
    try {
      const version = await registerExample(item);
      setOpen(false);
      await onSelect(version);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending('');
    }
  }

  return (
    <>
      <Button block icon={<ExperimentOutlined aria-hidden />} onClick={() => setOpen(true)}>
        官方示例
      </Button>
      <Modal
        title={kind === 'model' ? '官方示例模型' : '官方示例数据集'}
        open={open}
        footer={null}
        onCancel={() => !pending && setOpen(false)}
      >
        <Space orientation="vertical" size="large" style={{ width: '100%' }}>
          <Typography.Text type="secondary">首次使用会加入你的资产，重复选择会打开同一版本。</Typography.Text>
          {error && <Alert type="error" showIcon title={error} />}
          {isLoading && !error && <Spin />}
          {items?.map((item) => {
            const { parameters, context_length, fields, counts } = item.metadata;
            return (
              <section key={item.id}>
                <Typography.Text strong>{item.name}</Typography.Text>
                <Typography.Paragraph>{item.description}</Typography.Paragraph>
                {item.metadata.source?.license && <Typography.Paragraph>
                  <a href={item.metadata.source.url} target="_blank" rel="noreferrer">数据来源</a> ·{' '}
                  <a href={item.metadata.source.license_url} target="_blank" rel="noreferrer">{item.metadata.source.license}</a>
                </Typography.Paragraph>}
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
                  <Typography.Text className="muted">
                    {counts ? (
                      <>
                        训练 {counts.train} · 验证 {counts.validation} · 测试 {counts.test}
                        <br />
                        {fields?.join(', ')}
                      </>
                    ) : (
                      `${parameters?.toLocaleString('zh-CN')} 个参数 · 上下文 ${context_length}`
                    )}
                  </Typography.Text>
                  <Button
                    type="primary"
                    style={{ flexShrink: 0 }}
                    loading={pending === item.id}
                    disabled={!!pending}
                    onClick={() => void select(item)}
                  >
                    使用示例
                  </Button>
                </div>
              </section>
            );
          })}
        </Space>
      </Modal>
    </>
  );
}
