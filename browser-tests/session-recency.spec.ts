import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it('orders explicit opens across refresh and ignores newer background output', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Recency workspace', ctx.dataDir);
    const sessions = ['One', 'Two', 'Pinned'].map(title => {
      const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
      ctx.store.updateSessionAndFeed(session.id, { title, ...(title === 'Pinned' ? { pinned: true } : {}) },
        { created: true, agent: 'codex', workspaceId: workspace.id, title, createdAt: session.createdAt, ...(title === 'Pinned' ? { pinned: true } : {}) });
      return session;
    });
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    const rows = page.getByTestId('session-row').locator('.session-title');
    await page.goto(address + '/s/' + sessions[0]!.id);
    await browserExpect(rows).toHaveText(['Pinned', 'One', 'Two']);
    ctx.store.appendEvent({ sessionId: sessions[1]!.id, itemKey: 'background', kind: 'assistant.message', data: { text: 'Background' } });
    ctx.store.appendFeed(sessions[1]!.id, { updatedAt: new Date().toISOString(), status: 'running' });
    await browserExpect(rows).toHaveText(['Pinned', 'One', 'Two']);
    await page.getByTestId('session-row').filter({ hasText: 'Two' }).click();
    await browserExpect(rows).toHaveText(['Pinned', 'Two', 'One']);
    await page.reload();
    await browserExpect(rows).toHaveText(['Pinned', 'Two', 'One']);
  } finally { await browser?.close(); await ctx.close(); }
});
