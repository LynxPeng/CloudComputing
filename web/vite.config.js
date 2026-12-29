import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';

const webRoot = fileURLToPath(new URL('.', import.meta.url));

function apiProxy(mode) {
  const { TRAINCLOUD_API } = loadEnv(mode, webRoot, 'TRAINCLOUD_API');
  const target = TRAINCLOUD_API || 'http://127.0.0.1:18088';
  return {
    target,
    changeOrigin: true,
    secure: true,
    configure(proxy) {
      console.info(`[TrainCloud] /api → ${new URL(target).origin}`);
      // Localhost cookies are shared across ports. Forward only the credential needed by this route.
      proxy.on('proxyReq', (outgoing, request) => {
        const url = new URL(request.url, target);
        const download = request.method === 'GET' && /\/(download|export)$/.test(url.pathname);
        const portal = request.headers['x-traincloud-portal'] ?? (download ? url.searchParams.get('portal') : null);
        const cookies = request.headers.cookie?.split(/;\s*/) ?? [];
        const findCookie = name => cookies.find(cookie => cookie.startsWith(name + '='));
        const session = portal === 'admin' || portal === 'user'
          ? findCookie(`traincloud_${portal}_session`)
          : undefined;
        const credential = url.pathname === '/api/auth/resend' ? findCookie('traincloud_resend') : session;
        if (credential) outgoing.setHeader('cookie', credential);
        else outgoing.removeHeader('cookie');
      });
    },
  };
}

// Assign shared static dependencies to the earliest group that uses them.
// A directory split alone creates cycles (e.g. Tooltip imports a Table context).
const uiGroups = {
  'antd-core': ['config-provider', 'spin', 'button', 'alert', 'tooltip', 'space', 'grid'],
  'antd-console': ['layout', 'dropdown', 'app', 'modal'],
  'antd-forms': ['input', 'form'],
  'antd-tabs': ['tabs'],
  'antd-controls': ['typography', 'card', 'popconfirm', 'tag', 'empty', 'checkbox', 'switch', 'input-number', 'radio', 'segmented'],
  'antd-select': ['select'],
  'antd-table': ['table'],
  'antd-slider': ['slider'],
};

function uiChunks({ getModuleIds, getModuleInfo }) {
  const groups = new Map();
  const roots = new Map();
  for (const id of getModuleIds()) {
    const component = id.match(/\/node_modules\/antd\/es\/([^/]+)\/index\.js$/)?.[1];
    if (component) roots.set(component, id);
  }
  for (const [group, components] of Object.entries(uiGroups)) {
    const pending = new Set(components.map(name => roots.get(name)).filter(Boolean));
    for (const id of pending) {
      if (groups.has(id) || !id.includes('/node_modules/')) continue;
      groups.set(id, group);
      for (const dep of getModuleInfo(id).importedIds) pending.add(dep);
    }
  }
  return groups;
}

const chunksByGraph = new WeakMap();
function vendorChunk(id, graph) {
  if (!id.includes('/node_modules/')) return;
  if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react';
  if (!graph.getModuleInfo(id).isIncluded) return;
  // Locale data and shared icons also have direct imports outside the component tree.
  if (id.includes('/@ant-design/icons') || /\/node_modules\/(antd|@rc-component)\/.*\/locale\//.test(id)) {
    return 'antd-core';
  }
  if (!chunksByGraph.has(graph)) chunksByGraph.set(graph, uiChunks(graph));
  return chunksByGraph.get(graph).get(id);
}

function assetFileNames(asset) {
  if (asset.names.some(name => name.endsWith('.woff2'))) {
    return 'fonts/' + createHash('sha256').update(asset.source).digest('hex') + '.woff2';
  }
  return 'assets/[hash][extname]';
}

export default defineConfig(({ mode }) => ({
  // Standalone images include fonts. The cloud receiver mounts the shared store instead.
  plugins: mode === 'cloud' ? [{
    name: 'external-cloud-fonts',
    apply: 'build',
    generateBundle(_, bundle) {
      for (const path of Object.keys(bundle)) {
        if (path.startsWith('fonts/') && path.endsWith('.woff2')) delete bundle[path];
      }
    },
  }] : [],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    proxy: { '/api/': apiProxy(mode) },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/main.tsx'],
    },
  },
  build: {
    assetsInlineLimit: path => path.endsWith('.woff2') ? false : undefined,
    cssCodeSplit: false,
    minify: 'terser',
    terserOptions: { ecma: 2020, compress: { passes: 2 } },
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      onwarn(warning, warn) {
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('"use client"')) {
          return;
        }
        warn(warning);
      },
      output: {
        experimentalMinChunkSize: 3_000,
        assetFileNames,
        manualChunks: vendorChunk,
      },
    },
  },
}));
