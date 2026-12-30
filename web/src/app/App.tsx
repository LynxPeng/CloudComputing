import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Spin } from 'antd';
import { ApiError, subscribeUnauthorized } from '@/shared/api/client';
import { pages, parseMailLink, resolvePage, type AppTab } from '@/shared/domain/portal';
import type { Account, AssetKind, AssetVersion, LaunchPreset } from '@/shared/domain/types';
import { broadcastSessionEvent, subscribeSessionEvents } from '@/shared/lib/sessionChannel';
import { fetchCurrentAccount, LoginPage, logoutAccount, ProfilePage } from '@/features/auth';

const loadConsoleLayout = () => import('./ConsoleLayout');
const loadWorkspaceHome = () => import('@/features/workspace').then((m) => ({ default: m.WorkspaceHome }));
const loadInfrastructureConsole = () =>
  import('@/features/cluster').then((m) => ({ default: m.InfrastructureConsole }));
const loadAdminConsole = () => import('@/features/admin').then((m) => ({ default: m.AdminConsole }));
const loadBilling = () => import('@/features/billing');
const loadAssetsView = () => import('@/features/assets').then((m) => ({ default: m.AssetsView }));
const loadGallery = () => import('@/features/gallery/Gallery');
const loadGalleryAdmin = () => import('@/features/gallery/GalleryAdmin');
const loadTaskLauncher = () => import('@/features/launcher').then((m) => ({ default: m.TaskLauncher }));
const loadTasksWorkbench = () => import('@/features/tasks').then((m) => ({ default: m.TasksWorkbench }));

const ConsoleLayout = lazy(loadConsoleLayout);
const WorkspaceHome = lazy(loadWorkspaceHome);
const InfrastructureConsole = lazy(loadInfrastructureConsole);
const AdminConsole = lazy(loadAdminConsole);
const Billing = lazy(loadBilling);
const AssetsView = lazy(loadAssetsView);
const Gallery = lazy(loadGallery);
const GalleryAdmin = lazy(loadGalleryAdmin);
const TaskLauncher = lazy(loadTaskLauncher);
const TasksWorkbench = lazy(loadTasksWorkbench);

const prefetched = new Set<string>();
function warmChunk(key: string, loader: () => Promise<unknown>) {
  if (prefetched.has(key)) return;
  prefetched.add(key);
  void loader().catch(() => {
    prefetched.delete(key);
  });
}

function prefetchTabChunk(tab: AppTab) {
  switch (tab) {
    case 'home':
      warmChunk('home', loadWorkspaceHome);
      break;
    case 'cluster':
      warmChunk('cluster', loadInfrastructureConsole);
      break;
    case 'admin':
      warmChunk('admin', loadAdminConsole);
      break;
    case 'galleryAdmin':
      warmChunk('galleryAdmin', loadGalleryAdmin);
      break;
    case 'architectures':
    case 'corpora':
      warmChunk('gallery', loadGallery);
      break;
    case 'billing':
      warmChunk('billing', loadBilling);
      break;
    case 'tasks':
      warmChunk('tasks', loadTasksWorkbench);
      break;
    case 'models':
    case 'datasets':
    case 'reports':
      warmChunk('assets', loadAssetsView);
      break;
    default:
      break;
  }
}

function prefetchLauncherChunk() {
  warmChunk('launcher', loadTaskLauncher);
}

type AuthSession =
  | { status: 'checking' }
  | { status: 'signed-out'; notice: string }
  | { status: 'signed-in'; account: Account };

// Each entry point stays in its own URL namespace for the lifetime of the document.
const initial = resolvePage(window.location.pathname);
const { portal } = initial;
const isAdmin = portal === 'admin';

function PageLoading() {
  return (
    <div className="auth-checking" role="status" aria-label="正在加载页面">
      <Spin size="large" />
    </div>
  );
}

function RouteSkeleton() {
  return (
    <div className="route-skeleton" role="status" aria-label="正在加载页面">
      <div className="route-skeleton-head">
        <div className="tc-skel tc-skel-title" />
        <div className="tc-skel tc-skel-btn" />
      </div>
      <div className="route-skeleton-kpis">
        <div className="tc-skel tc-skel-kpi" />
        <div className="tc-skel tc-skel-kpi" />
        <div className="tc-skel tc-skel-kpi" />
        <div className="tc-skel tc-skel-kpi" />
      </div>
      <div className="route-skeleton-body">
        <div className="tc-skel tc-skel-panel" />
        <div className="tc-skel tc-skel-panel" />
      </div>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [mailLink, setMailLink] = useState(() => parseMailLink(window.location.hash, portal));
  const [session, setSession] = useState<AuthSession>(() =>
    parseMailLink(window.location.hash, portal) ? { status: 'signed-out', notice: '' } : { status: 'checking' },
  );
  const [tab, setTab] = useState<AppTab>(initial.tab);
  const [navDir, setNavDir] = useState<-1 | 0 | 1>(0);
  const [loggingOut, setLoggingOut] = useState(false);

  const [launchPreset, setLaunchPreset] = useState<LaunchPreset | null>(null);
  const [focusAsset, setFocusAsset] = useState<{ kind: AssetKind; assetId: string; versionId?: string } | null>(null);
  const [focusTask, setFocusTask] = useState<{ taskId?: string; experimentId?: string; queue?: boolean } | null>(null);

  const selectTab = useCallback((next: AppTab) => {
    const list = pages[portal];
    const nextIdx = list.findIndex((item) => item.tab === next);
    if (nextIdx < 0) return;
    const page = list[nextIdx];
    if (window.location.pathname !== page.path) {
      window.history.pushState(null, '', page.path);
    }
    setTab((prev) => {
      const prevIdx = list.findIndex((item) => item.tab === prev);
      if (prevIdx >= 0 && nextIdx !== prevIdx) {
        setNavDir(nextIdx > prevIdx ? 1 : -1);
      } else {
        setNavDir(0);
      }
      return next;
    });
  }, []);

  // Warm the primary workspace chunks during browser idle time after sign-in so
  // clicking navigation tabs or "发起任务" opens with zero lazy-chunk wait.
  useEffect(() => {
    if (session.status !== 'signed-in') return;
    const warmAll = () => {
      const priority: AppTab[] = isAdmin
        ? ['cluster', 'tasks', 'admin', 'galleryAdmin', 'billing', 'models']
        : ['home', 'tasks', 'models', 'architectures', 'billing'];
      for (const item of priority) prefetchTabChunk(item);
      prefetchLauncherChunk();
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(warmAll, { timeout: 1200 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warmAll, 180);
    return () => window.clearTimeout(timer);
  }, [session.status]);

  useEffect(() => {
    if (session.status !== 'signed-in') return;
    const pageName = launchPreset ? '发起任务' : pages[portal].find((item) => item.tab === tab)?.label;
    document.title = pageName + ' · ' + (isAdmin ? 'TrainCloud 管理端' : 'TrainCloud 工作台');
  }, [session.status, tab, launchPreset]);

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
    setNavDir(0);
    setLaunchPreset(nextPreset);
  }, []);

  const closeLauncher = useCallback(() => {
    setNavDir(0);
    if (launchPreset?.experimentId) {
      setFocusTask({ experimentId: launchPreset.experimentId, taskId: launchPreset.editTaskId });
    }
    setLaunchPreset(null);
  }, [launchPreset]);

  if (session.status === 'checking') {
    return (
      <div className="auth-checking" role="status">
        <Spin size="large" />
        <span className="muted">正在验证登录状态…</span>
      </div>
    );
  }

  if (session.status === 'signed-out') {
    return (
      <Suspense fallback={<PageLoading />}>
        <LoginPage link={mailLink} portal={portal} notice={session.notice} onSignedIn={handleSignedIn} />
      </Suspense>
    );
  }

  const { account } = session;

  function navigate(next: AppTab) {
    setLaunchPreset(null);
    if (next === 'tasks') setFocusTask(null);
    selectTab(next);
  }

  const preset = launchPreset;
  const launchTitle = preset?.mode === 'pipeline'
    ? '七阶段队列模板'
    : preset?.editTaskId
      ? '编辑草稿任务'
      : preset?.experimentId
        ? '添加队列任务'
        : '发起任务';
  const assetKind: AssetKind = tab === 'datasets' ? 'dataset' : tab === 'reports' ? 'report' : 'model';
  const matchedAssetFocus = focusAsset?.kind === assetKind ? focusAsset : undefined;

  return (
    <Suspense fallback={<PageLoading />}>
      <ConsoleLayout
        account={account}
        tab={tab}
        requestedTab={tab}
        navDir={navDir}
        pending={false}
        launching={!!launchPreset}
        launchTitle={launchTitle}
        loggingOut={loggingOut}
        navigate={navigate}
        prefetchTab={prefetchTabChunk}
        prefetchLauncher={prefetchLauncherChunk}
        openLauncher={openLauncher}
        closeLauncher={closeLauncher}
        handleLogout={handleLogout}
      >
        <Suspense fallback={<RouteSkeleton />}>
          {preset ? (
            <main className="admin-shell">
              <TaskLauncher
                currentUserId={account.id}
                isAdmin={isAdmin}
                preset={preset}
                onClose={closeLauncher}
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
      </ConsoleLayout>
    </Suspense>
  );
}
