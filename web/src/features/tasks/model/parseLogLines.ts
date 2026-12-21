import { stageMeta } from '@/shared/domain/stages';
import { formatDuration, isRecord, type Stage } from '@/shared/domain/types';

type ParsedLogLine =
  | {
      kind: 'event';
      event: string;
      badge: string;
      tone: 'neutral' | 'active' | 'success' | 'warn' | 'danger';
      summary: string;
      raw: string;
    }
  | { kind: 'text'; text: string; isError: boolean };

export function parseLogLines(log: string): ParsedLogLine[] {
  return log
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (isRecord(parsed) && typeof parsed.event === 'string') {
            const ev = parsed.event;
            if (ev === 'worker_started') {
              const st =
                typeof parsed.stage === 'string' ? stageMeta(parsed.stage as Stage).label : String(parsed.stage ?? '');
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
