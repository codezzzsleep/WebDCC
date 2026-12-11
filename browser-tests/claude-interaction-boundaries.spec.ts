import { chromium } from '@playwright/test';
import { expect, it } from 'vitest';
import type { AdapterEvent, AgentAdapter } from '../packages/protocol/src/index.js';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp } from './helpers.js';

it('Claude managed-policy unknown disables the menu and rejects a direct mode command before native write', async () => {
  const ctx = await createSourceTestApp();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let callback!: (sessionId: string, event: AdapterEvent) => void;
  let nativeWrites = 0;
  const adapter: AgentAdapter = new FakeAdapter({ id: 'claude-code' });
  Object.defineProperty(adapter, 'kind', { value: 'real' });
  adapter.onEvent = listener => { callback = listener; };
  adapter.create = async opts => {
    callback(opts.sessionId, { type: 'permissions', observation: { effective: 'default', source: 'controlled-native-readback', scope: 'query' } });
    return { nativeId: 'controlled-native' };
  };
  adapter.dispose = async () => undefined;
  adapter.listAccessModes = async () => [
    { id: 'default', label: '默认（每次询问）', allowed: true, implemented: true },
    { id: 'auto', label: '自动', allowed: false, implemented: true, source: 'SDK.resolveSettings', reason: '机器策略未完整读取' },
    { id: 'bypassPermissions', label: '跳过权限', allowed: false, implemented: true, source: 'SDK.resolveSettings', reason: '机器策略未完整读取' },
  ];
  adapter.setAccessMode = async (_sessionId, mode) => { nativeWrites++; return { accessMode: mode }; };
  ctx.manager.registerAdapter(adapter);
  try {
    const workspace = ctx.store.createWorkspace('Claude permission boundary', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'claude-code' });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    const pill = page.getByTestId('access-mode'); await pill.waitFor(); await pill.click();
    await expect.poll(() => page.getByTestId('access-mode-auto').isDisabled()).toBe(true);
    await expect.poll(() => page.getByTestId('access-mode-bypassPermissions').isDisabled()).toBe(true);
    const response = await page.evaluate(async ({ sessionId, clientCommandId }) => {
      const result = await fetch('/api/commands', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'set-access-mode', sessionId, accessMode: 'bypassPermissions', clientCommandId }) });
      return { status: result.status, body: await result.json() };
    }, { sessionId: session.id, clientCommandId: 'managed-policy-direct-bypass' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: false });
    expect(nativeWrites).toBe(0);
    expect(ctx.store.getSession(session.id)?.permissions).toMatchObject({ requested: null, effective: 'default', phase: 'observed' });
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
