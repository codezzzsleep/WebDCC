import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it.each([390, 1280])('reads Claude tools without housekeeping spam, and still locates original telemetry (%spx)', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Claude process', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'claude-code' });
    const append = (value: Parameters<typeof ctx.store.appendEvent>[0]) => ctx.store.appendEvent(value);
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'user', kind: 'user.message', data: { text: 'Read a page' } });
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'start', kind: 'turn.started', data: {} });
    let targetSeq = 0;
    for (let i = 0; i < 260; i++) {
      const event = append({ sessionId: session.id, turnId: 'turn', itemKey: `estimate-${i}`, kind: 'unknown', data: { nativeType: 'system/thinking_tokens' },
        native: { type: 'system', subtype: 'thinking_tokens', uuid: `token-${i}`, session_id: 'native-session', estimated_tokens: i, estimated_tokens_delta: 1 } });
      targetSeq = event.seq;
    }
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'tool', kind: 'tool.call', data: { name: 'WebFetch', input: { url: 'https://example.com' }, output: 'PAGE CONTENT', status: 'completed' } });
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'hook-error', kind: 'unknown', data: { nativeType: 'system/hook_response' }, native: {
      type: 'system', subtype: 'hook_response', uuid: 'hook-error', session_id: 'native-session', hook_id: 'hook', hook_name: 'UserPromptSubmit', hook_event: 'UserPromptSubmit', stdout: '', stderr: 'TEST HOOK FAILURE', output: '', outcome: 'error', exit_code: 1 } });
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'future', kind: 'unknown', data: { nativeType: 'future/business-event' } });
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'answer', kind: 'assistant.message', data: { text: 'Page read successfully' } });
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'informational', kind: 'unknown', data: { nativeType: 'system/informational' }, native: { type: 'system', subtype: 'informational', uuid: 'notice-in-turn', session_id: 'native-session', level: 'warning', content: 'Provider billing compatibility notice' } });
    append({ sessionId: session.id, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    append({ sessionId: session.id, turnId: null, itemKey: 'standalone-informational', kind: 'unknown', data: { nativeType: 'system/informational' }, native: { type: 'system', subtype: 'informational', uuid: 'notice-outside-turn', session_id: 'native-session', level: 'info', content: 'Standalone native information' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    await expect.poll(() => page.getByTestId('notice-card').allTextContents()).toContain('Provider billing compatibility notice');
    await expect.poll(() => page.getByTestId('notice-card').allTextContents()).toContain('Standalone native information');
    await page.locator('.turn-summary').click();
    await expect.poll(() => page.getByTestId('unknown-card').count()).toBe(1);
    expect(await page.getByTestId('timeline').innerText()).not.toContain('system/thinking_tokens');
    expect(await page.getByTestId('timeline').innerText()).toContain('WebFetch');
    expect(await page.getByTestId('timeline').innerText()).toContain('Claude 钩子执行失败');
    expect(await page.getByTestId('timeline').innerText()).toContain('future/business-event');
    await page.reload(); await page.locator('.turn-summary').click();
    await expect.poll(() => page.getByTestId('unknown-card').count()).toBe(1);
    await page.goto(`${base}/s/${session.id}#e-${targetSeq}`);
    await expect.poll(() => page.getByTestId('trajectory-event-detail').innerText()).toContain(`事件 ${targetSeq}`);
    expect(await page.getByTestId('trajectory-event-detail').innerText()).toContain('system/thinking_tokens');
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'unknown')).toHaveLength(264);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);
