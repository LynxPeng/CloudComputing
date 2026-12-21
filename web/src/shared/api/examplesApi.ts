import { useQuery } from '@tanstack/react-query';
import { api } from './client';
import type { ExampleVersion, OfficialExample } from '../domain/officialExamples';

export const examplesKeys = {
  all: ['examples'] as const,
};

export function useOfficialExamples(enabled = true) {
  return useQuery({
    queryKey: examplesKeys.all,
    queryFn: () => api<OfficialExample[]>('/examples'),
    enabled,
    staleTime: 60_000,
  });
}

export function registerExample(item: OfficialExample) {
  return api<ExampleVersion>(`/examples/${encodeURIComponent(item.id)}/use?revision=${encodeURIComponent(item.revision)}`, {
    method: 'POST',
  });
}
