import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it('keeps the workspace order when reading and promotes a conversation after sending', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Recency workspace', ctx.dataDir);
    const sessions = [];
    for (const title of ['One', 'Two', 'Pinned']) {
      const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex', title });
      if (title === 'Pinned') ctx.store.updateSessionAndFeed(session.id, { pinned: true }, { pinned: true });
      sessions.push(session);
    }
    ctx.store.appendEvent({ sessionId: sessions[0]!.id, itemKey: 'earlier', kind: 'user.message', at: '2026-01-01T10:00:00.000Z', data: { text: 'Earlier input' } });
    ctx.store.appendEvent({ sessionId: sessions[1]!.id, itemKey: 'later', kind: 'user.message', at: '2026-01-01T11:00:00.000Z', data: { text: 'Later input' } });
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    const rows = page.getByTestId('session-row').locator('.session-title');
    await page.goto(address + '/s/' + sessions[1]!.id);
    await browserExpect(rows).toHaveText(['Pinned', 'Two', 'One']);
    await page.getByTestId('session-row').filter({ hasText: 'One' }).click();
    await browserExpect(page).toHaveURL(`${address}/s/${sessions[0]!.id}`);
    ctx.store.appendEvent({ sessionId: sessions[0]!.id, itemKey: 'background', kind: 'assistant.message', data: { text: 'Background' } });
    await page.reload();
    await browserExpect(rows).toHaveText(['Pinned', 'Two', 'One']);
    await page.getByTestId('composer-input').fill('New input after reading');
    await page.getByTestId('send-button').click();
    await browserExpect(rows).toHaveText(['Pinned', 'One', 'Two']);
    await page.reload();
    await browserExpect(rows).toHaveText(['Pinned', 'One', 'Two']);
  } finally { await browser?.close(); await ctx.close(); }
});
