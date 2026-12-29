import { stageMeta } from '@/shared/domain/stages';
import {
  shortId,
  SLOT_LABELS,
  STATUS_META,
  type ExperimentDetail,
  type TaskDetail,
  type TaskListItem,
} from '@/shared/domain/types';

export function resolveBlockingUpstream(
  taskDetail: TaskDetail | null,
  expDetail: ExperimentDetail | null,
  allTasks: TaskListItem[],
): string[] {
  if (!taskDetail) return [];
  const expTasks = expDetail?.tasks ?? [];
  const upstream = Object.entries(taskDetail.input_tasks)
    .filter(([slot]) => !taskDetail.inputs[slot])
    .map(([slot, id]) => {
      const task = expTasks.find((t) => t.id === id) ?? allTasks.find((t) => t.id === id);
      const label = SLOT_LABELS[slot] ?? slot;
      return task
        ? label + '：' + stageMeta(task.stage).label + '（' + STATUS_META[task.status].label + '）'
        : label + '：' + shortId(id, 8);
    });

  return upstream;
}
