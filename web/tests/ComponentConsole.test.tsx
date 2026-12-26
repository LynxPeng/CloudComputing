import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { ComponentConsole } from '@/features/cluster/ui/ComponentConsole';
import { jsonResponse, renderWithProviders } from './testUtils';

const redis = {
  id: 'redis', label: 'Redis', namespace: 'traincloud-redis', expected: 'cache-1',
  status: 'ok', actions: ['inspect', 'snapshot', 'failover'], pods: [], values: { votes: 3, aof: 'ok' },
};

test('requires a reason and typed name for failover, sends observed primary and shows audit result', async () => {
  const user = userEvent.setup();
  const history: object[] = [];
  const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
    if (options.method === 'POST') {
      const body = JSON.parse(String(options.body));
      history.push({ ...body, actor_name: 'admin', id: body.request_id, state: 'succeeded', result: '冗余已恢复' });
      return jsonResponse({id: body.request_id}, 202);
    }
    return jsonResponse({ items: [redis], history, active: 0 });
  });
  vi.stubGlobal('fetch', fetcher);
  renderWithProviders(<ComponentConsole />);
  await user.click(await screen.findByText('切换主备'));
  const dialog = within(await screen.findByRole('dialog'));
  const ok = dialog.getByText('确认执行').closest('button')!;
  expect(ok).toBeDisabled();
  await user.type(dialog.getByLabelText('操作原因'), '演练');
  expect(ok).toBeDisabled();
  await user.type(dialog.getByLabelText(/输入 Redis/), 'Redis');
  await user.click(ok);
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('冗余已恢复'));
  expect(history).toMatchObject([{ reason: '演练', expected: 'cache-1', action: 'failover', confirmation: 'Redis' }]);
});

test('stale data does not expose controls or old roles', async () => {
  vi.stubGlobal('fetch', async () => jsonResponse({
    items: [{...redis, status: 'stale', actions: []}], history: [], active: 0,
  }));
  renderWithProviders(<ComponentConsole />);
  expect(await screen.findByText(/采样已过期/)).toBeInTheDocument();
  expect(screen.queryByText('切换主备')).toBeNull();
  expect(screen.queryByText('cache-1')).toBeNull();
});
