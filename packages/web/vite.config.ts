import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { shellFiles, type BuildManifestEntry } from './pwa-shell.js';

const outputDir = resolve(fileURLToPath(new URL('.', import.meta.url)), process.env['WDCC_BUILD_DIR'] ?? 'dist');

// 注意：Vite 8 使用 rolldown 原生二进制，本机 CPU 没有 AVX2，会 Illegal instruction。
// 所以锁定 Vite 7（rollup + esbuild）。升级前先在开发机跑 pnpm build。
export default defineConfig({
  define: { __WDCC_WEB_COMMIT__: JSON.stringify(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()) },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      includeAssets: [],
      workbox: {
        globPatterns: ['**/*.{js,css,svg,png,woff2}'],
        manifestTransforms: [async entries => {
          const graph = JSON.parse(await readFile(resolve(outputDir, '.vite/manifest.json'), 'utf8')) as Record<string, BuildManifestEntry>;
          const shell = shellFiles(graph);
          return { manifest: entries.filter(entry => shell.has(entry.url) || /^fonts\/[^/]+\.woff2$/.test(entry.url)), warnings: [] };
        }],
        navigateFallback: null,
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // 只预缓存应用外壳；/api 永不缓存
        runtimeCaching: [{
          urlPattern: ({ request, url }) => url.origin === self.location.origin && url.pathname.startsWith('/assets/')
            && (request.destination === 'script' || request.destination === 'style'),
          handler: 'CacheFirst',
          options: { cacheName: 'webdcc-lazy-assets', cacheableResponse: { statuses: [200] },
            expiration: { maxEntries: 100, maxAgeSeconds: 30 * 24 * 60 * 60 } },
        }, {
          urlPattern: ({ request, url }) => request.mode === 'navigate' && !/^\/(?:api|files|workspace-preview)(?:\/|$)/.test(url.pathname)
            && !/\.(?:jpe?g|png|gif|webp|avif|bmp|ico)$/i.test(url.pathname),
          handler: 'NetworkFirst',
          options: { cacheName: 'webdcc-pages', cacheableResponse: { statuses: [200] }, expiration: { maxEntries: 20 } },
        }],
      },
      manifest: {
        name: 'WebDCC',
        short_name: 'WebDCC',
        start_url: '/',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#2f5fd0',
      },
    }),
  ],
  build: {
    manifest: true,
    outDir: process.env['WDCC_BUILD_DIR'] ?? 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', ws: true },
      '/files': { target: 'http://127.0.0.1:8787' },
    },
  },
});
