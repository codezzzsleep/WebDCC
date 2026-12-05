import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it.each([1280, 390])('keeps a native approval reachable while reading the latest and older messages at %i', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Approval entry', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const append = (index: number) => {
      ctx.store.appendEvent({ sessionId: session.id, turnId: 'turn-' + index, itemKey: 'user', kind: 'user.message', data: { text: 'User message ' + index } });
      ctx.store.appendEvent({ sessionId: session.id, turnId: 'turn-' + index, itemKey: 'answer', kind: 'assistant.message', data: { text: 'A long answer '.repeat(100) } });
      ctx.store.appendEvent({ sessionId: session.id, turnId: 'turn-' + index, itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    };
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'request', kind: 'approval.request', data: {
      approvalId: 'child-approval', title: 'Child native tool', detail: 'Original command', options: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }] } });
    for (let index = 0; index < 20; index++) append(index);
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    await page.goto(address + '/s/' + session.id);
    const entry = page.getByTestId('approval-pending-bar');
    await browserExpect(entry).toBeInViewport();
    await entry.getByRole('button', { name: '查看待审批' }).click();
    const panel = page.getByRole('region', { name: '待处理审批' });
    await browserExpect(panel.locator('.approval-command')).toHaveText('Original command');
    await browserExpect(panel.getByRole('button', { name: 'Deny', exact: true })).toBeInViewport();
    await page.reload();
    await browserExpect(entry).toBeInViewport();
    await page.getByTestId('timeline').evaluate(element => { element.scrollTop = 0; });
    await browserExpect(entry).toBeInViewport();
  } finally { await browser?.close(); await ctx.close(); }
});
