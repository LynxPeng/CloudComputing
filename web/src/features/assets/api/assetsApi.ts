import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, patch, post } from '@/shared/api/client';
import { fetchAllPages } from '@/shared/api/pagination';
import type {
  AssetDetail,
  AssetKind,
  AssetSummary,
  AssetVersion,
  AssetVersionDetail,
} from '@/shared/domain/types';
import type { ModelTreeData } from '../model/modelTree';

export const assetKeys = {
  all: ['assets'] as const,
  lists: () => [...assetKeys.all, 'list'] as const,
  list: (kind: AssetKind) => [...assetKeys.lists(), kind] as const,
  details: () => [...assetKeys.all, 'detail'] as const,
  detail: (assetId: string, focusId?: string) => [...assetKeys.details(), assetId, focusId ?? ''] as const,
  versionDetail: (versionId: string) => [...assetKeys.all, 'version', versionId] as const,
  lineages: () => [...assetKeys.all, 'lineage'] as const,
  lineage: (versionId?: string, initialAssetId?: string) =>
    [...assetKeys.lineages(), versionId ?? '', initialAssetId ?? ''] as const,
};

export function useAssetsList(kind: AssetKind, enabled = true) {
  return useQuery({
    queryKey: assetKeys.list(kind),
    queryFn: ({ signal }) => fetchAllPages<AssetSummary>(`/assets?kind=${kind}`, signal),
    enabled,
  });
}

export function useAssetDetail(assetId: string | undefined, focusId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: assetKeys.detail(assetId ?? '', focusId),
    enabled: enabled && Boolean(assetId),
    placeholderData: assetId ? keepPreviousData : undefined,
    queryFn: async ({ signal }) => {
      const data = await api<AssetDetail>(`/assets/${assetId}?limit=100`, { signal });
      if (focusId && !data.versions.some((v) => v.id === focusId)) {
        const target = await api<AssetVersion>(`/asset-versions/${focusId}`, { signal });
        if (target.asset_id === assetId) {
          return { ...data, versions: [target, ...data.versions] };
        }
      }
      return data;
    },
  });
}

export function usePrefetchAssetDetail() {
  const queryClient = useQueryClient();
  return (assetId: string) => {
    void queryClient.prefetchQuery({
      queryKey: assetKeys.detail(assetId, undefined),
      queryFn: ({ signal }) => api<AssetDetail>(`/assets/${assetId}?limit=100`, { signal }),
      staleTime: 15_000,
    });
  };
}

export function useAssetVersionDetail(versionId: string) {
  return useQuery({
    queryKey: assetKeys.versionDetail(versionId),
    queryFn: ({ signal }) => api<AssetVersionDetail>(`/asset-versions/${versionId}`, { signal }),
  });
}

export function useModelLineage(targetVersionId: string | undefined, initialAssetId: string | undefined) {
  return useQuery({
    queryKey: assetKeys.lineage(targetVersionId, initialAssetId),
    placeholderData: keepPreviousData,
    refetchInterval: 20_000,
    queryFn: async ({ signal }) => {
      let pinned = targetVersionId;
      if (!pinned && initialAssetId) {
        const asset = await api<AssetDetail>(`/assets/${initialAssetId}?limit=1`, { signal });
        pinned = asset.versions[0]?.id;
      }
      const data = await api<ModelTreeData>('/model-lineage' + (pinned ? `?version_id=${pinned}` : ''), { signal });
      const family = data.families.find((f) => f.root_id === data.root_id);
      return { data, resolvedFocus: pinned ?? family?.latest_id };
    },
  });
}

export function useRenameAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ assetId, name }: { assetId: string; name: string }) =>
      api<AssetSummary>(`/assets/${assetId}`, patch({ name })),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: assetKeys.lists() }),
        queryClient.invalidateQueries({ queryKey: assetKeys.details() }),
        queryClient.invalidateQueries({ queryKey: assetKeys.lineages() }),
      ]),
  });
}

export function useUploadAsset() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      file,
      name,
      collectionId,
    }: {
      file: File;
      name?: string;
      collectionId?: string;
    }) => {
      const params = new URLSearchParams();
      if (collectionId) {
        params.set('collection_id', collectionId);
      } else if (name?.trim()) {
        params.set('name', name.trim());
      } else {
        params.set('name', file.name.replace(/\.(jsonl|ndjson|parquet|tar\.gz|tgz)$/i, '').slice(0, 128));
      }
      const queryStr = params.toString() ? `?${params.toString()}` : '';
      return api<{ asset_id: string; version_id: string }>(`/models${queryStr}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/gzip' },
        body: file,
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: assetKeys.all }),
  });
}

export function usePromoteCheckpoint() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ versionId, name }: { versionId: string; name?: string }) => {
      const payload = name?.trim() ? { name: name.trim() } : {};
      return api<AssetVersion>(`/asset-versions/${versionId}/promote`, post(payload));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: assetKeys.all }),
  });
}
