import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';

const base = new URL('../src/fonts/', import.meta.url);
const css = readFileSync(new URL('index.css', base), 'utf8');
const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(([, body]) => {
  const [, file] = body.match(/url\("(.+?\.woff2)"\)/);
  const chars = body.match(/unicode-range:\s*([^;]+)/)[1].split(',');
  return { file, body, chars };
});

test('self-hosted subsets swap in on demand and stay below 100 KiB each', () => {
  assert.ok(faces.length > 1);
  for (const { file, body } of faces) {
    assert.match(body, /font-display:\s*swap/);
    assert.match(file, /^\.\//);
    assert.ok(statSync(new URL(file, base)).size < 100 * 1024, file);
  }
});

test('session check, login controls and credentials share one non-overlapping subset', () => {
  const owner = new Map();
  for (const { file, chars } of faces) {
    for (const range of chars) {
      const [start, end = start] = range.slice(2).split('-').map(hex => parseInt(hex, 16));
      for (let code = start; code <= end; code++) {
        assert.ok(!owner.has(code), range);
        owner.set(code, file);
      }
    }
  }
  const text = '正在验证登录状态…大模型训练云工作台请输入用户名密码暂时无法连接服务，稍后重试。\u00a0•';
  const login = owner.get(32);
  assert.ok(login);
  for (const char of text) assert.equal(owner.get(char.codePointAt(0)), login, char);
  for (let code = 32; code < 127; code++) assert.equal(owner.get(code), login);
});
