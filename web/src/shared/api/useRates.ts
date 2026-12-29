import { useQuery } from '@tanstack/react-query';
import type { Rates } from '@/shared/domain/resources';
import { api } from './client';

export function useRates(enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['billing', 'current-rates'],
    queryFn: async ({ signal }) => {
      const bill = await api<{ policy: { rates: Rates } }>('/billing?limit=1', { signal });
      const rates = bill.policy.rates;
      if (![rates.cpu, rates.memory, rates.disk, rates.gpu].every(n => Number.isInteger(n) && n >= 0))
        throw new Error('费率数据不完整');
      return rates;
    },
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}
