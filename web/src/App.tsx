import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Button, Dropdown, Layout, Spin, Typography } from 'antd';
import { DownOutlined, MenuOutlined, LogoutOutlined, PlusOutlined, UserOutlined } from '@ant-design/icons';
import { api, ApiError } from './api';
import { pages, parseMailLink, resolvePage, type AppTab } from './portal';
import { ProfilePage } from './components/ProfilePage';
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

// Each entry point stays in its own URL namespace for the lifetime of the document.
const initial = resolvePage(window.location.pathname);
const { portal } = initial;
const isAdmin = portal === 'admin';
const navItems = pages[portal].filter(item => item.tab !== 'profile');
const sessionEvents = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('traincloud-session');

export function App() {
  const [mailLink, setMailLink] = useState(() => parseMailLink(window.location.hash, portal));
  const [authState, setAuthState] = useState<'checking' | 'signed-out' | 'signed-in'>('checking');
  const [account, setAccount] = useState<Account | null>(null);
  const [authNotice, setAuthNotice] = useState('');
  const [tab, setTab] = useState<AppTab>(initial.tab);
  const [loggingOut, setLoggingOut] = useState(false);

  const [launchPreset, setLaunchPreset] = useState<LaunchPreset | null>(null);
  const [focusAsset, setFocusAsset] = useState<{ kind: AssetKind; assetId: string; versionId?: string } | null>(
    null,
  );
  const [focusTask, setFocusTask] = useState<{ taskId?: string; experimentId?: string; queue?: boolean } | null>(
    null,
  );

  const selectTab = useCallback((next: AppTab) => {
    const page = pages[portal].find(item => item.tab === next);
    if (!page) return;
    if (window.location.pathname !== page.path) {
      window.history.pushState(null, '', page.path);
    }
    setTab(next);
  }, []);

  useEffect(() => {
    if (authState !== 'signed-in') return;
    const pageName = launchPreset ? '发起任务' : pages[portal].find(item => item.tab === tab)?.label;
    document.title = pageName + ' · ' + (isAdmin ? 'TrainCloud 管理端' : 'TrainCloud 工作台');
  }, [authState, tab, launchPreset]);

  useEffect(() => {
    if (mailLink) window.history.replaceState(null, '', initial.path);
    if (initial.path !== window.location.pathname) {
      window.history.replaceState(null, '', initial.path + window.location.search + window.location.hash);
    }
    function restoreTab() {
      const page = resolvePage(window.location.pathname);
      if (page.portal !== portal) {
        window.location.reload();
        return;
      }
      setTab(page.tab);
      setLaunchPreset(null);
      setFocusAsset(null);
      setFocusTask(null);
    }
    // Pasting a mail link into an open login tab may only change the fragment.
    function openMailLink() {
      if (parseMailLink(window.location.hash, portal)) window.location.reload();
    }
    window.addEventListener('hashchange', openMailLink);
    window.addEventListener('popstate', restoreTab);
    return () => {
      window.removeEventListener('hashchange', openMailLink);
      window.removeEventListener('popstate', restoreTab);
    };
  }, []);

  const resetSession = useCallback((message = '') => {
    setAccount(null);
    setAuthState('signed-out');
    setAuthNotice(message);
    setLaunchPreset(null);
    setFocusAsset(null);
    setFocusTask(null);
  }, []);

  // Both portals share a cookie. Never leave the previous account's data on screen.
  useEffect(() => {
    if (!sessionEvents || authState !== 'signed-in') return;
    const recheck = () => window.location.reload();
    sessionEvents.addEventListener('message', recheck);
    return () => sessionEvents.removeEventListener('message', recheck);
  }, [authState]);

  useEffect(() => {
    let obsolete = false;
    async function checkSession() {
      try {
        const me = await api<Account>('/auth/me');
        if (obsolete) return;
        if (me.role !== portal) {
          resetSession('当前账号不适用于此入口，请重新登录。');
          return;
        }
        setAccount(me);
        setAuthState('signed-in');
      } catch (cause) {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) {
          resetSession(cause.message === 'Session belongs to another portal'
            ? '当前会话属于另一个入口，登录后将切换账号。'
            : '');
        } else {
          setAuthState('signed-out');
          setAuthNotice('暂时无法连接服务，请稍后重试。');
        }
      }
    }
    if (mailLink) resetSession();
    else void checkSession();
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener('pageshow', onPageShow);
    return () => {
      obsolete = true;
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [resetSession]);

  const handleSignedIn = useCallback((signedInAccount: Account) => {
    setMailLink(undefined);
    sessionEvents?.postMessage('signed-in');
    setAccount(signedInAccount);
    setAuthState('signed-in');
    setAuthNotice('');
    setLaunchPreset(null);
    setFocusAsset(null);
    setFocusTask(null);
  }, []);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await api('/auth/logout', { method: 'POST' });
      sessionEvents?.postMessage('signed-out');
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
    selectTab(kind === 'dataset' ? 'datasets' : kind === 'report' ? 'reports' : 'models');
  }, [selectTab]);

  const openTask = useCallback((taskId: string, experimentId?: string | null) => {
    setLaunchPreset(null);
    setFocusTask({ taskId, experimentId: experimentId ?? undefined });
    selectTab('tasks');
  }, [selectTab]);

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
    return <LoginPage link={mailLink} portal={portal} notice={authNotice} onSignedIn={handleSignedIn} />;
  }

  function navigate(next: AppTab) {
    setLaunchPreset(null);
    if (next === 'tasks') setFocusTask(null);
    selectTab(next);
  }

  return (
    <Layout className="app-shell">
      <Header className="console-bar">
        <button className="console-brand" onClick={() => navigate(navItems[0].tab)}>
          <picture>
            <source media="(max-width: 540px)" srcSet="/assets/traincloud-icon.svg" />
            <img src="/assets/traincloud.svg" alt="TrainCloud" height="32" />
          </picture>
        </button>
        <Dropdown
          trigger={['click']}
          menu={{
            items: navItems.map(({ tab: key, label }) => ({ key, label })),
            selectedKeys: launchPreset ? [] : [tab],
            selectable: true,
            onClick: ({ key }) => navigate(key as AppTab),
          }}
        >
          <Button type="text" className="nav-trigger" aria-label="打开主导航" icon={<MenuOutlined />}>
            {launchPreset ? '发起任务' : pages[portal].find(item => item.tab === tab)?.label}
          </Button>
        </Dropdown>
        <nav className="console-nav" aria-label="主导航">
          {navItems.map(({ tab: key, label, path }) => (
            <a
              href={path}
              key={key}
              aria-current={!launchPreset && key === tab ? 'page' : undefined}
              onClick={event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                navigate(key);
              }}
            >
              {label}
            </a>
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
                { key: 'profile', label: '个人资料', icon: <UserOutlined />, onClick: () => navigate('profile') },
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
                selectTab('tasks');
              }}
              onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
            />
          </main>
        ) : tab === 'profile' ? (
          <ProfilePage account={account} onUpdate={updated => {
            setAccount(updated);
            sessionEvents?.postMessage('updated');
          }} onSignedOut={message => {
            sessionEvents?.postMessage('signed-out');
            resetSession(message);
          }} />
        ) : isAdmin && tab === 'cluster' ? (
          <InfrastructureConsole onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')} />
        ) : isAdmin && tab === 'admin' ? (
          <main className="admin-shell">
            <AdminConsole
              currentUser={account}
              onOpenWorkbench={() => navigate('home')}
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
                selectTab('tasks');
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
