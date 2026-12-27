import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { TasksWorkbench } from '@/features/tasks';
import { jsonResponse, renderWithProviders } from './testUtils';

const sampleTask = {
  id: 'task-1',
  experiment_id: null,
  position: 0,
  stage: 'prepare-data',
  status: 'running',
  attempt: 1,
  created_at: '2026-12-20T10:00:00Z',
};

const sampleTaskDetail = {
  ...sampleTask,
  config: { seed: 42 },
  inputs: {},
  outputs: [],
  input_tasks: {},
};

const sampleExperiments = [
  { id: 'exp-1', name: 'Baseline Queue', mode: 'queue', created_at: '2026-12-20T09:00:00Z' },
];

describe('TasksWorkbench interaction', () => {
  test.each(['waiting','submitted','succeeded'])('follows the next or final stage (%s) until the user selects a task', async (status) => {
    const tasks = [
      {...sampleTask, id:'first', status:'succeeded'},
      {...sampleTask, id:'last', stage:'evaluate', position:1, status},
    ];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/experiments')) return jsonResponse(sampleExperiments);
      if (url.endsWith('/api/experiments/exp-1')) return jsonResponse({...sampleExperiments[0], tasks});
      if (url.includes('/api/tasks?limit=100')) return jsonResponse(tasks);
      const selected = tasks.find(t => url.endsWith('/api/tasks/' + t.id));
      return selected ? jsonResponse({...sampleTaskDetail, ...selected}) : jsonResponse({}, 404);
    });
    renderWithProviders(<TasksWorkbench isAdmin={false} initialExperimentId="exp-1" onLaunch={vi.fn()} onOpenAsset={vi.fn()} />);
    const queue = await screen.findByRole('navigation', {name:'实验队列任务'});
    expect(queue.querySelector('.selected')).toHaveTextContent('评估与交付');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/tasks/last', expect.anything()));
    await userEvent.setup().click(screen.getByRole('button',{name:/#1.*数据准备/}));
    await waitFor(() => expect(queue.querySelector('.selected')).toHaveTextContent('数据准备'));
  });

  test('renders tasks from TanStack Query, allows canceling a running task, and creates a new experiment queue', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/experiments') && init?.method === 'POST') {
        return jsonResponse({ id: 'exp-new', name: 'Fork Queue', mode: 'queue', created_at: '2026-12-20T11:00:00Z' });
      }
      if (url.endsWith('/api/experiments')) return jsonResponse(sampleExperiments);
      if (url.endsWith('/api/experiments/exp-new') || url.endsWith('/api/experiments/exp-1')) {
        return jsonResponse({ id: 'exp-new', name: 'Fork Queue', mode: 'queue', created_at: '2026-12-20T11:00:00Z', tasks: [] });
      }
      if (url.includes('/api/tasks?limit=100')) return jsonResponse([sampleTask]);
      if (url.endsWith('/api/tasks/task-1')) return jsonResponse(sampleTaskDetail);
      if (url.endsWith('/api/tasks/task-1/cancel') && init?.method === 'POST') return new Response(null, { status: 204 });
      return jsonResponse({ detail: `Unhandled ${url}` }, 404);
    });

    renderWithProviders(<TasksWorkbench isAdmin={false} onLaunch={vi.fn()} onOpenAsset={vi.fn()} />);

    const cancelBtn = await screen.findByRole('button', { name: /取消任务/ });
    await user.click(cancelBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tasks/task-1/cancel',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    await user.click(screen.getByText(/实验队列 \(1\)/));
    await user.click(screen.getByRole('button', { name: /新建实验队列/ }));
    await user.type(screen.getByPlaceholderText('输入实验队列名称…'), 'Fork Queue');
    await user.click(screen.getByRole('button', { name: /创\s*建/ }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/experiments',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'Fork Queue' }) }),
      );
    });
  });
});
