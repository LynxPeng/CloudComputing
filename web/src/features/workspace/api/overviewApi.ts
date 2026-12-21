import { useQuery } from '@tanstack/react-query';
import { api } from '@/shared/api/client';
import type { AssetKind, JobState, Stage } from '@/shared/domain/types';

type WorkspaceOverview = {
  assets: Record<AssetKind, number>;
  versions: number;
  experiments: number;
  tasks: Record<JobState | 'total', number>;
  updated_at: string;
  activity: { day: string; submitted: number; succeeded: number }[];
  recent_tasks: {
    id: string;
    stage: Stage;
    status: JobState;
    experiment_id: string | null;
    experiment_name: string | null;
    created_at: string;
  }[];
  recent_assets: {
    id: string;
    kind: AssetKind;
    name: string;
    version_id: string;
    version: number;
    created_at: string;
  }[];
};

export const workspaceKeys = {
  overview: ['workspace', 'overview'] as const,
};

export function useWorkspaceOverview() {
  return useQuery({
    queryKey: workspaceKeys.overview,
    queryFn: ({ signal }) => api<WorkspaceOverview>('/overview', { signal }),
    refetchInterval: 15_000,
  });
}
