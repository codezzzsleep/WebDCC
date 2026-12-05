import { chromium, expect as browserExpect } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import type { StoredEvent } from '@webdcc/protocol';

it('refreshes context on a native sample without querying usage after unrelated tool activity', async () => {
  const ctx = await createSourceTestApp(); const browser = await chromium.launch({ headless: true });
  try {
    const workspace = ctx.store.createWorkspace('Context refresh', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const usage = (key: string, used: number) => ctx.store.appendEvent({ sessionId: session.id, itemKey: key, kind: 'usage',
      data: { inputTokens: used, outputTokens: 0 }, native: { tokenUsage: { modelContextWindow: 200000, last: { totalTokens: used } } } });
    usage('initial', 50000);
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const page = await browser.newPage(); await page.goto(`${address}/?token=${ctx.config.token}`); await page.goto(`${address}/s/${session.id}`);
    await browserExpect(page.getByTestId('session-context-usage')).toHaveText('可用上下文 50,000 / 200,000 tok · 25%');
    let reads = 0; page.on('request', request => { if (new URL(request.url()).pathname === `/api/sessions/${session.id}/usage`) reads++; });
    const hooks = (ctx.manager as unknown as { hooks: { onEvent(event: StoredEvent): void } }).hooks;
    // Each frame is farther apart than the existing 100ms debounce.
    for (let i = 0; i < 12; i++) {
      const event = ctx.store.appendEvent({ sessionId: session.id, turnId: 'work', itemKey: `read-${i}`, kind: 'file.read', data: { path: `file-${i}`, status: 'completed' } });
      hooks.onEvent(event); await page.waitForTimeout(180);
    }
    await page.waitForTimeout(250); expect(reads).toBe(0);
    hooks.onEvent(usage('updated', 60000));
    await browserExpect(page.getByTestId('session-context-usage')).toHaveText('可用上下文 60,000 / 200,000 tok · 30%');
    expect(reads).toBe(1);
  } finally { await browser.close(); await ctx.close(); }
});
