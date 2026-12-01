import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([1440, 390])('closes each header menu with Escape, restores its trigger and leaves information tabs usable at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const before = ctx.store.getSession(sessionId)!;
    const events = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    const header = page.getByTestId('session-header');
    for (const name of ['session-more', 'dock-toggle']) {
      const trigger = page.getByTestId(name), menu = header.getByRole('menu');
      await trigger.click(); await browserExpect(menu).toBeVisible();
      await menu.getByRole('menuitem').first().focus();
      await page.keyboard.press('Escape');
      await browserExpect(menu).toHaveCount(0);
      await browserExpect(trigger).toBeFocused();
      await browserExpect(trigger).toHaveAttribute('aria-expanded', 'false');
      await trigger.click(); await browserExpect(menu).toBeVisible();
      await trigger.click(); await browserExpect(menu).toHaveCount(0);
      await trigger.click(); await browserExpect(menu).toBeVisible();
      await page.getByTestId('composer-input').click();
      await browserExpect(menu).toHaveCount(0);
    }
    await revealSessionInfo(page);
    const panel = page.getByTestId('subagent-dock');
    await panel.getByRole('tab', { name: '子 Agent', exact: true }).click();
    await browserExpect(panel).toHaveAttribute('data-mode', 'tasks');
    await panel.getByRole('tab', { name: '文件与资源', exact: true }).click();
    await browserExpect(panel).toHaveAttribute('data-mode', 'info');
    expect(ctx.store.getSession(sessionId)).toMatchObject({ nativeId: before.nativeId, pinned: before.pinned, archived: before.archived });
    expect(ctx.store.allEvents(sessionId)).toEqual(events);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
