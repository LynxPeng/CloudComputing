import { defineConfig } from 'vite';

export default defineConfig({
  server: { proxy: { '/api': process.env.TRAINCLOUD_API ?? 'http://127.0.0.1:18080' } },
});
