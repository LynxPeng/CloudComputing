// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { build } from 'vite';

test('the production bundle loads only the UI needed by each page', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const result = await build({ logLevel: 'error', build: { write: false } })
    .finally(() => vi.unstubAllEnvs());
  if (!('output' in result)) throw new Error('Expected one production build');
  const chunks = result.output.filter(item => item.type === 'chunk');
  const entry = chunks.find(chunk => chunk.isEntry)!;
  expect(Math.max(...chunks.map(chunk => Buffer.byteLength(chunk.code)))).toBeLessThanOrEqual(900_000);
  const byFile = new Map(chunks.map(chunk => [chunk.fileName, chunk]));

  // Include static dependencies recursively, just as the browser does for each dynamic import.
  function downloads(...components: string[]) {
    const files = new Set([entry.fileName]);
    for (const component of components) {
      const chunk = chunks.find(c => c.moduleIds.some(id => id.endsWith('/' + component + '.tsx')));
      expect(chunk, component).toBeDefined();
      files.add(chunk!.fileName);
    }
    for (const file of files) {
      for (const dep of byFile.get(file)!.imports) files.add(dep);
    }
    return [...files].flatMap(file => byFile.get(file)!.moduleIds);
  }

  const login = downloads('LoginPage');
  const home = downloads('ConsoleLayout', 'WorkspaceHome');
  for (const modules of [login, home]) {
    expect(modules.filter(id => /\/antd\/es\/(table|slider|tabs|select)\/index\.js$/.test(id))).toEqual([]);
    expect(modules.filter(id => /\/(RegistrationCaptcha|ProfilePage)\.tsx$/.test(id))).toEqual([]);
  }
  expect(login.filter(id => id.endsWith('/antd/es/dropdown/index.js'))).toEqual([]);
  expect(home.filter(id => /\/LoginPage\.tsx$|\/antd\/es\/form\/index\.js$/.test(id))).toEqual([]);

  const deferred = {
    InfrastructureConsole: 'ComponentConsole',
    TaskLauncher: 'Composer',
    AssetsView: 'ModelTreeView',
    TasksWorkbench: 'MetricPanel',
  };
  for (const [page, panel] of Object.entries(deferred)) {
    const files = downloads('ConsoleLayout', page);
    expect(files.filter(id => id.endsWith('/' + panel + '.tsx')), page).toEqual([]);
    expect(files.filter(id => /\/antd\/es\/(select|table)\/index\.js$/.test(id)), page).toEqual([]);
    if (page !== 'TaskLauncher') expect(files.filter(id => id.endsWith('/antd/es/slider/index.js'))).toEqual([]);
  }
}, 60_000);
