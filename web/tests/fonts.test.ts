// @vitest-environment node
import { readFileSync, statSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const base = new URL('../src/fonts/', import.meta.url);
const css = readFileSync(new URL('index.css', base), 'utf8');
const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(([, body]) => {
  const [, file] = body.match(/url\("(.+?\.woff2)"\)/)!;
  const chars = body.match(/unicode-range:\s*([^;]+)/)![1].split(',');
  return { file, body, chars };
});

describe('fonts', () => {
  test('self-hosted subsets swap in on demand and stay below 100 KiB each', () => {
    expect(faces.length).toBeGreaterThan(1);
    for (const { file, body } of faces) {
      expect(body).toMatch(/font-display:\s*swap/);
      expect(file).toMatch(/^\.\//);
      expect(statSync(new URL(file, base)).size, file).toBeLessThan(100 * 1024);
    }
  });

  test('session check, login controls and credentials share one non-overlapping subset', () => {
    const owner = new Map<number, string>();
    for (const { file, chars } of faces) {
      for (const range of chars) {
        const [start, end = start] = range
          .slice(2)
          .split('-')
          .map((hex: string) => parseInt(hex, 16));
        for (let code = start; code <= end; code++) {
          expect(owner.has(code), range).toBe(false);
          owner.set(code, file);
        }
      }
    }
    const text = '正在验证登录状态…大模型训练云工作台请输入用户名密码暂时无法连接服务，稍后重试。\u00a0•';
    const login = owner.get(32);
    expect(login).toBeTruthy();
    for (const char of text) expect(owner.get(char.codePointAt(0)!), char).toBe(login);
    for (let code = 32; code < 127; code++) expect(owner.get(code)).toBe(login);
  });
});
