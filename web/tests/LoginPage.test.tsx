import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LoginPage } from '@/features/auth/ui/LoginPage';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('LoginPage', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    sessionStorage.clear();
  });

  test('shows registration entry only on the user portal', () => {
    const { rerender } = render(<LoginPage portal="user" onSignedIn={vi.fn()} />);
    expect(screen.getByText('大模型训练云工作台')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '注册账号' })).toBeInTheDocument();

    rerender(<LoginPage portal="admin" onSignedIn={vi.fn()} />);
    expect(screen.getByText('管理员登录')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '注册账号' })).not.toBeInTheDocument();
  });

  test('validates required login fields before calling the API', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    render(<LoginPage portal="user" onSignedIn={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText('请输入邮箱')).toBeInTheDocument();
    expect(await screen.findByText('请输入密码')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('submits credentials with portal header and invokes onSignedIn on success', async () => {
    const user = userEvent.setup();
    const onSignedIn = vi.fn();
    const account = { id: 'u-1', username: 'alice', email: 'alice@example.com', role: 'user' as const };
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(account));

    render(<LoginPage portal="user" onSignedIn={onSignedIn} />);
    await user.type(screen.getByPlaceholderText('请输入邮箱地址'), 'alice@example.com');
    await user.type(screen.getByPlaceholderText('请输入密码'), 'correct-password');
    await user.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(account));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/login');
    expect(new Headers(init?.headers).get('X-TrainCloud-Portal')).toBe('user');
    expect(JSON.parse(String(init?.body))).toEqual({
      email: 'alice@example.com',
      password: 'correct-password',
    });
  });

  test('surfaces localized error messages for 401 and admin 403 responses', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/admin');
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ detail: 'Invalid credentials' }, 401))
      .mockResolvedValueOnce(jsonResponse({ detail: 'Forbidden' }, 403));

    render(<LoginPage portal="admin" onSignedIn={vi.fn()} />);
    await user.type(screen.getByPlaceholderText('请输入邮箱地址'), 'admin@example.com');
    await user.type(screen.getByPlaceholderText('请输入密码'), 'wrong-password');
    await user.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByText('邮箱或密码不正确，请核对后重试。')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('请使用管理员账号登录管理端。')).toBeInTheDocument();
  });

  test('confirm-email broadcasts signed-out on the portal-scoped BroadcastChannel', async () => {
    const user = userEvent.setup();
    const channels: Array<{ name: string; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    class SpyBroadcastChannel {
      name: string;
      postMessage = vi.fn();
      close = vi.fn();
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      constructor(name: string) {
        this.name = name;
        channels.push(this);
      }
    }
    vi.stubGlobal('BroadcastChannel', SpyBroadcastChannel);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }));

    render(<LoginPage portal="admin" link={{ mode: 'confirm-email', token: 'tok-123' }} onSignedIn={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '确认更换' }));

    expect(await screen.findByText('登录邮箱已更新，请使用新邮箱登录。')).toBeInTheDocument();
    expect(channels).toHaveLength(1);
    expect(channels[0].name).toBe('traincloud-session-admin');
    expect(channels[0].postMessage).toHaveBeenCalledWith('signed-out');
    expect(channels[0].close).toHaveBeenCalledTimes(1);
  });
});
