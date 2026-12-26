import { Alert } from 'antd';
import { isImportStage } from '@/shared/domain/stages';
import { CAN_CANCEL, type TaskDetail } from '@/shared/domain/types';
import { useTaskExecutionDetails } from '../api/tasksApi';

export function ExecutionDetails({ run }: { run: TaskDetail }) {
  const importing = isImportStage(run.stage);
  const { data, error } = useTaskExecutionDetails(run);

  if (error) return <Alert type="warning" title={error instanceof Error ? error.message : String(error)} />;
  if (importing) {
    const phases: Record<string, string> = {
      resolving: '解析仓库',
      downloading: '下载中',
      validating: '检查模型',
      complete: run.status === 'succeeded' ? '导入完成' : '登记资产',
      failed: '导入失败',
    };
    const parts = ['file', 'split', 'rows', 'bytes_downloaded', 'resolved_revision']
      .map((k, i) => (data?.[k] == null ? '' : ['文件', '分集', '行数', '字节', '提交'][i] + ' ' + String(data[k])))
      .filter(Boolean);
    const failure = String(data?.error ?? '');
    const networkError =
      /Network is unreachable|Failed to establish a new connection|timed out|NameResolutionError/i.test(failure);
    return (
      <Alert
        type={data?.error ? 'error' : run.status === 'succeeded' ? 'success' : 'info'}
        title={[
          run.config.repo_id,
          CAN_CANCEL.has(run.status) || run.status === 'succeeded' ? phases[String(data?.phase)] : null,
        ]
          .filter(Boolean)
          .join(' · ')}
        description={
          <div style={{ overflowWrap: 'anywhere' }}>
            {networkError ? (
              <>
                <p>导入任务无法连接 Hugging Face。请检查集群网络后重新运行。</p>
                <details>
                  <summary>错误详情</summary>
                  {failure}
                </details>
              </>
            ) : (
              failure || parts.join(' · ')
            )}
          </div>
        }
      />
    );
  }
  if (!data?.trainer_arguments) return <p className="muted">暂无执行参数</p>;
  const args = data.trainer_arguments as Record<string, unknown>;
  const distributed = run.result?.distributed as { replicas: { node: string; step: number }[] } | undefined;
  return (
    <div className="subpanel">
      <h4 className="subpanel-title">实际执行参数</h4>
      {distributed && (
        <p>双机 DDP · Gloo · {distributed.replicas.map((item) => item.node).join(' / ')} · 第 {distributed.replicas[0].step} 步参数一致</p>
      )}
      {run.result?.sample_source === 'hdfs' && <p>训练与验证数据已从 HDFS 读取并通过 SHA-256 校验</p>}
      <p>
        {String(args.optim)} · {String(args.lr_scheduler_type)} · 批大小 {String(args.per_device_train_batch_size)}{' '}
        × 累积 {String(args.gradient_accumulation_steps)} 步 · {args.bf16 ? 'BF16' : args.fp16 ? 'FP16' : 'FP32'}
      </p>
      <details>
        <summary>查看训练器、优化器参数组与数据配置</summary>
        <pre className="code-block">{JSON.stringify(data, null, 2)}</pre>
      </details>
    </div>
  );
}
