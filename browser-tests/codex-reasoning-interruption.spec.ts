import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { AdapterEvent, CreateOpts } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { CodexAdapter } from '../packages/adapters/codex/src/adapter.js';
import { createSourceTestApp } from './helpers.js';

it('retires abandoned thinking in the live browser and refreshed server snapshot', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    let emit!: (id: string, event: AdapterEvent) => void; let opts!: CreateOpts;
    const adapter = new FakeAdapter({ id: 'codex' }); adapter.onEvent = value => { emit = value; };
    const create = adapter.create.bind(adapter); adapter.create = async value => { opts = value; return create(value); };
    adapter.send = async () => { throw new Error('This native replay cannot submit model input'); };
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('Reasoning lifecycle', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    if (session.nativeId === undefined) throw new Error('Missing controlled native identity');
    const replay = CodexAdapter.replay(session.id, session.nativeId); let index = 0;
    const feed = (method: string, params: Record<string, unknown>) => {
      const frame = { i: ++index, t: index, dir: 'in' as const, ch: 'rpc', frame: { method, params: { threadId: session.nativeId, ...params } } };
      const receipt = opts.nativeEvents!.record(frame);
      for (const event of replay.feed(frame)) emit(session.id, { ...event, runtime: opts.runtime, nativeEnvelopeId: receipt.envelopeId });
    };
    feed('turn/started', { turn: { id: 'turn', status: 'inProgress' } });
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    await page.goto(`${address}/s/${session.id}`);
    for (const [index, boundary] of ['steer', 'retry', 'steer'].entries()) {
      feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'thinking-' + index, summary: [], content: [] } });
      await browserExpect(page.getByText('思考中…', { exact: true })).toHaveCount(1);
      if (boundary === 'steer') feed('item/completed', { turnId: 'turn', item: { type: 'userMessage', id: 'input-' + index,
        content: [{ type: 'text', text: 'Additional input ' + index }] } });
      else {
        feed('error', { turnId: 'turn', willRetry: true, error: { message: 'Reconnecting... 1/5' } });
        feed('item/completed', { turnId: 'turn', item: { type: 'agentMessage', id: 'resumed-answer', text: 'Connection restored', phase: 'commentary' } });
      }
      await browserExpect(page.getByText('思考中…', { exact: true })).toHaveCount(0);
      expect(ctx.manager.hotSnapshot(session.id).items.filter(item => item.kind === 'reasoning')).toHaveLength(0);
      await page.reload();
      await browserExpect(page.getByText('思考中…', { exact: true })).toHaveCount(0);
    }
    feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'current', summary: [], content: [] } });
    await browserExpect(page.getByText('思考中…', { exact: true })).toHaveCount(1);
    feed('item/completed', { turnId: 'turn', item: { type: 'reasoning', id: 'current', summary: [], content: [] } });
    feed('turn/completed', { turn: { id: 'turn', status: 'completed' } });
    await browserExpect(page.getByText('思考中…', { exact: true })).toHaveCount(0);
  } finally { await browser?.close(); await ctx.close(); }
});
