import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post } from '@/shared/api/client';
import { fetchAllPages } from '@/shared/api/pagination';
import {
  type AssetSummary,
  type AssetVersion,
  type CapacityCatalog,
  type ContainerResources,
  type Experiment,
  type ExperimentDetail,
  type Stage,
  type TaskDetail,
} from '@/shared/domain/types';

type TrainingFieldSchema = {
  type?: string;
  enum?: string[];
  anyOf?: TrainingFieldSchema[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
};

type TrainingSchemaContract = {
  schema: { properties: Record<string, TrainingFieldSchema> };
  limits: Record<string, number>;
};

type LauncherCatalog = {
  assets: AssetSummary[];
  experiments: Experiment[];
  versions: AssetVersion[];
};

export const launcherKeys = {
  capacities: ['launcher', 'capacities'] as const,
  catalog: ['launcher', 'catalog'] as const,
  queueTasks: (experimentId: string) => ['launcher', 'queue-tasks', experimentId] as const,
  sourceTask: (taskId: string) => ['launcher', 'source-task', taskId] as const,
  trainingSchema: (stage: string) => ['launcher', 'training-schema', stage] as const,
};

export function useContainerCapacity() {
  return useQuery({
    queryKey: launcherKeys.capacities,
    queryFn: ({ signal }) => api<CapacityCatalog>('/container-capacity', { signal }),
    staleTime: 30_000,
  });
}

export function useTrainingConfigSchema(stage: string, enabled = true) {
  return useQuery({
    queryKey: launcherKeys.trainingSchema(stage),
    enabled,
    queryFn: ({ signal }) => api<TrainingSchemaContract>('/training/config-schema/' + stage, { signal }),
    staleTime: Infinity,
  });
}

export function useLauncherCatalog(enabled = true) {
  return useQuery({
    queryKey: launcherKeys.catalog,
    enabled,
    queryFn: async ({ signal }): Promise<LauncherCatalog> => {
      const [assets, experiments, versions] = await Promise.all([
        fetchAllPages<AssetSummary>('/assets', signal),
        fetchAllPages<Experiment>('/experiments', signal),
        fetchAllPages<AssetVersion>('/asset-versions', signal),
      ]);
      return { assets, experiments, versions };
    },
  });
}

export function useQueueTasks(experimentId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: launcherKeys.queueTasks(experimentId ?? ''),
    enabled: enabled && Boolean(experimentId),
    queryFn: async ({ signal }) => {
      const exp = await api<ExperimentDetail>(`/experiments/${experimentId}`, { signal });
      return exp.started_at ? [] : exp.tasks;
    },
  });
}

export function useSourceTask(taskId: string | undefined) {
  return useQuery({
    queryKey: launcherKeys.sourceTask(taskId ?? ''),
    enabled: Boolean(taskId),
    queryFn: ({ signal }) => api<TaskDetail>('/tasks/' + taskId, { signal }),
  });
}

function refreshQueues(client: ReturnType<typeof useQueryClient>) {
  // A newly added task should be selected on first render when we return to the cart.
  client.removeQueries({queryKey:['tasks','experiment'], type:'inactive'});
  return Promise.all([
    client.invalidateQueries({ queryKey: ['launcher', 'queue-tasks'] }),
    client.invalidateQueries({ queryKey: ['workspace'] }),
    client.invalidateQueries({ queryKey: launcherKeys.catalog }),
    client.invalidateQueries({ queryKey: ['tasks'] }),
  ]);
}

export function useSubmitTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      endpoint,
      payload,
      method = 'POST',
    }: {
      endpoint: string;
      payload: Record<string, unknown>;
      method?: 'POST' | 'PUT';
    }) => api<{ id: string; experiment_id?: string | null; tasks?: { id: string }[] }>(endpoint, { ...post(payload), method }),
    onSuccess: () => refreshQueues(queryClient),
  });
}

export function useCreateExperimentBatch(queue?: Experiment) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      name: string;
      tasks: Array<{
        stage: Stage;
        inputs: Record<string, string | { task_index: number } | { task_id: string }>;
        config: Record<string, unknown>;
        resources: ContainerResources | null;
      }>;
    }) => {
      type Batch = { tasks: { id:string }[] };
      if (!queue) return api<Experiment & Batch>('/experiments', post(payload));
      const result = await api<Batch>(`/experiments/${queue.id}/batch`, post({ tasks:payload.tasks }));
      return { ...queue, ...result };
    },
    onSuccess: () => refreshQueues(queryClient),
  });
}

export async function uploadComposerAsset(
  file: File,
  kind: 'reward' | 'model',
): Promise<
  | { kind: 'reward'; id: string; name: string; functions: string[] }
  | { kind: 'model'; id: string; name: string; bytes: number }
> {
  if (kind === 'reward') {
    const response = await api<{ plugin_id: string; functions: string[] }>(
      '/rewards',
      post({ source: await file.text() }),
    );
    return { kind: 'reward', id: response.plugin_id, name: file.name, functions: response.functions ?? ['reward'] };
  }
  const response = await api<{ asset_id: string; version_id: string; bytes: number }>('/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/gzip' },
    body: file,
  });
  return { kind: 'model', id: response.version_id, name: file.name, bytes: response.bytes ?? file.size };
}
