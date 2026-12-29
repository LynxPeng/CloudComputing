import { lazy, Suspense, type ComponentProps } from 'react';

const MetricPanel = lazy(() => import('./MetricPanel').then(m => ({ default: m.MetricPanel })));

export function TrainingMetrics(props: ComponentProps<typeof MetricPanel>) {
  return (
    <Suspense fallback={<p role="status">正在加载训练指标…</p>}>
      <MetricPanel {...props} />
    </Suspense>
  );
}
