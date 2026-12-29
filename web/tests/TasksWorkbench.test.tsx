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
  owner_id: 'me',
  resources: {cpu_cores: 1, memory_mib: 2048, disk_mib: 4096, gpu_resource: null},
  virtual_output: {task_id: 'task-1', format: 'prepared_dataset', version_id: null},
  inputs: {},
  outputs: [],
  input_tasks: {},
};

const sampleExperiments = [
  { id: 'exp-1', name: 'Baseline Queue', started_at: '2026-12-20T09:30:00Z', max_parallelism: 1, revision: 2, owner_id: 'me', created_at: '2026-12-20T09:00:00Z' },
];

describe('TasksWorkbench interaction', () => {
  test('does not refetch a removed draft while the cart is updating', async () => {
    const user = userEvent.setup();
    const task = {...sampleTaskDetail, experiment_id:'exp-1', layer:0, status:'draft'};
    let removed = false;
    let staleRequests = 0;
    vi.spyOn(globalThis,'fetch').mockImplementation(async (input,opts) => {
      const url = String(input);
      if (url.endsWith('/exp-1/tasks/task-1?revision=1') && opts?.method === 'DELETE') {
        removed = true;
        return new Response(null,{status:204});
      }
      if (url.includes('/api/experiments?')) return jsonResponse(sampleExperiments);
      const tasks = removed ? [] : [task];
      if (url.endsWith('/api/experiments/exp-1')) return jsonResponse({...sampleExperiments[0],
        started_at:null, owner_id:'me', revision:removed ? 2 : 1, max_parallelism:1, tasks});
      if (url.includes('/api/tasks?')) return jsonResponse(tasks);
      if (url.endsWith('/api/tasks/task-1')) {
        if (removed) staleRequests++;
        return jsonResponse(task);
      }
      return jsonResponse({policy:{rates:{cpu:1,memory:1,disk:1,gpu:1}}});
    });
    renderWithProviders(<TasksWorkbench isAdmin={false} currentUserId="me" initialExperimentId="exp-1"
      onLaunch={vi.fn()} onOpenAsset={vi.fn()} />);
    await user.click(await screen.findByRole('button',{name:'移除任务'}));
    await user.click(await screen.findByRole('button',{name:/^移\s*除$/}));
    expect(await screen.findByText('该实验队列尚无任务')).toBeVisible();
    expect(staleRequests).toBe(0);
  });

  test('draft cart shows dependencies, lets the owner copy a task and starts the reviewed revision', async () => {
    const tasks = [
      {...sampleTaskDetail, id:'a', status:'draft', experiment_id:'exp-1', layer:0,
        virtual_output:{task_id:'a', format:'prepared_dataset', version_id:null}},
      {...sampleTaskDetail, id:'b', status:'draft', experiment_id:'exp-1', stage:'prepare-model',
        layer:1, position:1, input_tasks:{dataset:'a'},resources:{cpu_cores:3,memory_mib:4096,disk_mib:1024},
        virtual_output:{task_id:'b',format:'model_config',version_id:null}},
    ];
    let started = false;
    const fetchMock = vi.spyOn(globalThis,'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/exp-1/start')) { started = true; return jsonResponse({task_count:2},202); }
      if (url.includes('/api/experiments?') || url.endsWith('/api/experiments')) return jsonResponse(sampleExperiments);
      if (url.endsWith('/api/experiments/exp-1')) return jsonResponse({...sampleExperiments[0],
        started_at:started ? '2026-12-21' : null, owner_id:'me', revision:6, max_parallelism:started ? 2 : 1, tasks});
      if (url.includes('/api/tasks?')) return jsonResponse(tasks);
      return jsonResponse(tasks.find(t => url.endsWith('/tasks/'+t.id)) ?? {});
    });
    const launch = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(<TasksWorkbench isAdmin={false} currentUserId="me" initialExperimentId="exp-1"
      onLaunch={launch} onOpenAsset={vi.fn()} />);
    await user.click(await screen.findByText('依赖图'));
    const graph = screen.getByRole('navigation',{name:'实验队列任务'});
    expect(graph.querySelectorAll('path[data-edge]')).toHaveLength(1);
    await user.click(screen.getByRole('button',{name:'复制任务'}));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({experimentId:'exp-1',inputTasks:{dataset:'a'},
      resources:expect.objectContaining({cpu_cores:3})}));
    await user.click(screen.getByRole('button',{name:/#1.*数据准备/}));
    expect(screen.getByRole('button',{name:'移除任务'})).toBeDisabled();
    const concurrency = screen.getByRole('spinbutton',{name:'并发上限'});
    await user.clear(concurrency);
    await user.type(concurrency,'2');
    expect(started).toBe(false);
    await user.click(screen.getByRole('button',{name:'执行队列'}));
    await waitFor(() => expect(screen.queryByRole('button',{name:'执行队列'})).toBeNull());
    const request = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/start'));
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({revision:6,max_parallelism:2});
    expect(screen.queryByRole('button',{name:'添加任务'})).toBeNull();
  });

  test.each(['waiting','submitted','succeeded'])('follows the next or final stage (%s) until the user selects a task', async (status) => {
    const tasks = [
      {...sampleTaskDetail, id:'first', status:'succeeded', layer:0, experiment_id:'exp-1',
        virtual_output:{task_id:'first',format:'prepared_dataset',version_id:'v1'}},
      {...sampleTaskDetail, id:'last', stage:'evaluate', position:1, status, layer:1, experiment_id:'exp-1',
        input_tasks:{dataset:'first'}, virtual_output:{task_id:'last',format:'report',version_id:null}},
    ];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/experiments?')) return jsonResponse(sampleExperiments);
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
        return jsonResponse({ id: 'exp-new', name: 'Fork Queue', started_at: null, max_parallelism: 1, revision: 0, owner_id: 'me', created_at: '2026-12-20T11:00:00Z' });
      }
      if (url.includes('/api/experiments?')) return jsonResponse(sampleExperiments);
      if (url.endsWith('/api/experiments/exp-new') || url.endsWith('/api/experiments/exp-1')) {
        return jsonResponse({ id: 'exp-new', name: 'Fork Queue', started_at: null, max_parallelism: 1, revision: 0, owner_id: 'me', created_at: '2026-12-20T11:00:00Z', tasks: [] });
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
