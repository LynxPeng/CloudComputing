import { useMemo, useState } from 'react';
import { Alert, Card, Empty, Segmented, Select, Space, Switch, Tag, Tooltip, Typography } from 'antd';
import { InfoCircleOutlined } from '@ant-design/icons';
import {
  formatBytes,
  formatDuration,
  formatNumber,
  type MetricSeriesGroup,
  type MetricSeriesItem,
  type MetricSeriesPoint,
  type MetricSeriesResponse,
} from '@/shared/domain/types';
import { useTaskMetricSeries } from '../api/tasksApi';
import {
  buildChartCards,
  formatAxisTick,
  formatSeriesValue,
  GROUP_LABELS,
  GROUP_ORDER,
  prepareLine,
  type ChartCardSpec,
} from '../model/metricSeries';

const { Text } = Typography;
const lineStyles = [undefined, '6 3', '2 3'];

function SeriesChartCard({
  card,
  smooth,
  gaps,
  xAxis,
}: {
  card: ChartCardSpec;
  smooth: boolean;
  gaps: Map<string, number[]>;
  xAxis: 'step' | 'elapsed';
}) {
  const [hoverStep, setHoverStep] = useState<number | null>(null);

  const preparedLines = useMemo(
    () => card.lines.map((line) => ({ ...line, ...prepareLine(line.series.points, gaps.get(line.key), smooth) })),
    [card.lines, smooth, gaps],
  );

  const allPoints = preparedLines.flatMap((l) => l.raw);
  if (!allPoints.length) return null;
  const byTime = xAxis === 'elapsed' && allPoints.every((p) => p.elapsed_seconds !== null);
  const xVal = (p: MetricSeriesPoint) => (byTime ? p.elapsed_seconds! : p.step);

  const xs = allPoints.map(xVal);
  const ys = allPoints.map((p) => p.value);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const rawYMin = Math.min(...ys);
  const rawYMax = Math.max(...ys);
  const ySpan = rawYMax - rawYMin;
  const yMin = ySpan === 0 ? rawYMin - Math.max(Math.abs(rawYMin) * 0.1, 0.25) : rawYMin - ySpan * 0.08;
  const yMax = ySpan === 0 ? rawYMax + Math.max(Math.abs(rawYMax) * 0.1, 0.25) : rawYMax + ySpan * 0.08;

  const W = 520;
  const H = 192;
  const padL = 56;
  const padR = 16;
  const padT = 14;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const mapX = (val: number) => (xMax === xMin ? padL + plotW / 2 : padL + ((val - xMin) / (xMax - xMin)) * plotW);
  const mapY = (val: number) => padT + (1 - (val - yMin) / (yMax - yMin || 1)) * plotH;

  const toPath = (pts: MetricSeriesPoint[]) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${mapX(xVal(p)).toFixed(1)} ${mapY(p.value).toFixed(1)}`).join(' ');

  const yTicks = [0, 0.33, 0.67, 1].map((t) => yMin + (yMax - yMin) * (1 - t));
  const primaryLine = preparedLines[0];
  const anySampled = card.lines.some((l) => l.series.sampled);

  const hoverTargets = [...new Map(allPoints.map((p) => [p.step, p])).values()].sort((a, b) => xVal(a) - xVal(b));
  const activeStep = hoverStep ?? hoverTargets[hoverTargets.length - 1]?.step;

  const activeReadouts = preparedLines.map((line) => {
    let bestIdx = line.raw.length - 1;
    if (activeStep !== undefined) {
      let bestDist = Infinity;
      line.raw.forEach((p, idx) => {
        const d = Math.abs(p.step - activeStep);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      });
    }
    return {
      key: line.key,
      label: line.label,
      color: line.color,
      rawPoint: line.invalid.includes(activeStep) ? undefined : line.raw[bestIdx],
      smoothPoint: line.invalid.includes(activeStep) ? undefined : line.smoothed[bestIdx],
    };
  });

  const activePoint = hoverTargets.find((p) => p.step === activeStep);

  return (
    <Card size="small" className="metric-card">
      <div className="metric-card-head">
        <div className="metric-card-title-row">
          <strong className="metric-card-title">{card.title}</strong>
          <Tooltip title={card.description}>
            <InfoCircleOutlined className="metric-info-icon" />
          </Tooltip>
          {xAxis === 'elapsed' && !byTime && <Tag>缺少耗时，按步数展示</Tag>}
          {anySampled && (
            <Tooltip title="数据点超过上限，已采用保留极值的 Min/Max 分桶降采样">
              <Tag color="default" style={{ fontSize: 12, lineHeight: '16px', padding: '0 5px' }}>
                降采样
              </Tag>
            </Tooltip>
          )}
        </div>

        <div className="metric-card-readouts">
          {activeReadouts.map((r, index) => (
            <span className="metric-readout-item" key={r.key}>
              <svg width="20" height="8" aria-hidden="true">
                <path d="M0 4H20" stroke={r.color} strokeWidth="2" strokeDasharray={lineStyles[index]} />
              </svg>
              {card.lines.length > 1 && <span className="muted">{r.label}</span>}
              {r.rawPoint && <span className="muted">第 {r.rawPoint.step} 步</span>}
              <strong style={{ color: r.color }}>
                {r.smoothPoint ? formatSeriesValue(r.smoothPoint.value, card.unit, r.key) : '—'}
              </strong>
              {smooth && r.rawPoint && r.smoothPoint && r.rawPoint.value !== r.smoothPoint.value && (
                <span className="muted mono" style={{ fontSize: 12 }}>
                  (原 {formatSeriesValue(r.rawPoint.value, card.unit, r.key)})
                </span>
              )}
            </span>
          ))}
        </div>
      </div>

      <div className="chart-wrap">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="metric-svg"
          role="img"
          aria-label={`${card.title}曲线图`}
          tabIndex={0}
          onBlur={() => setHoverStep(null)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            const index = hoverTargets.findIndex((p) => p.step === activeStep);
            const next = index + (event.key === 'ArrowRight' ? 1 : -1);
            setHoverStep(hoverTargets[Math.max(0, Math.min(hoverTargets.length - 1, next))].step);
          }}
          onMouseLeave={() => setHoverStep(null)}
        >
          {yTicks.map((tick, idx) => {
            const y = mapY(tick);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} className="chart-grid" />
                <text x={padL - 7} y={y + 3.5} textAnchor="end" className="chart-axis-text">
                  {formatAxisTick(tick, card.unit, primaryLine.key)}
                </text>
              </g>
            );
          })}

          {hoverStep !== null && activePoint && (
            <line
              x1={mapX(xVal(activePoint))}
              y1={padT}
              x2={mapX(xVal(activePoint))}
              y2={padT + plotH}
              stroke="var(--border-strong)"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
          )}

          {preparedLines.map((line, index) => (
            <g key={line.key}>
              {smooth && line.raw.length > 1 && (
                <path
                  d={line.segments.map(toPath).join(' ')}
                  fill="none"
                  stroke={line.color}
                  strokeOpacity="0.22"
                  strokeWidth="1.3"
                />
              )}
              {line.smoothed.length > 1 && (
                <path
                  d={line.lines.map(toPath).join(' ')}
                  strokeDasharray={lineStyles[index]}
                  fill="none"
                  stroke={line.color}
                  strokeWidth="2.1"
                  strokeLinejoin="round"
                />
              )}
              {line.lines.map(
                ([p, next]) =>
                  !next && <circle key={p.step} cx={mapX(xVal(p))} cy={mapY(p.value)} r="3" fill={line.color} />,
              )}
              {!byTime &&
                line.invalid
                  .filter((step) => step >= xMin && step <= xMax)
                  .map((step) => (
                    <path
                      key={step}
                      transform={`translate(${mapX(step)} ${padT + plotH})`}
                      fill="var(--red)"
                      stroke="var(--crimson)"
                      d="M0 -5L5 0 0 5 -5 0Z"
                    >
                      <title>
                        {line.label} 第 {step} 步数据异常
                      </title>
                    </path>
                  ))}
            </g>
          ))}

          {activeReadouts.map(
            (r) =>
              r.smoothPoint && (
                <circle
                  key={`dot-${r.key}`}
                  cx={mapX(xVal(r.smoothPoint))}
                  cy={mapY(r.smoothPoint.value)}
                  r="3.8"
                  fill="#ffffff"
                  stroke={r.color}
                  strokeWidth="2.2"
                />
              ),
          )}

          {hoverTargets.map((p, idx) => {
            const cx = mapX(xVal(p));
            const prevX = idx > 0 ? mapX(xVal(hoverTargets[idx - 1])) : padL;
            const nextX = idx < hoverTargets.length - 1 ? mapX(xVal(hoverTargets[idx + 1])) : W - padR;
            const left = idx === 0 ? padL : (prevX + cx) / 2;
            const right = idx === hoverTargets.length - 1 ? W - padR : (cx + nextX) / 2;
            return (
              <rect
                key={idx}
                x={left}
                y={padT}
                width={Math.max(right - left, 4)}
                height={plotH}
                fill="transparent"
                onPointerEnter={() => setHoverStep(p.step)}
                onPointerDown={() => setHoverStep(p.step)}
              />
            );
          })}

          <text x={padL} y={H - 7} textAnchor="start" className="chart-axis-text">
            {byTime ? `${xMin.toFixed(0)}s` : `第 ${xMin} 步`}
          </text>
          {xMax > xMin && (
            <text x={W - padR} y={H - 7} textAnchor="end" className="chart-axis-text">
              {byTime ? `${xMax.toFixed(0)}s` : `第 ${xMax} 步`}
            </text>
          )}
        </svg>
      </div>

      <div className="metric-card-foot">
        <span>{hoverStep !== null ? `第 ${hoverStep} 步` : `共 ${primaryLine.series.count} 点`}</span>
        <Space size={12}>
          <span>
            最低{' '}
            <strong className="mono">{formatSeriesValue(primaryLine.series.min, card.unit, primaryLine.key)}</strong>
          </span>
          <span>
            最高{' '}
            <strong className="mono">{formatSeriesValue(primaryLine.series.max, card.unit, primaryLine.key)}</strong>
          </span>
        </Space>
      </div>
    </Card>
  );
}

export function MetricPanel({
  taskId,
  attempt,
  live = false,
  compact = false,
  stream,
}: {
  stream?: MetricSeriesResponse;
  taskId?: string;
  attempt?: number;
  live?: boolean;
  compact?: boolean;
}) {
  const maxAttempt = Math.max(1, attempt ?? 1);
  const [selectedAttempt, setSelectedAttempt] = useState(maxAttempt);
  const [activeGroup, setActiveGroup] = useState<string>('all');
  const [smooth, setSmooth] = useState(false);
  const [xAxis, setXAxis] = useState<'step' | 'elapsed'>('step');

  const isLatestAttempt = selectedAttempt === attempt;
  const streamed = live && isLatestAttempt ? stream : undefined;
  const { data: history, isError: seriesError } = useTaskMetricSeries(
    taskId,
    selectedAttempt,
    live && isLatestAttempt && !streamed,
  );
  const seriesData = streamed ?? history;

  const effectiveSeries = useMemo<Record<string, MetricSeriesItem>>(
    () => seriesData?.series ?? {},
    [seriesData],
  );

  const allCards = useMemo(() => buildChartCards(effectiveSeries), [effectiveSeries]);

  const availableGroups = useMemo(() => {
    const set = new Set(allCards.map((c) => c.group));
    return GROUP_ORDER.filter((g) => set.has(g));
  }, [allCards]);

  const visibleCards = useMemo(() => {
    if (compact) return allCards.slice(0, 2);
    if (activeGroup === 'all' || !allCards.some((c) => c.group === activeGroup)) return allCards;
    return allCards.filter((c) => c.group === activeGroup);
  }, [allCards, activeGroup, compact]);

  const gaps = useMemo(() => {
    const result = new Map<string, number[]>();
    const rawInvalid = seriesData?.invalid_metrics ?? {};
    for (const [key, steps] of Object.entries(rawInvalid)) {
      if (steps.length > 0) result.set(key, steps);
    }
    for (const [key, item] of Object.entries(effectiveSeries)) {
      if (item.invalid_steps?.length && !result.has(key)) {
        result.set(key, item.invalid_steps);
      }
    }
    return result;
  }, [seriesData, effectiveSeries]);

  const invalidMetrics = Array.from(gaps.keys());
  const hasNonFiniteGrad = (effectiveSeries.grad_nonfinite_fraction?.max ?? 0) > 0;
  const zeroRewardVariance =
    effectiveSeries.reward_std &&
    effectiveSeries.reward_std.count >= 2 &&
    effectiveSeries.reward_std.max === 0 &&
    effectiveSeries.reward_std.min === 0;

  const elapsed = effectiveSeries.elapsed_seconds?.latest;
  const tokens = effectiveSeries.num_input_tokens_seen?.latest;
  const tokensPerSec =
    effectiveSeries.tokens_per_second?.latest ?? effectiveSeries.train_tokens_per_second?.latest;
  const gpuPeak = effectiveSeries.gpu_peak_allocated_bytes?.latest;

  if (Object.keys(effectiveSeries).length === 0 && !invalidMetrics.length && maxAttempt === 1 && !seriesError) {
    if (compact) return null;
    return (
      <Card>
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={live ? '等待训练指标上报…' : '暂无训练指标记录'} />
      </Card>
    );
  }

  return (
    <div className="result-stack">
      {seriesError && (
        <Alert
          type="warning"
          showIcon
          title={seriesData ? '曲线更新失败，保留上次读数' : '暂时无法读取训练曲线'}
        />
      )}
      {invalidMetrics.length > 0 && (
        <Alert
          type="error"
          showIcon
          title={`检测到非有限指标值（NaN / Inf）：${invalidMetrics.join(', ')}`}
          description="异常点已标记为 null 而不补零，建议检查学习率、梯度裁剪或混合精度配置。"
        />
      )}

      {hasNonFiniteGrad && (
        <Alert
          type="warning"
          showIcon
          title="梯度中出现非有限值（NaN / Inf）"
          description={`非有限梯度最大比例：${((effectiveSeries.grad_nonfinite_fraction?.max ?? 0) * 100).toFixed(2)}%`}
        />
      )}

      {zeroRewardVariance && (
        <Alert
          type="warning"
          showIcon
          title="GRPO 诊断提示：组内奖励标准差全为 0"
          description="组内生成结果得分无差异时策略更新缺少有效梯度信号，建议检查奖励函数或采样温度。"
        />
      )}

      {(elapsed !== undefined || tokens !== undefined || tokensPerSec !== undefined || gpuPeak !== undefined) && (
        <div className="stat-grid">
          {elapsed !== undefined && (
            <div className="stat-card">
              <span className="stat-label">累计耗时</span>
              <strong className="stat-value">{formatDuration(elapsed)}</strong>
              <span className="stat-sub">第 {selectedAttempt} 次尝试</span>
            </div>
          )}
          {tokens !== undefined && (
            <div className="stat-card">
              <span className="stat-label">累计输入 Token</span>
              <strong className="stat-value">{formatNumber(tokens, 0)}</strong>
              <span className="stat-sub">输入序列总量</span>
            </div>
          )}
          {tokensPerSec !== undefined && (
            <div className="stat-card">
              <span className="stat-label">Token 吞吐量</span>
              <strong className="stat-value">{formatNumber(tokensPerSec, 1)}</strong>
              <span className="stat-sub">tokens / 秒</span>
            </div>
          )}
          {gpuPeak !== undefined && (
            <div className="stat-card">
              <span className="stat-label">峰值显存分配</span>
              <strong className="stat-value">{formatBytes(gpuPeak)}</strong>
              <span className="stat-sub">PyTorch 进程峰值</span>
            </div>
          )}
        </div>
      )}

      {!compact && (
        <div className="metrics-toolbar">
          <Segmented
            size="small"
            value={
              availableGroups.includes(activeGroup as MetricSeriesGroup) || activeGroup === 'all' ? activeGroup : 'all'
            }
            onChange={(v) => setActiveGroup(String(v))}
            options={[
              { label: `全部 (${allCards.length})`, value: 'all' },
              ...availableGroups.map((g) => ({
                label: GROUP_LABELS[g],
                value: g,
              })),
            ]}
          />

          <Space size={12} wrap>
            {maxAttempt > 1 && (
              <Select
                size="small"
                value={selectedAttempt}
                onChange={setSelectedAttempt}
                style={{ width: 120 }}
                options={Array.from({ length: maxAttempt }, (_, i) => ({
                  label: `第 ${i + 1} 次尝试`,
                  value: i + 1,
                }))}
              />
            )}

            <Segmented
              size="small"
              value={xAxis}
              onChange={(v) => setXAxis(v as 'step' | 'elapsed')}
              options={[
                { label: '按步数', value: 'step' },
                { label: '按耗时', value: 'elapsed' },
              ]}
            />

            <Tooltip title="显示 EMA 平滑曲线，浅色线保留原始读数">
              <Space size={6}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  平滑
                </Text>
                <Switch aria-label="平滑曲线" size="small" checked={smooth} onChange={setSmooth} />
              </Space>
            </Tooltip>
          </Space>
        </div>
      )}

      {!visibleCards.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可绘制的训练指标" />}
      <div className="metric-chart-grid">
        {visibleCards.map((card) => (
          <SeriesChartCard key={card.id} card={card} gaps={gaps} smooth={smooth} xAxis={xAxis} />
        ))}
      </div>

      {compact && allCards.length > 2 && (
        <Text type="secondary" style={{ fontSize: 12 }}>
          共采集 {allCards.length}{' '}
          组训练监测曲线，切换到「训练指标与资源」页签可按分组查看梯度、参数、学习率与显存详情。
        </Text>
      )}
    </div>
  );
}
