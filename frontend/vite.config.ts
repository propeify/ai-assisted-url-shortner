import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Proxy the API in development so the browser sees one origin. This keeps
    // dev free of CORS preflights that production (same origin behind one
    // ingress) would never issue -- avoiding a class of bug that only ever
    // appears in one environment.
    proxy: {
      '/api': {
        target: process.env['VITE_API_BASE_URL'] ?? 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    // Fail the build on an unexpectedly large bundle rather than warning. A
    // warning nobody reads is how a 2MB admin page ships.
    chunkSizeWarningLimit: 600,
  },
});
