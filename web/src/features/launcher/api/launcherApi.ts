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

type QueueTaskRef = {
  id: string;
  stage: Stage;
  position: number;
  status: string;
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

export function useTrainingConfigSchema(stage: string) {
  return useQuery({
    queryKey: launcherKeys.trainingSchema(stage),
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
    queryFn: async ({ signal }): Promise<QueueTaskRef[]> => {
      const exp = await api<ExperimentDetail>(`/experiments/${experimentId}`, { signal });
      return exp.tasks.map((t, idx) => ({
        id: t.id,
        stage: t.stage,
        position: idx,
        status: t.status,
      }));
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

export function useSubmitTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      endpoint,
      payload,
    }: {
      endpoint: string;
      payload: Record<string, unknown>;
    }) => api<{ id: string; experiment_id?: string | null }>(endpoint, post(payload)),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
        queryClient.invalidateQueries({ queryKey: ['workspace'] }),
      ]),
  });
}

export function useCreateLauncherQueue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api<Experiment>('/experiments', post({ name })),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: launcherKeys.catalog }),
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
      ]),
  });
}

export function useCreateExperimentBatch() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      name: string;
      tasks: Array<{
        stage: Stage;
        inputs: Record<string, string | { task_index: number }>;
        config: Record<string, unknown>;
        resources: ContainerResources | null;
      }>;
    }) => api<Experiment & { tasks: Array<{ id: string; stage: Stage; position: number; status: string }> }>('/experiments', post(payload)),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: launcherKeys.catalog }),
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
        queryClient.invalidateQueries({ queryKey: ['workspace'] }),
      ]),
  });
}

export async function uploadComposerAsset(
  file: File,
  kind: 'dataset' | 'reward' | 'model',
): Promise<
  | { kind: 'reward'; id: string; name: string; functions: string[] }
  | { kind: 'model'; id: string; name: string; bytes: number }
  | { kind: 'dataset'; id: string; name: string; bytes: number; format: string }
> {
  if (kind === 'reward') {
    const response = await api<{ plugin_id: string; functions: string[] }>(
      '/rewards',
      post({ source: await file.text() }),
    );
    return { kind: 'reward', id: response.plugin_id, name: file.name, functions: response.functions ?? ['reward'] };
  }
  if (kind === 'model') {
    const response = await api<{ asset_id: string; version_id: string; bytes: number }>('/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/gzip' },
      body: file,
    });
    return { kind: 'model', id: response.version_id, name: file.name, bytes: response.bytes ?? file.size };
  }
  const isParquet = file.name.toLowerCase().endsWith('.parquet');
  const response = await api<{ asset_id: string; version_id: string; bytes: number; source_format: string }>('/datasets', {
    method: 'POST',
    headers: {
      'Content-Type': isParquet ? 'application/vnd.apache.parquet' : 'application/x-ndjson',
    },
    body: file,
  });
  return {
    kind: 'dataset',
    id: response.version_id,
    name: file.name,
    bytes: response.bytes ?? file.size,
    format: (response.source_format ?? (isParquet ? 'parquet' : 'jsonl')).toUpperCase(),
  };
}
