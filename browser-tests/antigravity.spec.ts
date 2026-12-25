import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AntigravityAdapter } from '../packages/adapters/antigravity/src/adapter.js';
import { createSourceTestApp } from './helpers.js';

it('creates an Antigravity session from desktop/mobile cards and retains native output after reload (controlled ACP)', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  const fixture = fileURLToPath(new URL('../packages/adapters/antigravity/test/fixtures/acp.mjs', import.meta.url));
  ctx.manager.registerAdapter(new AntigravityAdapter({ command: process.execPath, args: [fixture] }));
  const workspace = ctx.store.createWorkspace('Antigravity acceptance', ctx.dataDir);
  try {
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true, ...(process.env['WDCC_TEST_BROWSER_BIN'] ? { executablePath: process.env['WDCC_TEST_BROWSER_BIN'] } : {}) });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await page.goto(`${base}/new?w=${workspace.id}&agent=antigravity`);
      const card = page.getByTestId('agent-card-antigravity');
      await expect.poll(() => card.isEnabled()).toBe(true);
      expect(await page.locator('.agent-card').count()).toBe(4);
      await expect.poll(() => page.locator('.agent-card .agent-mark img').evaluateAll(nodes =>
        nodes.filter(node => node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0).length)).toBe(4);
      expect(await page.locator('.agent-card').evaluateAll(nodes => new Set(nodes.map(node => node.getBoundingClientRect().top)).size)).toBe(1);
      await card.click();
      await expect.poll(() => card.getAttribute('aria-checked')).toBe('true');
      await expect.poll(() => page.getByTestId('composer').textContent()).toContain('沿用原生');
      expect(await page.getByTestId('composer').textContent()).not.toContain('思考 medium');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const screenshots = process.env['WDCC_ANTIGRAVITY_SCREENSHOT_DIR'];
      if (screenshots) { await mkdir(screenshots, { recursive: true }); await page.screenshot({ path: join(screenshots, `${viewport.width}x${viewport.height}.png`), fullPage: true }); }
    }
    const text = 'Antigravity browser acceptance';
    await page.getByPlaceholder('发消息给 Antigravity，/ 调用它的指令，@ 引用文件或会话').fill(text);
    await page.getByTestId('new-session-send').click();
    await expect.poll(() => ctx.store.listSessions().filter(session => session.agent === 'antigravity').length).toBe(1);
    const session = ctx.store.listSessions().find(session => session.agent === 'antigravity')!;
    await expect.poll(() => ctx.store.getSession(session.id)?.nativeId).toMatch(/^native-/);
    await expect.poll(() => ctx.store.allEvents(session.id).some(event => event.kind === 'turn.completed')).toBe(true);
    await expect.poll(() => ctx.store.getSession(session.id)?.status).toBe('idle');
    expect(ctx.store.getSession(session.id)?.nativeId).toMatch(/^native-/);
    await expect.poll(() => page.url()).toContain(session.id);
    await page.reload();
    await expect.poll(() => page.locator('body').textContent()).toContain(text);
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'user.message')).toHaveLength(1);
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'assistant.message').some(event => (event.data as { text: string }).text === text)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
});
