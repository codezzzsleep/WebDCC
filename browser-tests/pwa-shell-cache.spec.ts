import { chromium, expect } from '@playwright/test';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from '../packages/server/test/helpers.js';
it('production PWA lazily caches syntax resources and preserves cached reading across offline reload', async () => {
  const webDist = await mkdtemp(join(tmpdir(), 'wdcc-pwa-shell-'));
  try {
  await promisify(execFile)('pnpm', ['--filter', '@webdcc/web', 'build'], { env: { ...process.env, NODE_ENV: 'production', WDCC_BUILD_DIR: webDist }, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 });
  const ctx = await createTestApp({}, undefined, {}, { webDist });
  const browser = await chromium.launch({ headless: true });
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.appendEvent({ sessionId, turnId: 'pwa-turn', itemKey: 'start', kind: 'turn.started', data: {} });
    ctx.store.appendEvent({ sessionId, turnId: 'pwa-turn', itemKey: 'answer', kind: 'assistant.message', data: { text: '```typescript\nconst offlineValue = 42;\n```', phase: 'final' } });
    ctx.store.appendEvent({ sessionId, turnId: 'pwa-turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', durationMs: 1, answerItemKeys: ['answer'] } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await expect(page.getByTestId('composer-input')).toBeVisible();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await expect(page.locator('.code-block').filter({ hasText: 'offlineValue' })).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await (await caches.open('webdcc-lazy-assets')).keys()).length)).toBeGreaterThan(0);
    const online = await page.evaluate(async () => {
      const names = await caches.keys();
      const urls = (await Promise.all(names.map(async name => (await (await caches.open(name)).keys()).map(request => request.url)))).flat();
      return { caches: names, resources: urls.length, apiCached: urls.some(url => new URL(url).pathname.startsWith('/api/')) };
    });
    if (online.apiCached) throw new Error('API responses entered the service worker cache');
    await page.context().setOffline(true);
    await page.reload();
    await expect(page.getByTestId('composer-input')).toBeVisible();
    await expect(page.locator('.code-block').filter({ hasText: 'offlineValue' })).toBeVisible();
    expect(online.apiCached).toBe(false);
  } finally { await browser.close(); await ctx.close(); }

  } finally { await rm(webDist, { recursive: true, force: true }); }

}, 120_000);
