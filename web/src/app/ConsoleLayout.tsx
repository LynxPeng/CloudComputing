import type { ReactNode } from 'react';
import { useIsFetching } from '@tanstack/react-query';
import { App as AntdApp, Button, Dropdown, Layout } from 'antd';
import {
  ArrowLeftOutlined,
  DownOutlined,
  LogoutOutlined,
  MenuOutlined,
  PlusOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { pages, type AppTab } from '@/shared/domain/portal';
import type { Account } from '@/shared/domain/types';
import { useNavIndicator } from '@/shared/lib/motion';

const { Header } = Layout;

export default function ConsoleLayout({
  account,
  requestedTab,
  tab,
  navDir,
  launching,
  launchTitle,
  pending,
  loggingOut,
  navigate,
  prefetchTab,
  prefetchLauncher,
  openLauncher,
  closeLauncher,
  handleLogout,
  children,
}: {
  account: Account;
  requestedTab: AppTab;
  tab: AppTab;
  navDir: -1 | 0 | 1;
  launching: boolean;
  launchTitle?: string;
  pending: boolean;
  loggingOut: boolean;
  navigate: (tab: AppTab) => void;
  prefetchTab: (tab: AppTab) => void;
  prefetchLauncher: () => void;
  openLauncher: () => void;
  closeLauncher: () => void;
  handleLogout: () => void;
  children: ReactNode;
}) {
  const portal = account.role;
  const isAdmin = portal === 'admin';
  const navItems = pages[portal].filter((item) => item.tab !== 'profile');
  const nav = useNavIndicator(launching ? null : requestedTab);
  const fetchingCount = useIsFetching();
  const busy = pending || fetchingCount > 0;
  const originLabel = pages[portal].find((item) => item.tab === tab)?.label ?? '工作台';

  return (
    <AntdApp>
      <Layout className="app-shell" data-nav-dir={navDir}>
        <Header className={`console-bar${launching ? ' is-launching' : ''}`}>
          <button
            className="console-brand"
            onClick={() => navigate(navItems[0].tab)}
            onMouseEnter={() => prefetchTab(navItems[0].tab)}
          >
            <picture>
              <source media="(max-width: 540px)" srcSet="/assets/traincloud-icon.svg" />
              <img src="/assets/traincloud.svg" alt="TrainCloud" height="32" />
            </picture>
          </button>

          {launching ? (
            <div className="console-launch-context" aria-label="当前操作位置">
              <span className="console-divider" aria-hidden="true" />
              <Button
                className="console-back-btn"
                type="text"
                icon={<ArrowLeftOutlined />}
                onClick={closeLauncher}
              >
                返回{originLabel}
              </Button>
              <span className="console-crumb-sep" aria-hidden="true">/</span>
              <span className="console-crumb-current">{launchTitle || '发起任务'}</span>
            </div>
          ) : (
            <>
              <Dropdown
                trigger={['click']}
                menu={{
                  items: navItems.map(({ tab: key, label }) => ({ key, label })),
                  selectedKeys: [requestedTab],
                  selectable: true,
                  onClick: ({ key }) => navigate(key as AppTab),
                }}
              >
                <Button type="text" className="nav-trigger" aria-label="打开主导航" icon={<MenuOutlined />}>
                  {pages[portal].find((item) => item.tab === requestedTab)?.label}
                </Button>
              </Dropdown>
              <nav ref={nav} className="console-nav" aria-label="主导航" aria-busy={pending}>
                {navItems.map(({ tab: key, label, path }) => (
                  <a
                    href={path}
                    key={key}
                    aria-current={key === requestedTab ? 'page' : undefined}
                    onMouseEnter={() => prefetchTab(key)}
                    onFocus={() => prefetchTab(key)}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                      event.preventDefault();
                      navigate(key);
                    }}
                  >
                    <span className="nav-label">{label}</span>
                    <span aria-hidden="true" className="nav-indicator" />
                  </a>
                ))}
              </nav>
            </>
          )}

          <div className="console-actions">
            {!launching && tab !== 'home' && (
              <Button
                className="nav-launch"
                type="primary"
                aria-label="发起任务"
                icon={<PlusOutlined />}
                onMouseEnter={prefetchLauncher}
                onFocus={prefetchLauncher}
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
          <div className={`route-progress${busy ? ' active' : ''}`} aria-hidden="true" />
        </Header>
        {children}
      </Layout>
    </AntdApp>
  );
}
