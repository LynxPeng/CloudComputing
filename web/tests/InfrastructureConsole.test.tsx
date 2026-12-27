import { screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { InfrastructureConsole } from '@/features/cluster/ui/InfrastructureConsole';
import { jsonResponse, renderWithProviders } from './testUtils';

test('the CPU total and the usage meter agree on fractional Kubernetes capacity', async () => {
  const nodes = [2, 1.65, 3.65].map((cpu_capacity, index) => ({
    name: `node-${index}`, cpu_capacity, cpu_used: 0.25, memory_capacity: 1024, memory_used: 512,
    ready: true, gpu: {}, devices: [], addresses: [],
  }));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({
    status: 'ok', sources: { nodes: 'ok', node_metrics: 'ok' }, updated_at: '2026-12-01T00:00:00Z',
    nodes, pods: [], workloads: [], network: [], volumes: [], virtual_machines: [], events: [],
  }));
  renderWithProviders(<InfrastructureConsole />);
  const title = await screen.findByText('CPU 容量');
  expect(title.parentElement).toHaveTextContent('7.3 核');
  expect(screen.getByText('0.75 核 / 7.3 核')).toBeVisible();
});
