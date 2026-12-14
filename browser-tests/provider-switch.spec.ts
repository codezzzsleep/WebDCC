import { chromium, type Browser } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { AgentId, CreateOpts } from '@webdcc/protocol';
import { nativeForkFixture } from '../packages/server/test/fixtures/native-fork-runtime.js';
import { createSourceTestApp } from './helpers.js';

it.each([1365, 390])('DSH selects the Host route inside its existing session and keeps the draft at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const fixture = nativeForkFixture('dsh', ctx.dataDir); ctx.manager.registerAdapter(fixture.adapter);
    const routes = ['source', 'target'].map(provider => `dsh:${Buffer.from(JSON.stringify([provider, 'shared-model'])).toString('base64url')}`);
    fixture.adapter.listModels = async () => routes.map((id, index) => ({ id, label: `Shared model · ${index ? 'target' : 'source'}`, source: 'session/modelCatalog' }));
    const selected = vi.fn(async () => undefined); fixture.adapter.setModel = selected;
    const workspace = ctx.store.createWorkspace('DSH Host routes', ctx.dataDir), session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'dsh', model: routes[0]!, title: 'Keep DSH history' });
    ctx.store.updateSession(session.id, { nativeId: 'native-dsh' }); ctx.store.setDraft(session.id, 'DSH unsent draft', []);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 900 } }); await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`); await page.getByTestId('model-menu').click();
    await page.locator(`[data-testid="model-option"][data-model="${routes[1]}"]`).click();
    await expect.poll(() => selected.mock.calls.length).toBe(1);
    expect(selected.mock.calls[0]).toEqual([session.id, routes[1]]);
    expect(ctx.store.getSession(session.id)).toMatchObject({ nativeId: 'native-dsh', model: routes[1] });
    await page.reload(); await expect.poll(() => page.getByTestId('composer-input').inputValue()).toBe('DSH unsent draft');
    expect(new URL(page.url()).pathname).toBe(`/s/${session.id}`); expect(fixture.sends).toHaveLength(0);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it.each<{ agent: AgentId; width: number }>([
  { agent: 'codex', width: 1365 }, { agent: 'codex', width: 390 },
  { agent: 'claude-code', width: 1365 }, { agent: 'claude-code', width: 390 },
])('$agent at $width switches Provider in the existing conversation and recovers a lost response without a second switch', async ({ agent, width }) => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Provider browser', ctx.dataDir);
    const fixture = nativeForkFixture(agent, workspace.path); ctx.manager.registerAdapter(fixture.adapter);
    const protocol = agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
    const providers = [];
    for (const name of ['Original connection', 'Second connection']) {
      const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie },
        payload: { name, baseUrl: 'http://provider.invalid/v1', protocols: [protocol], models: ['fixture'], apiKey: 'browser-test-private-value' } });
      expect(response.statusCode).toBe(200); providers.push(response.json<{ id: string }>());
    }
    const source = ctx.store.createSession({ workspaceId: workspace.id, agent, providerId: providers[0]!.id, model: 'fixture',
      title: 'Same conversation', accessMode: fixture.adapter.accessModes()[0]!.id });
    ctx.store.updateSession(source.id, { nativeId: 'native-source' });
    const oldTurn = { sessionId: source.id, turnId: 'previous-completed-turn' };
    ctx.store.appendEvent({ ...oldTurn, itemKey: 'old-user', kind: 'user.message', data: { text: 'Earlier request' } });
    ctx.store.appendEvent({ ...oldTurn, itemKey: 'old-start', kind: 'turn.started', data: {} });
    ctx.store.appendEvent({ ...oldTurn, itemKey: 'old-answer', kind: 'assistant.message', data: { text: 'Keep this earlier answer' } });
    ctx.store.appendEvent({ ...oldTurn, itemKey: 'old-end', kind: 'turn.completed', data: { status: 'completed', durationMs: 10, answerItemKeys: ['old-answer'] } });
    const draft = 'preserve unsent draft🐈\n  exact whitespace'; ctx.store.setDraft(source.id, draft, []);
    await ctx.manager.connectNativeControls(source.id, { commandId: 'browser-connect', action: { type: 'connect' } });
    const switcher = vi.fn(async (_sid: string, opts: CreateOpts) => ({ sourceNativeId: 'native-source', nativeId: agent === 'codex' ? 'native-target' : 'native-source', model: opts.model!, ...(agent === 'codex' ? { accessMode: 'inherit' } : {}) }));
    fixture.adapter.switchProvider = switcher;
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    let actionId: string | undefined;
    await page.route(`${base}/api/sessions/${source.id}/native/actions`, async route => {
      const body = route.request().postDataJSON() as { commandId: string; action: { type: string } };
      if (body.action.type !== 'provider-switch') return route.continue();
      actionId = body.commandId; const reply = await route.fetch(); expect(reply.status()).toBe(200); await route.abort('failed');
    });
    await page.goto(`${base}/s/${source.id}`);
    await expect.poll(() => page.getByTestId('composer-input').inputValue()).toBe(draft);
    await expect.poll(() => page.getByTestId('model-menu').getAttribute('data-provider')).toBe('Original connection');
    await expect.poll(async () => {
      if (await page.getByTestId('model-menu').getAttribute('aria-expanded') !== 'true') {
        await page.getByTestId('model-menu').click();
      }
      return await page.getByTestId('model-menu').getAttribute('aria-expanded') === 'true'
        && await page.getByTestId('model-settings-panel').isVisible();
    }).toBe(true);
    await page.locator('[data-testid="model-option"][data-provider-name="Second connection"][data-model="fixture"]').click();
    await expect.poll(() => switcher.mock.calls.length).toBe(1);
    await expect.poll(() => page.getByTestId('provider-switch-status').textContent()).toContain('已切换');
    expect(ctx.store.nativeActions.get(actionId!, source.id)?.state).toBe('completed');
    expect(new URL(page.url()).pathname).toBe(`/s/${source.id}`);
    expect(ctx.store.getSession(source.id)?.providerId).toBe(providers[1]!.id);
    await expect.poll(() => page.getByTestId('composer-input').inputValue()).toBe(draft);
    await page.reload();
    await expect.poll(() => page.getByTestId('provider-switch-status').textContent()).toContain('已切换');
    await expect.poll(() => page.getByTestId('model-menu').getAttribute('data-provider')).toBe('Second connection');
    await expect.poll(() => page.getByTestId('composer-input').inputValue()).toBe(draft);
    expect(switcher).toHaveBeenCalledTimes(1); expect(fixture.sends).toHaveLength(0);
    await expect.poll(() => page.getByText('Keep this earlier answer', { exact: true }).isVisible()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    mkdirSync('.artifacts/provider-switch-browser', { recursive: true });
    await page.screenshot({ path: `.artifacts/provider-switch-browser/${agent}-${width}.png`, fullPage: true });
    await page.getByTestId('send-button').click();
    await expect.poll(() => fixture.sends.length).toBe(1);
    expect(fixture.sends[0]!.input.text).toBe(draft);
    if (agent === 'codex') expect(fixture.resumes.at(-1)).toMatchObject({ nativeId: 'native-target', providerId: providers[1]!.id });
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it('keeps the Provider, draft and failure visible when the native switch is not confirmed', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Failure browser', ctx.dataDir), fixture = nativeForkFixture('codex', workspace.path);
    ctx.manager.registerAdapter(fixture.adapter);
    const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie },
      payload: { name: 'Target failure', baseUrl: 'http://provider.invalid/v1', protocols: ['openai-responses'], models: ['fixture'] } });
    const target = response.json<{ id: string }>();
    const source = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex', model: 'fixture', accessMode: ':read-only' });
    ctx.store.updateSession(source.id, { nativeId: 'native-source' });ctx.store.setDraft(source.id, 'Do not send this automatically', []);
    const originalError = JSON.stringify({ message: 'The encrypted content could not be verified.', codexErrorInfo: 'invalid_encrypted_content' });
    const failedTurn = { sessionId: source.id, turnId: 'failed-cipher-history' };
    ctx.store.appendEvent({ ...failedTurn, itemKey: 'input', kind: 'user.message', data: { text: 'Previous request' } });
    ctx.store.appendEvent({ ...failedTurn, itemKey: 'error', kind: 'error', data: { message: originalError } });
    ctx.store.appendEvent({ ...failedTurn, itemKey: 'end', kind: 'turn.completed', data: { status: 'failed' } });
    await ctx.manager.connectNativeControls(source.id, { commandId: 'failure-connect', action: { type: 'connect' } });
    const switcher = vi.fn(async () => { throw new Error('Native result lost'); }); fixture.adapter.switchProvider = switcher;
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });browser = await chromium.launch({ headless: true });const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${source.id}`);
    await expect.poll(() => page.getByTestId('error-card').innerText()).toContain('切回原 Provider');
    await page.getByTestId('error-card').locator('summary').click();
    expect(await page.getByTestId('error-card').locator('pre').textContent()).toBe(originalError);
    await expect.poll(async () => {
      if (await page.getByTestId('model-menu').getAttribute('aria-expanded') !== 'true') {
        await page.getByTestId('model-menu').click();
      }
      return await page.getByTestId('model-menu').getAttribute('aria-expanded') === 'true'
        && await page.getByTestId('model-settings-panel').isVisible();
    }).toBe(true);
    await page.locator(`[data-testid="model-option"][data-provider-name="Target failure"]`).click();
    await expect.poll(() => page.getByTestId('provider-switch-status').textContent()).toContain('待确认');
    expect(ctx.store.getSession(source.id)?.providerId).not.toBe(target.id);
    await page.reload();await page.getByRole('button', { name: '查询切换结果' }).click();
    expect(switcher).toHaveBeenCalledTimes(1);expect(fixture.sends).toHaveLength(0);
    expect(await page.getByTestId('composer-input').inputValue()).toBe('Do not send this automatically');
    expect(await page.getByTestId('send-button').isDisabled()).toBe(true);
  } finally { await browser?.close();await ctx.close(); }
}, 45_000);
