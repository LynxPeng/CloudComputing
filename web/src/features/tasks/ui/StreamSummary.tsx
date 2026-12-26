import { Alert, Space, Tag } from 'antd';
import type { LiveData } from '../api/useTaskStream';

const labels: Record<string, string> = {
  nonfinite: '出现非有限值',
  gradient_spike: '梯度范数超过阈值',
  loss_rising: '最近三次损失逐次上升',
  reward_flat: '连续三次奖励标准差为零',
  slowdown: '训练步吞吐骤降',
};

export function StreamSummary({ data }: { data: LiveData }) {
  const { charge, window, warnings } = data;
  const cost = charge?.settled ? charge.credits : charge?.estimate;
  return (
    <Space wrap size={[12, 6]} style={{ marginBottom: 12 }}>
      {data.fresh && <Tag color="processing">实时更新</Tag>}
      {charge && (
        <span>
          {charge.settled ? '已结算' : data.fresh ? '预估费用' : '最近预估'}{' '}
          <strong className="mono">{cost == null ? '暂无可靠用量' : cost.toFixed(6) + ' 积分'}</strong>
        </span>
      )}
      {charge?.reconciled === false && <Alert type="warning" title="预估与账单不一致，请核对用量" />}
      {window?.mean_loss != null && <span>30 秒平均损失 {window.mean_loss.toFixed(4)}</span>}
      {window?.mean_steps_per_second != null && <span>{window.mean_steps_per_second.toFixed(2)} 步/秒</span>}
      {Object.entries(warnings ?? {}).map(([code, step]) => (
        <Tag key={code} color="warning">第 {step} 步 · {labels[code] ?? code}</Tag>
      ))}
    </Space>
  );
}
