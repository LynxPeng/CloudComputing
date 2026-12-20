import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Button, Dropdown, Layout, Spin, Typography } from 'antd';
import { DownOutlined, MenuOutlined, LogoutOutlined, PlusOutlined, UserOutlined } from '@ant-design/icons';
import { api, ApiError } from './api';
import { LoginPage } from './components/LoginPage';
import type { Account, AssetKind, AssetVersion, LaunchPreset } from './types';

const WorkspaceHome = lazy(() => import('./components/WorkspaceHome').then((m) => ({ default: m.WorkspaceHome })));
const InfrastructureConsole = lazy(() =>
  import('./components/InfrastructureConsole').then((m) => ({ default: m.InfrastructureConsole })),
);
const AdminConsole = lazy(() => import('./components/AdminConsole').then((m) => ({ default: m.AdminConsole })));
const AssetsView = lazy(() => import('./components/AssetsView').then((m) => ({ default: m.AssetsView })));
const TaskLauncher = lazy(() => import('./components/TaskLauncher').then((m) => ({ default: m.TaskLauncher })));
const TasksWorkbench = lazy(() =>
  import('./components/TasksWorkbench').then((m) => ({ default: m.TasksWorkbench })),
);

const { Header } = Layout;
const { Text } = Typography;

type AppTab = 'home' | 'cluster' | 'admin' | 'models' | 'datasets' | 'tasks' | 'reports';

export function App() {
  const [authState, setAuthState] = useState<'checking' | 'signed-out' | 'signed-in'>('checking');
  const [account, setAccount] = useState<Account | null>(null);
  const [authNotice, setAuthNotice] = useState('');
  const [tab, setTab] = useState<AppTab>('home');
  const [loggingOut, setLoggingOut] = useState(false);

  const [launchPreset, setLaunchPreset] = useState<LaunchPreset | null>(null);
  const [focusAsset, setFocusAsset] = useState<{ kind: AssetKind; assetId: string; versionId?: string } | null>(
    null,
  );
  const [focusTask, setFocusTask] = useState<{ taskId?: string; experimentId?: string; queue?: boolean } | null>(
    null,
  );

  const resetSession = useCallback((message = '') => {
    setAccount(null);
    setAuthState('signed-out');
    setAuthNotice(message);
    setLaunchPreset(null);
    setFocusAsset(null);
    setFocusTask(null);
  }, []);

  useEffect(() => {
    let obsolete = false;
    async function checkSession() {
      try {
        const me = await api<Account>('/auth/me');
        if (obsolete) return;
        setAccount(me);
        setTab(me.role === 'admin' ? 'cluster' : 'home');
        setAuthState('signed-in');
      } catch (cause) {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) {
          setAuthState('signed-out');
        } else {
          setAuthState('signed-out');
          setAuthNotice('暂时无法连接服务，请稍后重试。');
        }
      }
    }
    void checkSession();
    return () => {
      obsolete = true;
    };
  }, []);

  const handleSignedIn = useCallback((signedInAccount: Account) => {
    setAccount(signedInAccount);
    setAuthState('signed-in');
    setAuthNotice('');
    setTab(signedInAccount.role === 'admin' ? 'cluster' : 'home');
    setLaunchPreset(null);
    setFocusAsset(null);
    setFocusTask(null);
  }, []);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch {
      // Clear local session even if server already expired it
    } finally {
      setLoggingOut(false);
      resetSession('您已退出登录。');
    }
  }

  const openAsset = useCallback((kind: AssetKind, assetId: string, versionId?: string) => {
    setLaunchPreset(null);
    setFocusAsset({ kind, assetId, versionId });
    setTab(kind === 'dataset' ? 'datasets' : kind === 'report' ? 'reports' : 'models');
  }, []);

  const openTask = useCallback((taskId: string, experimentId?: string | null) => {
    setLaunchPreset(null);
    setFocusTask({ taskId, experimentId: experimentId ?? undefined });
    setTab('tasks');
  }, []);

  const openLauncher = useCallback((preset: LaunchPreset = { mode: 'task' }, origin?: AssetVersion) => {
    if (origin?.kind) setFocusAsset({ kind: origin.kind, assetId: origin.asset_id, versionId: origin.id });
    setLaunchPreset(preset);
  }, []);

  if (authState === 'checking') {
    return (
      <div className="auth-checking">
        <Spin size="large" />
        <Text type="secondary">正在验证登录状态…</Text>
      </div>
    );
  }

  if (authState !== 'signed-in' || !account) {
    return <LoginPage notice={authNotice} onSignedIn={handleSignedIn} />;
  }

  const isAdmin = account.role === 'admin';

  const navItems: [AppTab, string][] = [
    ['home', '工作台'],
    ['models', '模型与检查点'],
    ['datasets', '数据集'],
    ['tasks', '任务与实验'],
    ['reports', '评估报告'],
  ];
  if (isAdmin) navItems.unshift(['cluster', '集群管理'], ['admin', '账号管理']);

  function navigate(next: AppTab) {
    setLaunchPreset(null);
    if (next === 'tasks') setFocusTask(null);
    setTab(next);
  }

  return (
    <Layout className="app-shell">
      <Header className="console-bar">
        <button className="console-brand" onClick={() => navigate(isAdmin ? 'cluster' : 'home')}>
          <picture>
            <source media="(max-width: 540px)" srcSet="/assets/traincloud-icon.svg" />
            <img src="/assets/traincloud.svg" alt="TrainCloud" height="32" />
          </picture>
        </button>
        <Dropdown
          trigger={['click']}
          menu={{
            items: navItems.map(([key, label]) => ({ key, label })),
            selectedKeys: launchPreset ? [] : [tab],
            selectable: true,
            onClick: ({ key }) => navigate(key as AppTab),
          }}
        >
          <Button type="text" className="nav-trigger" aria-label="打开主导航" icon={<MenuOutlined />}>
            {launchPreset ? '发起任务' : navItems.find(([key]) => key === tab)?.[1]}
          </Button>
        </Dropdown>
        <nav className="console-nav" aria-label="主导航">
          {navItems.map(([key, label]) => (
            <button
              key={key}
              aria-current={!launchPreset && key === tab ? 'page' : undefined}
              onClick={() => navigate(key)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="console-actions">
          {!launchPreset && tab !== 'home' && (
            <Button
              className="nav-launch"
              type="primary"
              aria-label="发起任务"
              icon={<PlusOutlined />}
              onClick={() => openLauncher()}
            >
              发起任务
            </Button>
          )}
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: [
                {
                  key: 'account',
                  disabled: true,
                  label: account.username + (isAdmin ? '（管理员）' : '（普通用户）'),
                },
                { type: 'divider' },
                { key: 'logout', label: '退出登录', icon: <LogoutOutlined />, onClick: handleLogout },
              ],
            }}
          >
            <Button
              className="account-menu"
              type="text"
              icon={<UserOutlined />}
              loading={loggingOut}
              aria-label={account.username + '，账号菜单'}
            >
              <span className="account-name">{account.username}</span>
              <DownOutlined />
            </Button>
          </Dropdown>
        </div>
      </Header>

      <Suspense
        fallback={
          <div className="auth-checking" style={{ minHeight: 'calc(100dvh - var(--bar-height))' }}>
            <Spin size="large" />
          </div>
        }
      >
        {launchPreset ? (
          <main className="admin-shell">
            <TaskLauncher
              isAdmin={isAdmin}
              preset={launchPreset}
              onClose={() => setLaunchPreset(null)}
              onTaskCreated={(taskId, expId) => openTask(taskId, expId)}
              onPipelineCreated={(created) => {
                setLaunchPreset(null);
                setFocusTask({ experimentId: created.id });
                setTab('tasks');
              }}
              onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
            />
          </main>
        ) : isAdmin && tab === 'cluster' ? (
          <InfrastructureConsole onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')} />
        ) : isAdmin && tab === 'admin' ? (
          <main className="admin-shell">
            <AdminConsole
              currentUser={account}
              onOpenWorkbench={() => setTab('home')}
              onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
            />
          </main>
        ) : tab === 'home' ? (
          <WorkspaceHome
            onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
            onLaunch={() => openLauncher({ mode: 'task' })}
            onOpenTask={openTask}
            onOpenAsset={openAsset}
            onNavigate={(next) => {
              if (next === 'queue') {
                setFocusTask({ queue: true });
                setTab('tasks');
              } else navigate(next);
            }}
          />
        ) : tab === 'tasks' ? (
          <TasksWorkbench
            isAdmin={isAdmin}
            showQueue={focusTask?.queue}
            initialTaskId={focusTask?.taskId}
            initialExperimentId={focusTask?.experimentId}
            onLaunch={openLauncher}
            onOpenAsset={openAsset}
            onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
          />
        ) : (
          <AssetsView
            currentUserId={account.id}
            kind={tab === 'datasets' ? 'dataset' : tab === 'reports' ? 'report' : 'model'}
            initialAssetId={
              focusAsset?.kind === (tab === 'datasets' ? 'dataset' : tab === 'reports' ? 'report' : 'model')
                ? focusAsset.assetId
                : undefined
            }
            initialVersionId={
              focusAsset?.kind === (tab === 'datasets' ? 'dataset' : tab === 'reports' ? 'report' : 'model')
                ? focusAsset.versionId
                : undefined
            }
            onSelectAssetCrossKind={openAsset}
            onLaunch={openLauncher}
            onOpenTask={(taskId) => openTask(taskId)}
            onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
          />
        )}
      </Suspense>
    </Layout>
  );
}
