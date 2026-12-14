import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it('cold open and refresh discover an original unresolved approval beyond the lazy history window', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Old child approval', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'old-child-request', kind: 'approval.request',
      data: { approvalId: 'original-child-request', title: 'Original child approval', detail: 'Original command', options: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }] } });
    for (let index = 0; index < 225; index++) ctx.store.appendEvent({ sessionId: session.id, itemKey: 'padding-' + index, kind: 'internal', data: { nativeType: 'padding' } });
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    const pages: number[] = [];
    page.on('request', request => { const url = new URL(request.url()); if (url.pathname.endsWith('/events')) pages.push(Number(url.searchParams.get('before'))); });
    await page.goto(address + '/s/' + session.id);
    await browserExpect(page.getByText('Original child approval', { exact: true })).toHaveCount(1);
    await browserExpect(page.getByRole('button', { name: 'Deny', exact: true })).toBeEnabled();
    await page.reload();
    await browserExpect(page.getByText('Original child approval', { exact: true })).toHaveCount(1);
    expect(pages.every(before => before === 227)).toBe(true);
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'resolved', kind: 'approval.resolved',
      data: { approvalId: 'original-child-request', optionId: 'deny', by: 'user' } });
    await page.reload();
    await browserExpect(page.getByText('Original child approval', { exact: true })).toHaveCount(0);
  } finally { await browser?.close(); await ctx.close(); }
});

it('keeps a lookup failure visible and never resurrects an approval resolved while the lookup was in flight', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Approval race', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'request', kind: 'approval.request', data: {
      approvalId: 'request', title: 'Race approval', detail: 'Original', options: [{ id: 'deny', label: 'Deny' }] } });
    for (let index = 0; index < 225; index++) ctx.store.appendEvent({ sessionId: session.id, itemKey: 'padding-' + index, kind: 'internal', data: { nativeType: 'padding' } });
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    let mode: 'fail' | 'hold' | 'pass' = 'fail';
    let release!: () => void;
    const responseReady = new Promise<void>(resolve => { release = resolve; });
    let captured!: () => void;
    const capturedResponse = new Promise<void>(resolve => { captured = resolve; });
    await page.route('**/pending-approvals', async route => {
      if (mode === 'fail') { await route.fulfill({ status: 503, body: 'Temporarily unavailable' }); return; }
      if (mode === 'hold') {
        mode = 'pass';
        const original = await route.fetch(); captured(); await responseReady; await route.fulfill({ response: original });
        return;
      }
      await route.continue();
    });
    await page.goto(address + '/s/' + session.id);
    await browserExpect(page.getByRole('button', { name: '重新核对待审批' })).toBeVisible();
    mode = 'hold';
    await page.getByRole('button', { name: '重新核对待审批' }).click();
    await capturedResponse;
    const resolved = ctx.store.appendEvent({ sessionId: session.id, itemKey: 'resolution', kind: 'approval.resolved',
      data: { approvalId: 'request', optionId: 'deny', by: 'user' } });
    for (const socket of ctx.app.websocketServer.clients) socket.send(JSON.stringify({ op: 'event', event: resolved }));
    release();
    await browserExpect(page.getByRole('button', { name: '重新核对待审批' })).toHaveCount(0);
    await browserExpect(page.getByRole('button', { name: 'Deny', exact: true })).toHaveCount(0);
    await page.reload();
    await browserExpect(page.getByText('Race approval', { exact: true })).toHaveCount(0);
  } finally { await browser?.close(); await ctx.close(); }
});
