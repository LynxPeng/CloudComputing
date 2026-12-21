import { useState } from 'react';
import { Checkbox, Input, Modal, Space, Typography } from 'antd';
import type { AssetDetail, AssetVersion } from '@/shared/domain/types';

const { Text } = Typography;

export function UploadAssetModal({
  kind,
  currentAsset,
  initialAppend,
  submitting,
  onClose,
  onSubmit,
}: {
  kind: 'dataset' | 'model';
  currentAsset: AssetDetail | null;
  initialAppend: boolean;
  submitting: boolean;
  onClose: () => void;
  onSubmit: (payload: { file: File; name: string; appendToCurrent: boolean }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [appendToCurrent, setAppendToCurrent] = useState(initialAppend);
  const [file, setFile] = useState<File | null>(null);

  return (
    <Modal
      open
      title={kind === 'dataset' ? '上传数据集资产' : '导入 Hugging Face 模型 (.tar.gz)'}
      okText="确认上传"
      cancelText="取消"
      confirmLoading={submitting}
      okButtonProps={{ disabled: !file }}
      onOk={() => {
        if (file) void onSubmit({ file, name, appendToCurrent });
      }}
      onCancel={onClose}
    >
      <Space direction="vertical" size={14} style={{ width: '100%', marginTop: 8 }}>
        {currentAsset && (
          <Checkbox checked={appendToCurrent} onChange={(e) => setAppendToCurrent(e.target.checked)}>
            追加为当前资产「{currentAsset.name}」的新版本
          </Checkbox>
        )}

        {!appendToCurrent && (
          <div>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>
              资产名称（可选，默认使用文件名）
            </Text>
            <Input
              maxLength={128}
              aria-label="资产名称"
              placeholder={kind === 'dataset' ? '例如：英文微调指令集' : '例如：GPT2-14M 基础权重'}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        )}

        <div>
          <Text strong style={{ display: 'block', marginBottom: 6 }}>
            {kind === 'dataset' ? '选择文件 (.jsonl / .ndjson / .parquet)' : '选择模型包 (.tar.gz / .tgz)'}
          </Text>
          <input
            type="file"
            aria-label="选择上传文件"
            accept={kind === 'dataset' ? '.jsonl,.ndjson,.parquet' : '.tar.gz,.tgz'}
            disabled={submitting}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </div>
      </Space>
    </Modal>
  );
}

export function PromoteCheckpointModal({
  version,
  initialName,
  submitting,
  onClose,
  onSubmit,
}: {
  version: AssetVersion;
  initialName: string;
  submitting: boolean;
  onClose: () => void;
  onSubmit: (versionId: string, name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initialName);

  return (
    <Modal
      open
      title="提升检查点为命名模型"
      okText="确认提升"
      cancelText="取消"
      confirmLoading={submitting}
      onOk={() => void onSubmit(version.id, name)}
      onCancel={onClose}
    >
      <Space direction="vertical" size={12} style={{ width: '100%', marginTop: 8 }}>
        <Text type="secondary">将引用原检查点快照登记为独立模型版本，不复制大文件，且保留原检查点与血缘关系。</Text>
        <div>
          <Text strong style={{ display: 'block', marginBottom: 6 }}>
            新模型名称
          </Text>
          <Input
            maxLength={128}
            placeholder="例如：gpt2-sft-v1"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      </Space>
    </Modal>
  );
}
