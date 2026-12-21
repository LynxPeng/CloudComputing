import { api } from './client';

export async function fetchAllPages<T>(path: string, signal?: AbortSignal, pageSize = 100): Promise<T[]> {
  const result: T[] = [];
  const separator = path.includes('?') ? '&' : '?';
  for (let offset = 0; !signal?.aborted; offset += pageSize) {
    const page = await api<T[]>(`${path}${separator}limit=${pageSize}&offset=${offset}`, { signal });
    result.push(...page);
    if (page.length < pageSize) break;
  }
  return result;
}
