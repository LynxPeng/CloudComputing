import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Dropdown, Layout, Spin, Typography } from 'antd';
import { DownOutlined, LogoutOutlined, MenuOutlined, PlusOutlined, UserOutlined } from '@ant-design/icons';
import { ApiError, subscribeUnauthorized } from '@/shared/api/client';
import { pages, parseMailLink, resolvePage, type AppTab } from '@/shared/domain/portal';
import type { Account, AssetKind, AssetVersion, LaunchPreset } from '@/shared/domain/types';
import { useNavIndicator } from '@/shared/lib/motion';
import { broadcastSessionEvent, subscribeSessionEvents } from '@/shared/lib/sessionChannel';
import { fetchCurrentAccount, LoginPage, logoutAccount, ProfilePage } from '@/features/auth';

const WorkspaceHome = lazy(() => import('@/features/workspace').then((m) => ({ default: m.WorkspaceHome })));
const InfrastructureConsole = lazy(() =>
  import('@/features/cluster').then((m) => ({ default: m.InfrastructureConsole })),
);
const AdminConsole = lazy(() => import('@/features/admin').then((m) => ({ default: m.AdminConsole })));
const Billing = lazy(() => import('@/features/billing'));
const AssetsView = lazy(() => import('@/features/assets').then((m) => ({ default: m.AssetsView })));
const Gallery = lazy(() => import('@/features/gallery/Gallery'));
const GalleryAdmin = lazy(() => import('@/features/gallery/GalleryAdmin'));
const TaskLauncher = lazy(() => import('@/features/launcher').then((m) => ({ default: m.TaskLauncher })));
const TasksWorkbench = lazy(() => import('@/features/tasks').then((m) => ({ default: m.TasksWorkbench })));

const { Header } = Layout;
const { Text } = Typography;

type AuthSession =
  | { status: 'checking' }
  | { status: 'signed-out'; notice: string }
  | { status: 'signed-in'; account: Account };

// Each entry point stays in its own URL namespace for the lifetime of the document.
const initial = resolvePage(window.location.pathname);
const { portal } = initial;
const isAdmin = portal === 'admin';
const navItems = pages[portal].filter((item) => item.tab !== 'profile');

export function App() {
  const queryClient = useQueryClient();
  const [mailLink, setMailLink] = useState(() => parseMailLink(window.location.hash, portal));
  const [session, setSession] = useState<AuthSession>(() =>
    parseMailLink(window.location.hash, portal) ? { status: 'signed-out', notice: '' } : { status: 'checking' },
  );
  const [requestedTab, setTab] = useState<AppTab>(initial.tab);
  const [loggingOut, setLoggingOut] = useState(false);

  const [launchPreset, setLaunchPreset] = useState<LaunchPreset | null>(null);
  const nav = useNavIndicator(launchPreset || session.status !== 'signed-in' ? null : requestedTab);

  // Update the navigation immediately. Keep the previous page mounted until the
  // entire destination (including the lazy task launcher) is ready to render.
  const destination = useMemo(() => ({ tab: requestedTab, preset: launchPreset }), [requestedTab, launchPreset]);
  const current = useDeferredValue(destination);
  const { tab, preset } = current;
  const [focusAsset, setFocusAsset] = useState<{ kind: AssetKind; assetId: string; versionId?: string } | null>(null);
  const [focusTask, setFocusTask] = useState<{ taskId?: string; experimentId?: string; queue?: boolean } | null>(null);

  const selectTab = useCallback((next: AppTab) => {
    const page = pages[portal].find((item) => item.tab === next);
    if (!page) return;
    if (window.location.pathname !== page.path) {
      window.history.pushState(null, '', page.path);
    }
    setTab(next);
  }, []);

  useEffect(() => {
    if (session.status !== 'signed-in') return;
    const pageName = preset ? '发起任务' : pages[portal].find((item) => item.tab === tab)?.label;
    document.title = pageName + ' · ' + (isAdmin ? 'TrainCloud 管理端' : 'TrainCloud 工作台');
  }, [session.status, tab, preset]);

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
  }, [mailLink]);

  const resetSession = useCallback(
    (notice = '') => {
      queryClient.clear();
      setSession({ status: 'signed-out', notice });
      setLaunchPreset(null);
      setFocusAsset(null);
      setFocusTask(null);
    },
    [queryClient],
  );

  // Only tabs in the same portal share a session, and global 401 interception only runs while signed in.
  useEffect(() => {
    if (session.status !== 'signed-in') return;
    const unsubscribeChannel = subscribeSessionEvents(portal, () => window.location.reload());
    const unsubscribe401 = subscribeUnauthorized(() => resetSession('登录会话已失效，请重新登录。'));
    return () => {
      unsubscribeChannel();
      unsubscribe401();
    };
  }, [session.status, resetSession]);

  useEffect(() => {
    if (mailLink) return;
    const controller = new AbortController();
    async function checkSession() {
      try {
        const me = await fetchCurrentAccount(controller.signal);
        if (controller.signal.aborted) return;
        if (me.role !== portal) {
          resetSession('当前账号不适用于此入口，请重新登录。');
          return;
        }
        setSession({ status: 'signed-in', account: me });
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) {
          resetSession();
        } else {
          setSession({ status: 'signed-out', notice: '暂时无法连接服务，请稍后重试。' });
        }
      }
    }
    void checkSession();
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener('pageshow', onPageShow);
    return () => {
      controller.abort();
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [mailLink, resetSession]);

  const handleSignedIn = useCallback((signedInAccount: Account) => {
    setMailLink(undefined);
    broadcastSessionEvent(portal, 'signed-in');
    setSession({ status: 'signed-in', account: signedInAccount });
    setLaunchPreset(null);
    setFocusAsset(null);
    setFocusTask(null);
  }, []);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logoutAccount();
      broadcastSessionEvent(portal, 'signed-out');
    } catch {
      // Clear local session even if server already expired it
    } finally {
      setLoggingOut(false);
      resetSession('您已退出登录。');
    }
  }

  const openAsset = useCallback(
    (kind: AssetKind, assetId: string, versionId?: string) => {
      setLaunchPreset(null);
      setFocusAsset({ kind, assetId, versionId });
      selectTab(kind === 'dataset' ? 'datasets' : kind === 'report' ? 'reports' : 'models');
    },
    [selectTab],
  );

  const openTask = useCallback(
    (taskId: string, experimentId?: string | null) => {
      setLaunchPreset(null);
      setFocusTask({ taskId, experimentId: experimentId ?? undefined });
      selectTab('tasks');
    },
    [selectTab],
  );

  const openLauncher = useCallback((nextPreset: LaunchPreset = { mode: 'task' }, origin?: AssetVersion) => {
    if (origin?.kind) setFocusAsset({ kind: origin.kind, assetId: origin.asset_id, versionId: origin.id });
    setLaunchPreset(nextPreset);
  }, []);

  if (session.status === 'checking') {
    return (
      <div className="auth-checking">
        <Spin size="large" />
        <Text type="secondary">正在验证登录状态…</Text>
      </div>
    );
  }

  if (session.status === 'signed-out') {
    return <LoginPage link={mailLink} portal={portal} notice={session.notice} onSignedIn={handleSignedIn} />;
  }

  const { account } = session;

  function navigate(next: AppTab) {
    setLaunchPreset(null);
    if (next === 'tasks') setFocusTask(null);
    selectTab(next);
  }

  const assetKind: AssetKind = tab === 'datasets' ? 'dataset' : tab === 'reports' ? 'report' : 'model';
  const matchedAssetFocus = focusAsset?.kind === assetKind ? focusAsset : undefined;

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
            selectedKeys: launchPreset ? [] : [requestedTab],
            selectable: true,
            onClick: ({ key }) => navigate(key as AppTab),
          }}
        >
          <Button type="text" className="nav-trigger" aria-label="打开主导航" icon={<MenuOutlined />}>
            {launchPreset ? '发起任务' : pages[portal].find((item) => item.tab === requestedTab)?.label}
          </Button>
        </Dropdown>
        <nav ref={nav} className="console-nav" aria-label="主导航" aria-busy={destination !== current}>
          {navItems.map(({ tab: key, label, path }) => (
            <a
              href={path}
              key={key}
              aria-current={!launchPreset && key === requestedTab ? 'page' : undefined}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                navigate(key);
              }}
            >
              {label}
              <span aria-hidden="true" className="nav-indicator" />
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
                { key: 'logout', label: '退出登录', icon: <LogoutOutlined />, onClick: () => void handleLogout() },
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
        {preset ? (
          <main className="admin-shell">
            <TaskLauncher
              isAdmin={isAdmin}
              preset={preset}
              onClose={() => setLaunchPreset(null)}
              onTaskCreated={(taskId, expId) => openTask(taskId, expId)}
              onPipelineCreated={(created) => {
                setLaunchPreset(null);
                setFocusTask({ experimentId: created.id });
                selectTab('tasks');
              }}
            />
          </main>
        ) : tab === 'profile' ? (
          <ProfilePage
            account={account}
            onUpdate={(updated) => {
              setSession({ status: 'signed-in', account: updated });
              broadcastSessionEvent(portal, 'updated');
            }}
            onSignedOut={(message) => {
              broadcastSessionEvent(portal, 'signed-out');
              resetSession(message);
            }}
          />
        ) : isAdmin && tab === 'cluster' ? (
          <InfrastructureConsole />
        ) : isAdmin && tab === 'admin' ? (
          <main className="admin-shell">
            <AdminConsole currentUser={account} onOpenWorkbench={() => navigate('home')} />
          </main>
        ) : isAdmin && tab === 'galleryAdmin' ? (
          <GalleryAdmin />
        ) : tab === 'architectures' || tab === 'corpora' ? (
          <Gallery key={tab} models={tab === 'architectures'} onLaunch={openLauncher} />
        ) : tab === 'billing' ? (
          <Billing account={account} onTask={(id) => openTask(id)} />
        ) : tab === 'home' ? (
          <WorkspaceHome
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
            key={`${focusTask?.experimentId ?? ''}:${focusTask?.taskId ?? ''}:${focusTask?.queue ? 'q' : ''}`}
            isAdmin={isAdmin}
            currentUserId={account.id}
            showQueue={focusTask?.queue}
            initialTaskId={focusTask?.taskId}
            initialExperimentId={focusTask?.experimentId}
            onLaunch={openLauncher}
            onOpenAsset={openAsset}
          />
        ) : (
          <AssetsView
            key={`${tab}:${matchedAssetFocus?.assetId ?? ''}:${matchedAssetFocus?.versionId ?? ''}`}
            currentUserId={account.id}
            kind={assetKind}
            initialAssetId={matchedAssetFocus?.assetId}
            initialVersionId={matchedAssetFocus?.versionId}
            onSelectAssetCrossKind={openAsset}
            onLaunch={openLauncher}
            onOpenTask={(taskId) => openTask(taskId)}
          />
        )}
      </Suspense>
    </Layout>
  );
}
