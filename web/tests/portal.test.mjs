import assert from 'node:assert/strict';
import test from 'node:test';
import { downloadUrl, pages, parseMailLink, resolvePage } from '../src/portal.ts';

test('native downloads select the session of the current workspace', () => {
  for (const path of ['/tasks/id/export', '/runs/id/export', '/asset-versions/id/download']) {
    assert.equal(downloadUrl(path, '/admin/tasks'), `/api${path}?portal=admin`);
    assert.equal(downloadUrl(path, '/tasks'), `/api${path}?portal=user`);
  }
});

test('entry URLs have distinct landing pages and match a whole path segment', () => {
  assert.equal(resolvePage('/').tab, 'home');
  assert.equal(resolvePage('/admin').tab, 'cluster');
  assert.equal(resolvePage('/admin/').tab, 'cluster');
  assert.equal(resolvePage('/admin/users/').tab, 'admin');
  assert.equal(resolvePage('/administrator').portal, 'user');
  assert.equal(resolvePage('/users').tab, 'home');
  assert.equal(resolvePage('/admin/unknown').path, '/admin');
});

test('shared workspace tabs retain the portal on direct entry and refresh', () => {
  for (const portal of ['admin', 'user']) {
    for (const page of pages[portal]) {
      assert.deepEqual(resolvePage(page.path), { portal, ...page });
    }
  }
  assert.equal(resolvePage('/admin/workspace').tab, 'home');
  assert.equal(resolvePage('/admin/tasks').portal, 'admin');
  assert.equal(resolvePage('/tasks').portal, 'user');
  assert.equal(pages.user.some(page => ['admin', 'cluster'].includes(page.tab)), false);
});

test('mail links stay in the correct portal and profile is directly accessible', () => {
  assert.deepEqual(parseMailLink('#activate=abc_123', 'user'), { mode: 'activate', token: 'abc_123' });
  assert.equal(parseMailLink('#activate=abc', 'admin'), undefined);
  assert.equal(parseMailLink('#other=value', 'user'), undefined);
  for (const portal of ['admin', 'user']) {
    assert.equal(parseMailLink('#confirm-email=xyz', portal).mode, 'confirm-email');
    const path = portal === 'admin' ? '/admin/profile' : '/profile';
    assert.equal(resolvePage(path).tab, 'profile');
    assert.equal(resolvePage(path).portal, portal);
  }
});
