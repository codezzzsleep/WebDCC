import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { CodexAdapter } from '../packages/adapters/codex/src/adapter.js';
import { createSourceTestApp } from './helpers.js';

for (const mode of ['request', 'async'] as const) it.each([390, 1280])(`keeps the active ${mode} question editor still while commands finish at %spx`, async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('question streaming', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.updateSession(session.id, { nativeId: 'native-question-stream' });
    const native = CodexAdapter.replay(session.id, 'native-question-stream'); let seq = 0;
    const feed = (frame: unknown) => native.feed({ i: ++seq, t: seq, dir: 'in', ch: 'rpc', frame });
    native.adapter.resume = async () => undefined; native.adapter.dispose = async () => undefined;
    const command = (id: string, done: boolean) => ({ type: 'commandExecution', id, command: `printf command-${id}`, cwd: ctx.dataDir,
      status: done ? 'completed' : 'inProgress', commandActions: [], aggregatedOutput: done ? `command-${id} completed\n` : '', exitCode: done ? 0 : null, durationMs: done ? 12 : null });
    native.adapter.send = async () => {
      feed({ method: 'turn/started', params: { threadId: 'native-question-stream', turn: { id: 'question-stream-turn', status: 'inProgress', items: [] } } });
      if (mode === 'request') feed({ id: 'stream-question', method: 'item/tool/requestUserInput', params: { threadId: 'native-question-stream', turnId: 'question-stream-turn', itemId: 'stream-question-tool', isBlocking: false,
        questions: [{ id: 'choose', header: '运行偏好', question: '保留官方默认吗？', isOther: true }] } });
      else feed({ method: 'item/completed', params: { threadId: 'native-question-stream', turnId: 'question-stream-turn', item: {
        type: 'agentMessage', id: 'async-question-item', delivery: 'async', text: '确认运行偏好', questions: [{ title: '保留官方默认吗？' }],
      } } });
      feed({ method: 'item/started', params: { threadId: 'native-question-stream', turnId: 'question-stream-turn', item: command('first', false) } });
    };
    ctx.manager.registerAdapter(native.adapter); await ctx.manager.send(session.id, { text: '持续执行，同时确认一个问题' }, 'question-stream-command');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 844 } });
    let disconnect: (() => void) | undefined;
    await page.routeWebSocket(/\/ws(?:\?|$)/, socket => {
      socket.connectToServer();
      disconnect = () => socket.close({ code: 1001, reason: 'controlled offline check' });
    });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    const card = page.getByTestId('question-card'); await card.and(page.locator('[data-sync="ready"]')).waitFor();
    const editor = card.getByRole('textbox'); await editor.fill('保留官方默认，不要改成强制 Sonnet');
    const original = await editor.elementHandle();
    await editor.dispatchEvent('compositionstart', { data: '中' });
    const top = await editor.evaluate(el => el.getBoundingClientRect().top);
    const samples = [top];
    for (let i = 0; i < 6; i++) {
      const id = `next-${i}`;
      feed({ method: 'item/started', params: { threadId: 'native-question-stream', turnId: 'question-stream-turn', item: command(id, false) } });
      feed({ method: 'item/completed', params: { threadId: 'native-question-stream', turnId: 'question-stream-turn', item: command(id, true) } });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      samples.push(await editor.evaluate(el => el.getBoundingClientRect().top));
    }
    console.info(JSON.stringify({ scope: 'controlled native-shaped command/question events in Chromium', mode, width, samples, displacement: Math.max(...samples) - Math.min(...samples) }));
    expect(await editor.evaluate((el, old) => el === old, original)).toBe(true);
    expect(await editor.evaluate(el => document.activeElement === el)).toBe(true);
    expect(await editor.inputValue()).toBe('保留官方默认，不要改成强制 Sonnet');
    expect(Math.max(...samples) - Math.min(...samples)).toBeLessThan(2);
    await editor.dispatchEvent('compositionend', { data: '中' });
    await editor.press('End'); await editor.pressSequentially('，继续回答');
    expect(await editor.inputValue()).toBe('保留官方默认，不要改成强制 Sonnet，继续回答');
    // Draft editing stays local when offline; execution still waits for the
    // original durable interaction boundary and cannot submit stale answers.
    await page.context().setOffline(true);
    if (!disconnect) throw new Error('No observed WebSocket to disconnect');
    disconnect();
    await expect.poll(() => card.getAttribute('data-sync')).toBe('loading');
    expect(await card.getByRole('button', { name: '提交', exact: true }).isDisabled()).toBe(true);
    expect(await editor.isEnabled()).toBe(true);
    expect(native.replies).toHaveLength(0);
  } finally { await browser?.close(); await ctx.close(); }
}, 40_000);
