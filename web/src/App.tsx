import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Button, Layout, Menu, Space, Spin, Tag, Typography } from 'antd';
import type { MenuProps } from 'antd';
import {
  BarChartOutlined,
  ClusterOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  LogoutOutlined,
  PlusOutlined,
  TeamOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { api, ApiError } from './api';
import { LoginPage } from './components/LoginPage';
import type { Account, AssetKind, AssetVersion, LaunchPreset } from './types';

const WorkspaceHome = lazy(() =>
  import('./components/WorkspaceHome').then(m => ({ default: m.WorkspaceHome })),
);
const InfrastructureConsole = lazy(() =>
  import('./components/InfrastructureConsole').then(m => ({ default: m.InfrastructureConsole })),
);
const AdminConsole = lazy(() =>
  import('./components/AdminConsole').then(m => ({ default: m.AdminConsole })),
);
const AssetsView = lazy(() =>
  import('./components/AssetsView').then(m => ({ default: m.AssetsView })),
);
const TaskLauncher = lazy(() =>
  import('./components/TaskLauncher').then(m => ({ default: m.TaskLauncher })),
);
const TasksWorkbench = lazy(() =>
  import('./components/TasksWorkbench').then(m => ({ default: m.TasksWorkbench })),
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
  const [focusAsset, setFocusAsset] = useState<{ kind: AssetKind; assetId: string; versionId?: string } | null>(null);
  const [focusTask, setFocusTask] = useState<{ taskId?: string; experimentId?: string } | null>(null);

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
          setAuthNotice('控制平面暂不可达，请稍后重试登录。');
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

  const navItems: MenuProps['items'] = isAdmin
    ? [
        { key: 'cluster', icon: <ClusterOutlined />, label: '集群管理' },
        { key: 'admin', icon: <TeamOutlined />, label: '账号管理' },
        { key: 'home', icon: <DashboardOutlined />, label: '工作台' },
        { key: 'models', icon: <DeploymentUnitOutlined />, label: '模型' },
        { key: 'datasets', icon: <DatabaseOutlined />, label: '数据集' },
        { key: 'tasks', icon: <ThunderboltOutlined />, label: '任务' },
        { key: 'reports', icon: <BarChartOutlined />, label: '报告' },
      ]
    : [
        { key: 'home', icon: <DashboardOutlined />, label: '工作台' },
        { key: 'models', icon: <DeploymentUnitOutlined />, label: '模型与检查点' },
        { key: 'datasets', icon: <DatabaseOutlined />, label: '数据集' },
        { key: 'tasks', icon: <ThunderboltOutlined />, label: '任务与实验' },
        { key: 'reports', icon: <BarChartOutlined />, label: '评估报告' },
      ];

  return (
    <Layout className="app-shell">
      <Header className="antd-topbar">
        <div className="topbar-left-antd">
          <div className="brand" onClick={() => { setLaunchPreset(null); setTab(isAdmin ? 'cluster' : 'home'); }} style={{ cursor: 'pointer' }}>
            <span className="brand-mark" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <div className="brand-text">
              <strong>TrainCloud</strong>
              <span>训练云工作台</span>
            </div>
          </div>

          <Menu
            mode="horizontal"
            selectedKeys={launchPreset ? [] : [tab]}
            items={navItems}
            className="antd-top-menu"
            onClick={({ key }) => {
              setLaunchPreset(null);
              setTab(key as AppTab);
            }}
          />
        </div>

        <Space size={10} className="topbar-right-antd">
          <Button type="primary" icon={<PlusOutlined />} onClick={() => openLauncher({ mode: 'task' })}>
            发起任务
          </Button>

          <div className="account-bar">
            <Text strong className="account-name">
              {account.username}
            </Text>
            <Tag color={isAdmin ? 'blue' : 'cyan'} style={{ marginInlineEnd: 0 }}>
              {isAdmin ? '管理员' : '普通用户'}
            </Tag>
            <Button
              type="text"
              size="small"
              icon={<LogoutOutlined />}
              loading={loggingOut}
              onClick={handleLogout}
            >
              退出
            </Button>
          </div>
        </Space>
      </Header>

      <Suspense
        fallback={
          <div className="auth-checking" style={{ minHeight: 'calc(100vh - 58px)' }}>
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
              onPipelineCreated={created => {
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
            onNavigate={next => {
              setLaunchPreset(null);
              setTab(next);
            }}
          />
        ) : tab === 'tasks' ? (
          <TasksWorkbench
            isAdmin={isAdmin}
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
            onOpenTask={taskId => openTask(taskId)}
            onUnauthorized={() => resetSession('登录会话已失效，请重新登录。')}
          />
        )}
      </Suspense>
    </Layout>
  );
}
