import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import Billing from '@/features/billing';
import { jsonResponse, renderWithProviders } from './testUtils';

const account = { id: 'alice', username: 'Alice', role: 'user', email: 'alice@example.org' } as const;
const admin = { ...account, role: 'admin', username: 'Admin', id: 'admin' } as const;
const quota = { max_tasks: 4, cpu_cores: 8, memory_mib: 16384, disk_mib: 32768, gpu_slots: 4 };
const policy = { ...quota, rates: { cpu: 100, memory: 10, disk: 1, gpu: 1000 } };
const bill = {
  ...account, enabled: true, policy, occupied: quota, credits: '56.123456', total: 1,
  cpu_hours: '0.5', memory_gib_hours: '0.5', disk_gib_hours: '1', gpu_slot_hours: '0',
  items: [{ ...quota, stage: 'prepare-data', attempt: 1, run_id: 'run1', status: 'succeeded', seconds: '1800',
    rates: policy.rates, credits: '56.123456', reserved_at: '2026-01-01T00:00:00Z' }],
};

test('personal billing links to the charged task without fetching other tenants', async () => {
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(bill));
  const onTask = vi.fn();
  renderWithProviders(<Billing account={account} onTask={onTask} />);
  await userEvent.click(await screen.findByRole('button', { name: /数据准备/ }));
  expect(onTask).toHaveBeenCalledWith('run1');
  expect(screen.getAllByText('56.123456')).toHaveLength(2);
  expect(screen.queryByText('租户设置')).toBeNull();
  expect(spy.mock.calls.every(([path]) => String(path).startsWith('/api/billing?tenant_id=alice'))).toBe(true);
});

test('admin edits quota and keeps valid zero prices and zero GPU capacity', async () => {
  const user = userEvent.setup();
  let saved: unknown;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url === '/api/admin/users') return jsonResponse([admin, account]);
    if (url === '/api/admin/tenants/alice' && init?.method === 'PUT') {
      saved = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    }
    return jsonResponse(String(url).includes('tenant_id=admin') ? { ...bill, ...admin } : bill);
  });
  renderWithProviders(<Billing account={admin} onTask={vi.fn()} />);
  await screen.findByText('Admin · 累计结算');
  await user.click(screen.getByRole('combobox'));
  await user.click(await screen.findByText('Alice'));
  await screen.findByText('Alice · 累计结算');
  await user.click(screen.getByRole('button', { name: '租户设置' }));
  const fields = await screen.findAllByRole('spinbutton');
  for (const index of [4, 5]) {
    await user.clear(fields[index]);
    await user.type(fields[index], '0');
  }
  await user.click(screen.getByRole('button', { name: '保存设置' }));
  await waitFor(() => expect(saved).toEqual({
    enabled: true, policy: { ...policy, gpu_slots: 0, rates: { ...policy.rates, cpu: 0 } },
  }));
});
