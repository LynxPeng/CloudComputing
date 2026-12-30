import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchAllPages } from '@/shared/api/pagination';
import { api, post } from '@/shared/api/client';
import {
  isLiveJobState,
  type Experiment,
  type ExperimentDetail,
  type MetricSeriesResponse,
  type Observations,
  type Run,
  type TaskDetail,
  type TaskListItem,
} from '@/shared/domain/types';

export const taskKeys = {
  all: ['tasks'] as const,
  experiments: () => [...taskKeys.all, 'experiments'] as const,
  experiment: (id: string) => [...taskKeys.all, 'experiment', id] as const,
  list: () => [...taskKeys.all, 'list'] as const,
  detail: (id: string) => [...taskKeys.all, 'detail', id] as const,
  metricSeries: (id: string, attempt: number) => [...taskKeys.all, 'metric-series', id, attempt] as const,
  execution: (id: string, attempt: number, importing: boolean) =>
    [...taskKeys.all, 'execution', id, attempt, importing ? 'import' : 'train'] as const,
  observations: (id: string, attempt: number) => [...taskKeys.all, 'observations', id, attempt] as const,
};

export function useExperimentsList() {
  return useQuery({
    queryKey: taskKeys.experiments(),
    queryFn: ({ signal }) => fetchAllPages<Experiment>('/experiments', signal),
    refetchInterval: 4_000,
  });
}

export function useTasksList() {
  return useQuery({
    queryKey: taskKeys.list(),
    queryFn: ({ signal }) => api<TaskListItem[]>('/tasks?limit=100', { signal }),
    refetchInterval: 4_000,
  });
}

export function useExperimentDetail(experimentId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: taskKeys.experiment(experimentId ?? ''),
    enabled: enabled && Boolean(experimentId),
    placeholderData: experimentId ? keepPreviousData : undefined,
    queryFn: ({ signal }) => api<ExperimentDetail>(`/experiments/${experimentId}`, { signal }),
    refetchInterval: (query) => {
      const tasks = query.state.data?.tasks;
      if (!tasks) return 2_500;
      if (!query.state.data?.started_at) return 10_000;
      return tasks.some((t) => isLiveJobState(t.status)) ? 2_500 : false;
    },
  });
}

export function useTaskDetail(taskId: string | undefined, draftRevision?: number) {
  return useQuery({
    queryKey: [...taskKeys.detail(taskId ?? ''), draftRevision],
    enabled: Boolean(taskId),
    placeholderData: taskId ? keepPreviousData : undefined,
    queryFn: ({ signal }) => api<TaskDetail>(`/tasks/${taskId}`, { signal }),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status === 'draft') return 10_000;
      return !status || isLiveJobState(status) ? 2_500 : false;
    },
  });
}

export function usePrefetchWorkbenchItem() {
  const queryClient = useQueryClient();
  return {
    prefetchTask(taskId: string) {
      void queryClient.prefetchQuery({
        queryKey: [...taskKeys.detail(taskId), undefined],
        queryFn: ({ signal }) => api<TaskDetail>(`/tasks/${taskId}`, { signal }),
        staleTime: 15_000,
      });
    },
    prefetchExperiment(experimentId: string) {
      void queryClient.prefetchQuery({
        queryKey: taskKeys.experiment(experimentId),
        queryFn: ({ signal }) => api<ExperimentDetail>(`/experiments/${experimentId}`, { signal }),
        staleTime: 15_000,
      });
    },
  };
}

export function useTaskMetricSeries(taskId: string | undefined, attempt: number, live: boolean) {
  return useQuery({
    queryKey: taskKeys.metricSeries(taskId ?? '', attempt),
    enabled: Boolean(taskId),
    queryFn: ({ signal }) =>
      api<MetricSeriesResponse>(`/tasks/${taskId}/metrics/series?attempt=${attempt}&max_points=600`, { signal }),
    refetchInterval: live ? 2_500 : false,
  });
}

export function useTaskExecutionDetails(run: TaskDetail) {
  const importing = run.stage.startsWith('import-');
  return useQuery({
    queryKey: taskKeys.execution(run.id, run.attempt, importing),
    queryFn: async ({ signal }) => {
      const response = await api<Record<string, Record<string, unknown> | null>>(
        importing ? '/imports/' + run.id : '/tasks/' + run.id + '/training-config',
        { signal },
      );
      return response[importing ? 'progress' : 'effective'] ?? null;
    },
    refetchInterval: isLiveJobState(run.status) ? 2_500 : false,
  });
}

export function useRunObservations(run: Run, deadline: number, streaming = false) {
  const live = isLiveJobState(run.status);
  const terminalSuccess = run.status === 'succeeded';
  const expectsSamples = run.stage === 'grpo' && Boolean(run.result?.rollouts);

  return useQuery({
    queryKey: taskKeys.observations(run.id, run.attempt),
    queryFn: ({ signal }) => api<Observations>(`/tasks/${run.id}/observations?attempt=${run.attempt}`, { signal }),
    refetchInterval: (query) => {
      if (live) return streaming ? false : 4_000;
      if (!run.job_uid || Date.now() >= deadline) return false;
      const next = query.state.data;
      if (!next) return 4_000;
      const waiting =
        !next.log ||
        (terminalSuccess && !next.log.includes('"event": "result_committed"')) ||
        (expectsSamples && next.rollouts.length === 0);
      return waiting ? 4_000 : false;
    },
  });
}

export function useCreateExperimentQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api<Experiment>('/experiments', post({ name })),
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: taskKeys.experiments() }),
      queryClient.invalidateQueries({ queryKey: ['launcher', 'catalog'] }),
    ]),
  });
}

export function useQueueAction(queue: Experiment) {
  const client = useQueryClient();
  const path = '/experiments/' + queue.id;
  return useMutation({
    mutationFn: (action: { start: number } | { remove: string }) =>
      'start' in action
        ? api(path + '/start', post({ max_parallelism: action.start, revision: queue.revision }))
        : api(`${path}/tasks/${action.remove}?revision=${queue.revision}`, { method:'DELETE' }),
    onSettled: (_data, _error, action) => Promise.all([
      // The selected task may have just been deleted. Let the new selection load its own details.
      client.invalidateQueries({queryKey: taskKeys.experiment(queue.id)}),
      client.invalidateQueries({queryKey: taskKeys.experiments()}),
      client.invalidateQueries({queryKey: taskKeys.list()}),
      client.invalidateQueries({queryKey: ['tasks','detail'], refetchType: 'remove' in action ? 'none' : 'active'}),
      client.invalidateQueries({queryKey: ['workspace']}),
      client.invalidateQueries({queryKey: ['launcher']}),
    ]),
  });
}

export function useTaskAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, action }: { taskId: string; action: string }) =>
      api<void>(`/tasks/${taskId}/${action}`, { method: 'POST' }),
    onSuccess: (_data, { taskId }) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: taskKeys.detail(taskId) }),
        queryClient.invalidateQueries({ queryKey: taskKeys.list() }),
        queryClient.invalidateQueries({ queryKey: ['tasks','experiment'] }),
        queryClient.invalidateQueries({ queryKey: taskKeys.experiments() }),
      ]),
  });
}
