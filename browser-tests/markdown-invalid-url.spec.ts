import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';
import { createSourceTestApp } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('%s keeps messages and composer usable with malformed Markdown links', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { workspaceId, sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const userText = '请连接 http://127.0.0.1:8787，随后继续。';
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'input', kind: 'user.message', data: { text: userText } });
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'reply', kind: 'assistant.message', data: {
      text: '收到。[无效链接](https://localhost:invalid/) [正常网页](https://example.com/docs) [源码](/tmp/link-example.txt)',
    } });
    const eventsBefore = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && message.text().includes('[webdcc]')) errors.push(message.text());
    });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await browserExpect(page.getByTestId('user-message')).toContainText(userText);
      const reply = page.getByTestId('assistant-message');
      await browserExpect(reply).toContainText('收到。无效链接 正常网页 源码');
      await browserExpect(reply.getByRole('link', { name: '无效链接', exact: true })).toHaveAttribute('href', '');
      await browserExpect(reply.getByRole('link', { name: '正常网页', exact: true })).toHaveAttribute('href', 'https://example.com/docs');
      await browserExpect(reply.getByRole('link', { name: '源码', exact: true })).toHaveAttribute('href', `/api/workspaces/${workspaceId}/raw?path=%2Ftmp%2Flink-example.txt`);
      await browserExpect(page.locator('.render-fallback')).toHaveCount(0);
      await page.getByTestId('composer-input').fill('仍可继续输入');
      await browserExpect(page.getByTestId('composer-input')).toHaveValue('仍可继续输入');
    }
    expect(errors).toEqual([]);
    expect(ctx.store.allEvents(sessionId)).toEqual(eventsBefore);
  } finally { await browser?.close(); await ctx.close(); }
});
