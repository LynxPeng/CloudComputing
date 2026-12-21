import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { AssetsView } from '@/features/assets';
import { jsonResponse, renderWithProviders } from './testUtils';

const sampleAsset = {
  id: 'asset-1',
  owner_id: 'user-1',
  kind: 'dataset',
  name: 'english-corpus',
  created_at: '2026-12-20T08:00:00Z',
  latest_version_id: 'ver-1',
  version_count: 1,
};

const sampleDetail = {
  id: 'asset-1',
  owner_id: 'user-1',
  kind: 'dataset',
  name: 'english-corpus',
  created_at: '2026-12-20T08:00:00Z',
  versions: [
    {
      id: 'ver-1',
      asset_id: 'asset-1',
      version: 1,
      format: 'raw_dataset',
      source_run_id: null,
      source_attempt: null,
      step: null,
      metadata: { bytes: 2048, source_format: 'jsonl' },
      created_at: '2026-12-20T08:00:00Z',
    },
  ],
};

describe('AssetsView interaction', () => {
  test('loads datasets via TanStack Query and supports inline rename', async () => {
    const user = userEvent.setup();
    let currentName = 'english-corpus';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/assets?kind=dataset')) return jsonResponse([{ ...sampleAsset, name: currentName }]);
      if (url.endsWith('/api/assets/asset-1?limit=100')) return jsonResponse({ ...sampleDetail, name: currentName });
      if (url.endsWith('/api/assets/asset-1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        currentName = body.name;
        return jsonResponse({ ...sampleAsset, name: currentName });
      }
      return jsonResponse({ detail: `Unhandled ${url}` }, 404);
    });

    renderWithProviders(
      <AssetsView
        currentUserId="user-1"
        kind="dataset"
        onSelectAssetCrossKind={vi.fn()}
        onLaunch={vi.fn()}
        onOpenTask={vi.fn()}
      />,
    );

    expect(await screen.findByRole('heading', { name: 'english-corpus' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /重命名/ }));
    const input = screen.getByDisplayValue('english-corpus');
    await user.clear(input);
    await user.type(input, 'clean-corpus');
    await user.click(screen.getByRole('button', { name: /保\s*存/ }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/assets/asset-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'clean-corpus' }) }),
      );
    });
    expect(await screen.findByRole('heading', { name: 'clean-corpus' })).toBeInTheDocument();
  });
});
