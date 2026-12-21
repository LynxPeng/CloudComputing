import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, post } from '@/shared/api/client';
import type { Account, AdminUserRow } from '@/shared/domain/types';

const adminKeys = {
  users: ['admin', 'users'] as const,
};

export function useAdminUsers() {
  return useQuery({
    queryKey: adminKeys.users,
    queryFn: ({ signal }) => api<AdminUserRow[]>('/admin/users', { signal }),
  });
}

export function useCreateAdminUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: { username: string; email: string; password: string }) =>
      api<Account>('/admin/users', post(payload)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: adminKeys.users }),
  });
}
