import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = process.env.PIT_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8787}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    host: '127.0.0.1',
    proxy: {
      '/v1': { target, changeOrigin: true },
      '/facilitator': { target, changeOrigin: true },
      '/ens': { target, changeOrigin: true },
    },
  },
  build: { target: 'es2022', sourcemap: true },
});
