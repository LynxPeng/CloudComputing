import { describe, expect, test } from 'vitest';
import { downloadUrl, pages, parseMailLink, resolvePage } from '@/shared/domain/portal';

describe('portal', () => {
  test('native downloads select the session of the current workspace', () => {
    for (const path of ['/tasks/id/export', '/asset-versions/id/download']) {
      expect(downloadUrl(path, '/admin/tasks')).toBe(`/api${path}?portal=admin`);
      expect(downloadUrl(path, '/tasks')).toBe(`/api${path}?portal=user`);
    }
  });

  test('entry URLs have distinct landing pages and match a whole path segment', () => {
    expect(resolvePage('/').tab).toBe('home');
    expect(resolvePage('/admin').tab).toBe('cluster');
    expect(resolvePage('/admin/').tab).toBe('cluster');
    expect(resolvePage('/admin/users/').tab).toBe('admin');
    expect(resolvePage('/administrator').portal).toBe('user');
    expect(resolvePage('/users').tab).toBe('home');
    expect(resolvePage('/admin/unknown').path).toBe('/admin');
  });

  test('shared workspace tabs retain the portal on direct entry and refresh', () => {
    for (const portal of ['admin', 'user'] as const) {
      for (const page of pages[portal]) {
        expect(resolvePage(page.path)).toEqual({ portal, ...page });
      }
    }
    expect(resolvePage('/admin/workspace').tab).toBe('home');
    expect(resolvePage('/admin/tasks').portal).toBe('admin');
    expect(resolvePage('/tasks').portal).toBe('user');
    expect(pages.user.some((page) => ['admin', 'cluster'].includes(page.tab))).toBe(false);
  });

  test('mail links stay in the correct portal and profile is directly accessible', () => {
    expect(parseMailLink('#activate=abc_123', 'user')).toEqual({ mode: 'activate', token: 'abc_123' });
    expect(parseMailLink('#activate=abc', 'admin')).toBeUndefined();
    expect(parseMailLink('#other=value', 'user')).toBeUndefined();
    for (const portal of ['admin', 'user'] as const) {
      expect(parseMailLink('#confirm-email=xyz', portal)?.mode).toBe('confirm-email');
      const path = portal === 'admin' ? '/admin/profile' : '/profile';
      expect(resolvePage(path).tab).toBe('profile');
      expect(resolvePage(path).portal).toBe(portal);
    }
  });
});
