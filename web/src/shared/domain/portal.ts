import type { Role } from './types';

export type AppTab = 'home' | 'cluster' | 'admin' | 'models' | 'datasets' | 'tasks' | 'reports' | 'profile' | 'billing'
  | 'architectures' | 'corpora' | 'galleryAdmin';
type Page = { tab: AppTab; label: string; path: string };

const workspace = [
  { tab: 'profile', label: '个人资料', path: '/profile' },
  { tab: 'architectures', label: '模型广场', path: '/gallery/models' },
  { tab: 'corpora', label: '数据广场', path: '/gallery/data' },
  { tab: 'models', label: '模型与检查点', path: '/models' },
  { tab: 'datasets', label: '数据集', path: '/datasets' },
  { tab: 'tasks', label: '任务与实验', path: '/tasks' },
  { tab: 'reports', label: '评估报告', path: '/reports' },
  { tab: 'billing', label: '用量与账单', path: '/billing' },
] satisfies Page[];

export const pages: Record<Role, Page[]> = {
  user: [{ tab: 'home', label: '工作台', path: '/' }, ...workspace],
  admin: [
    { tab: 'cluster', label: '集群管理', path: '/admin' },
    { tab: 'admin', label: '账号管理', path: '/admin/users' },
    { tab: 'galleryAdmin', label: '广场管理', path: '/admin/gallery' },
    { tab: 'home', label: '工作台', path: '/admin/workspace' },
    ...workspace.map((page) => ({ ...page, path: '/admin' + page.path })),
  ],
};

export function parseMailLink(hash: string, portal: Role) {
  const fragment = new URLSearchParams(hash.slice(1));
  if (portal === 'user' && fragment.has('activate')) {
    return { mode: 'activate', token: fragment.get('activate')! } as const;
  }
  if (fragment.has('confirm-email')) {
    return { mode: 'confirm-email', token: fragment.get('confirm-email')! } as const;
  }
}

export function downloadUrl(path: string, pathname = window.location.pathname) {
  return `/api${path}?portal=${resolvePage(pathname).portal}`;
}

export function resolvePage(pathname: string) {
  const path = pathname.replace(/\/+$/, '') || '/';
  const portal: Role = path === '/admin' || path.startsWith('/admin/') ? 'admin' : 'user';
  const page = pages[portal].find((item) => item.path === path) ?? pages[portal][0];
  return { portal, ...page };
}
