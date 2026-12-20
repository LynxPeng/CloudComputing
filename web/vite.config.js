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
        // A pre-upgrade API issues only the legacy cookie. Keep its original name
        // so a portal-aware API will never accept it as a web session.
        const session = portal === 'admin' || portal === 'user' ? findCookie(`traincloud_${portal}_session`) : undefined;
        const credential = url.pathname === '/api/auth/resend' ? findCookie('traincloud_resend')
          : session ?? findCookie('traincloud_session');
        if (credential) outgoing.setHeader('cookie', credential);
        else outgoing.removeHeader('cookie');
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  server: {
    proxy: { '/api/': apiProxy(mode) },
  },
  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      onwarn(warning, warn) {
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('"use client"')) {
          return;
        }
        warn(warning);
      },
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/antd') || id.includes('node_modules/@ant-design') || id.includes('node_modules/rc-') || id.includes('node_modules/@rc-component')) {
            return 'vendor-antd';
          }
        },
      },
    },
  },
}));
