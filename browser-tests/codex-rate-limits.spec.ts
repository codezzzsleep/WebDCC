import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { AgentAdapter } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp } from './helpers.js';

it('shows native limit windows, explicit false permission and unknown observations in the real connected control panel', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  const workspace = ctx.store.createWorkspace('native limits', ctx.dataDir);
  const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex', title: 'Limits target' });
  ctx.store.updateSession(session.id, { nativeId: 'native' });
  const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
  let reads = 0; let available = true;
  adapter.nativeState = () => ({ nativeId: 'native', turnActive: false });
  adapter.nativeCatalog = async () => { reads++; return { actions: [], rateLimits: available ? { available: true, value: {
    ordinaryUsageAllowed: false, rateLimitsByLimitId: { zero: { limitName: 'Native zero window', primary: { usedPercent: 0, windowDurationMins: 0, resetsAt: null },
      secondary: { usedPercent: 100, windowDurationMins: 1440, resetsAt: 1796600000 }, credits: { hasCredits: true, unlimited: false, balance: 'native balance' },
      individualLimit: { limit: '10', used: '10', remainingPercent: 0, resetsAt: 1796600000 }, spendControlReached: true } } }
    } : { available: false, reason: 'Controlled unavailable observation' } }; };
  ctx.manager.registerAdapter(adapter);
  try {
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    await page.getByRole('button', { name: '原生控制', exact: true }).click();
    const panel = page.getByRole('region', { name: '原生控制', exact: true });
    await panel.getByRole('button', { name: '连接原生控制' }).click();
    const limits = panel.getByTestId('codex-rate-limits');
    await limits.locator('summary').click();
    await expect.poll(() => limits.textContent()).toContain('原生报告普通包含用量不可用');
    const text = await limits.textContent();
    expect(text).toContain('已使用 0%'); expect(text).toContain('已使用 100%'); expect(text).toContain('剩余 0%');
    expect(text).toContain('native balance'); expect(text).toContain('已达到限制'); expect(text).toContain('重置时间：未提供');
    const count = reads; await page.waitForTimeout(200); expect(reads).toBe(count);
    available = false; await panel.getByRole('button', { name: '刷新原生状态', exact: true }).click();
    await expect.poll(() => limits.textContent()).toContain('Controlled unavailable observation');
    expect(await limits.textContent()).not.toContain('已使用 0%');
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
