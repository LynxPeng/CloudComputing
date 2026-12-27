import { useMemo, useState } from 'react';
import { isLiveJobState, type Run } from '@/shared/domain/types';
import { useRunObservations } from '../api/tasksApi';
import type { LiveData } from '../api/useTaskStream';
import { parseLogLines } from '../model/parseLogLines';

function RewardScore({ name, score }: { name: string; score: number }) {
  const exact = /^exact_match_(\d+)$/.exec(name);
  const binary = exact && (score === 0 || score === 1);
  const label = binary ? `精确匹配 #${exact[1]} · ${score === 1 ? '命中' : '未命中'}` : name;
  return (
    <span className={binary && score === 1 ? 'pill pill-success' : 'pill pill-neutral'} title={name}>
      {label} <strong className="mono">{score.toFixed(3)}</strong>
    </span>
  );
}

export function RunObservations({ run, stream }: { run: Run; stream?: LiveData }) {
  const [deadline] = useState(() => Date.now() + 90_000);
  const [rawMode, setRawMode] = useState(false);
  const [hideMetrics, setHideMetrics] = useState(false);

  const live = isLiveJobState(run.status);
  const isGrpo = run.stage === 'grpo';
  const streaming = live && stream?.fresh && !!stream.log;
  const { data: history, error: errObj } = useRunObservations(run, deadline, !!streaming && !isGrpo);
  const data = streaming
    ? { log: stream.log, log_truncated: stream.truncated, rollouts: history?.rollouts ?? [] }
    : history;
  const error = errObj ? String(errObj) : '';

  const rawLog = data?.log;
  const parsedLines = useMemo(() => (rawLog ? parseLogLines(rawLog) : []), [rawLog]);
  const visibleLines = useMemo(
    () => (hideMetrics ? parsedLines.filter((line) => !(line.kind === 'event' && line.event === 'metric')) : parsedLines),
    [parsedLines, hideMetrics],
  );

  return (
    <div className="result-stack">
      {error && (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      )}

      {isGrpo && data && data.rollouts.length > 0 && (
        <div className="subpanel">
          <div className="subpanel-head">
            <h4 className="subpanel-title">GRPO 生成样例与奖励评分（已记录 {data.rollouts.length} 条）</h4>
          </div>
          <div className="rollout-grid">
            {data.rollouts.map((row, idx) => (
              <article className="rollout-card" key={idx}>
                <div className="rollout-head">
                  <span className="pill pill-active">{row.step === 0 ? '首次更新前采样' : `完成 ${row.step} 步后采样`}</span>
                  {row.truncated && <span className="pill pill-warn">文本已截断</span>}
                  <div className="rollout-rewards">
                    {Object.entries(row.rewards).map(([name, score]) => (
                      <RewardScore key={name} name={name} score={score} />
                    ))}
                  </div>
                </div>
                <div className="rollout-columns">
                  <div className="rollout-box">
                    <span className="rollout-box-label">输入提示 (Prompt)</span>
                    <div className="rollout-text">{row.prompt}</div>
                  </div>
                  <div className="rollout-box">
                    <span className="rollout-box-label">模型生成 (Completion)</span>
                    <div className="rollout-text">{row.completion || <em className="muted">（空输出）</em>}</div>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      <div className="subpanel">
        <div className="subpanel-head">
          <div>
            <h4 className="subpanel-title">作业运行日志</h4>
            {data?.log_truncated && <span className="muted text-xs">日志较长，当前显示末尾约 64 KiB</span>}
          </div>
          {data?.log && (
            <div className="log-controls">
              {!rawMode && (
                <label className="checkbox-inline">
                  <input type="checkbox" checked={hideMetrics} onChange={(e) => setHideMetrics(e.target.checked)} />
                  隐藏逐步指标
                </label>
              )}
              <div className="segmented">
                <button type="button" className={!rawMode ? 'active' : ''} onClick={() => setRawMode(false)}>
                  结构化视图
                </button>
                <button type="button" className={rawMode ? 'active' : ''} onClick={() => setRawMode(true)}>
                  原始文本
                </button>
              </div>
            </div>
          )}
        </div>

        {!data && !error && <p className="muted">正在读取作业记录…</p>}

        {data && !data.log && <p className="muted">{live ? '等待作业容器启动并写入日志…' : '暂无日志'}</p>}

        {data?.log &&
          (rawMode ? (
            <pre className="code-block log-pre" aria-label="作业原始日志">
              {data.log}
            </pre>
          ) : (
            <div className="log-stream" aria-label="结构化作业日志">
              {visibleLines.length === 0 ? (
                <p className="muted">无匹配日志</p>
              ) : (
                visibleLines.map((line, idx) =>
                  line.kind === 'event' ? (
                    <div className="log-row log-row-event" key={idx}>
                      <span className={`pill pill-${line.tone}`}>{line.badge}</span>
                      <span className="log-summary">{line.summary}</span>
                    </div>
                  ) : (
                    <div className={`log-row log-row-text ${line.isError ? 'log-row-error' : ''}`} key={idx}>
                      <span className="mono">{line.text}</span>
                    </div>
                  ),
                )
              )}
            </div>
          ))}
      </div>
    </div>
  );
}
