import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { CAN_CANCEL, formatDuration, isRecord, stageMeta, type Observations, type Run, type Stage } from '../types';

type ParsedLogLine =
  | { kind: 'event'; event: string; badge: string; tone: 'neutral' | 'active' | 'success' | 'warn' | 'danger'; summary: string; raw: string }
  | { kind: 'text'; text: string; isError: boolean };

function parseLogLines(log: string): ParsedLogLine[] {
  return log.split(/\r?\n/).filter(Boolean).map(line => {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (isRecord(parsed) && typeof parsed.event === 'string') {
          const ev = parsed.event;
          if (ev === 'worker_started') {
            const st = typeof parsed.stage === 'string' ? stageMeta(parsed.stage as Stage).label : String(parsed.stage ?? '');
            return {
              kind: 'event',
              event: ev,
              badge: '作业启动',
              tone: 'active',
              summary: `开始执行「${st}」（第 ${parsed.attempt ?? 1} 次尝试）`,
              raw: line,
            };
          }
          if (ev === 'metric') {
            const parts: string[] = [];
            if (typeof parsed.step === 'number') parts.push(`第 ${parsed.step} 步`);
            if (typeof parsed.loss === 'number') parts.push(`loss ${parsed.loss.toFixed(4)}`);
            if (typeof parsed.eval_loss === 'number') parts.push(`eval_loss ${parsed.eval_loss.toFixed(4)}`);
            if (typeof parsed.reward === 'number') parts.push(`reward ${parsed.reward.toFixed(4)}`);
            if (typeof parsed.grad_norm === 'number') parts.push(`grad_norm ${parsed.grad_norm.toFixed(3)}`);
            if (typeof parsed.elapsed_seconds === 'number') parts.push(`耗时 ${formatDuration(parsed.elapsed_seconds)}`);
            return {
              kind: 'event',
              event: ev,
              badge: '指标上报',
              tone: 'neutral',
              summary: parts.join(' · ') || '已记录训练指标',
              raw: line,
            };
          }
          if (ev === 'result_committed') {
            return {
              kind: 'event',
              event: ev,
              badge: '产物已提交',
              tone: 'success',
              summary: '阶段执行完成，产物与元数据已持久化写入。',
              raw: line,
            };
          }
          if (ev === 'tracking_error') {
            return {
              kind: 'event',
              event: ev,
              badge: '归档警告',
              tone: 'warn',
              summary: `MLflow 归档异常 (${String(parsed.type ?? 'Error')})`,
              raw: line,
            };
          }
          return {
            kind: 'event',
            event: ev,
            badge: ev,
            tone: 'neutral',
            summary: trimmed,
            raw: line,
          };
        }
      } catch {
        // Fall through to plain text
      }
    }
    const isError = /Traceback|Error:|Exception:|RuntimeError|ValueError/i.test(line);
    return { kind: 'text', text: line, isError };
  });
}

export function RunObservations({ run }: { run: Run }) {
  const [data, setData] = useState<Observations>();
  const [error, setError] = useState('');
  const [rawMode, setRawMode] = useState(false);
  const [hideMetrics, setHideMetrics] = useState(false);

  const live = CAN_CANCEL.has(run.status) || run.status === 'canceling';
  const isGrpo = run.stage === 'grpo';
  const expectsSamples = isGrpo && Boolean(run.result?.rollouts);
  const terminalSuccess = run.status === 'succeeded';

  useEffect(() => {
    const request = new AbortController();
    const deadline = Date.now() + 90_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      let waiting = Boolean(run.job_uid);
      try {
        const next = await api<Observations>(`/runs/${run.id}/observations?attempt=${run.attempt}`, {
          signal: request.signal,
        });
        if (!request.signal.aborted) {
          setData(next);
          setError('');
        }
        waiting =
          waiting &&
          (!next.log ||
            (terminalSuccess && !next.log.includes('"event": "result_committed"')) ||
            (expectsSamples && next.rollouts.length === 0));
      } catch (cause) {
        if (!request.signal.aborted) setError(String(cause));
      }
      if (!request.signal.aborted && (live || (waiting && Date.now() < deadline))) {
        timer = setTimeout(refresh, 4000);
      }
    }
    void refresh();
    return () => {
      request.abort();
      if (timer) clearTimeout(timer);
    };
  }, [live, run.id, run.attempt, run.job_uid, terminalSuccess, expectsSamples]);

  const parsedLines = useMemo(() => (data?.log ? parseLogLines(data.log) : []), [data?.log]);
  const visibleLines = useMemo(
    () => (hideMetrics ? parsedLines.filter(line => !(line.kind === 'event' && line.event === 'metric')) : parsedLines),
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
            <h4 className="subpanel-title">GRPO 生成样例与奖励评分（共 {data.rollouts.length} 条）</h4>
          </div>
          <div className="rollout-grid">
            {data.rollouts.map((row, idx) => (
              <article className="rollout-card" key={idx}>
                <div className="rollout-head">
                  <span className="pill pill-active">第 {row.step} 步采样</span>
                  {row.truncated && <span className="pill pill-warn">文本已截断</span>}
                  <div className="rollout-rewards">
                    {Object.entries(row.rewards).map(([name, score]) => (
                      <span key={name} className="pill pill-success">
                        {name}: <strong className="mono">{Number(score).toFixed(3)}</strong>
                      </span>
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
                  <input type="checkbox" checked={hideMetrics} onChange={e => setHideMetrics(e.target.checked)} />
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

        {data && !data.log && (
          <p className="muted">{live ? '等待作业容器启动并写入日志…' : '暂无日志'}</p>
        )}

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
