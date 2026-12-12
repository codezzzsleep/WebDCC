import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { AdapterEvent, AgentAdapter, AgentId } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp } from './helpers.js';

async function open(ctx: Awaited<ReturnType<typeof createSourceTestApp>>, browser: Browser, mobile = false) {
  const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  const page = await browser.newPage({ viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 800 } });
  await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice(10), url: base }]);
  return { page, base };
}

it.each(['codex', 'claude-code', 'dsh'] as AgentId[])('%s waits for settings, blocks sends while pending and keeps the accepted value after rejection', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined; let finish: (() => void) | undefined;
  try {
    const adapter: AgentAdapter = new FakeAdapter({ id: agent });
    adapter.listModels = async () => [{ id: 'thinking', label: 'Thinking', reasoningEfforts: ['low', 'high'] }];
    adapter.nativeState = async () => ({ selected: { provider: 'native', model: 'thinking', reasoningEffort: 'low' } });
    adapter.setReasoningEffort = async () => { await new Promise<void>(resolve => { finish = resolve; }); throw new Error('原生拒绝此强度'); };
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('settings', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent, model: 'thinking', reasoningEffort: 'low' });
    browser = await chromium.launch({ headless: true }); const { page, base } = await open(ctx, browser, true);
    await page.goto(`${base}/s/${session.id}`);
    const reasoning = page.getByTestId('reasoning-menu');
    await expect.poll(() => reasoning.textContent()).toBe('思考 low');
    await page.getByTestId('composer-input').fill('草稿应当保留');
    await reasoning.click(); await page.getByRole('menuitemradio', { name: 'high', exact: true }).click();
    await expect.poll(() => finish !== undefined).toBe(true);
    expect(await reasoning.textContent()).toBe('思考 low');
    expect(await reasoning.getAttribute('aria-busy')).toBe('true');
    expect(await reasoning.evaluate(element => document.activeElement === element)).toBe(true);
    expect(await page.getByTestId('send-button').isDisabled()).toBe(true);
    await page.getByTestId('composer-input').press('Enter');
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'user.message')).toHaveLength(0);
    finish?.();
    await expect.poll(() => page.getByTestId('session-setting-status').textContent()).toContain('原生拒绝此强度');
    expect(await reasoning.textContent()).toBe('思考 low');
    expect(await page.getByTestId('composer-input').inputValue()).toBe('草稿应当保留');
    expect(ctx.store.getSession(session.id)?.reasoningEffort).toBe('low');
    await page.reload(); await expect.poll(() => reasoning.textContent()).toBe('思考 low');
  } finally { finish?.(); await browser?.close(); await ctx.close(); }
}, 60_000);

it.each(['codex', 'claude-code', 'dsh'] as AgentId[])('%s reads permissions in place without input, exposes readback errors and recovers', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const adapter: AgentAdapter = new FakeAdapter({ id: agent });
    let emit!: (id: string, event: AdapterEvent) => void; const subscribe = adapter.onEvent.bind(adapter);
    adapter.onEvent = callback => { subscribe(callback); emit = callback; };
    const actual = adapter.accessModes()[0]!.id; let reads = 0; let fail = true;
    adapter.refreshPermissions = async id => {
      reads++;
      if (fail) throw new Error('原生连接暂不可用');
      emit(id, { type: 'permissions', observation: { effective: actual, source: 'controlled-readback', scope: 'session' } });
    };
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('permission readback', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent });
    const last = ctx.store.getSession(session.id)!.permissions!;
    const permissions = { ...last, phase: 'unknown' as const };
    ctx.store.updateSessionAndFeed(session.id, { permissions }, { permissions });
    browser = await chromium.launch({ headless: true }); const { page, base } = await open(ctx, browser, true);
    await page.goto(`${base}/s/${session.id}`);
    const access = page.getByTestId('access-mode');
    await access.click(); await page.getByTestId('refresh-permissions').click();
    await expect.poll(() => page.getByTestId('session-setting-status').textContent()).toContain('原生连接暂不可用');
    expect(await page.getByTestId('permission-readback').textContent()).toContain('上次确认');
    fail = false; await page.getByTestId('refresh-permissions').click();
    await expect.poll(() => page.getByTestId('permission-readback').textContent()).toContain('已确认');
    expect(ctx.store.getSession(session.id)?.permissions).toMatchObject({ effective: actual, phase: 'observed' });
    expect(reads).toBe(2);
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'user.message')).toHaveLength(0);
    expect(ctx.store.journal.queue(session.id)).toEqual([]);
    await page.keyboard.press('Escape');
    expect(await access.evaluate(element => document.activeElement === element)).toBe(true);
    const geometry = await page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth }));
    expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);

it('searches Provider catalogs and restores keyboard focus across selection and settings panes', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
    adapter.listModels = async () => [{ id: 'alpha', label: 'Alpha', reasoningEfforts: ['low', 'high'] }];
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('catalog search', ctx.dataDir);
    await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie }, payload: { name: 'Research', baseUrl: 'https://fixture.invalid', protocols: ['openai-responses'], models: ['alpha', 'beta', 'gamma'] } });
    browser = await chromium.launch({ headless: true }); const { page, base } = await open(ctx, browser, true);
    await page.goto(`${base}/new?w=${workspace.id}&agent=codex`);
    const model = page.getByTestId('model-menu'); await model.focus(); await page.keyboard.press('Enter');
    const search = page.getByRole('searchbox', { name: '搜索模型或 Provider' });
    expect(await search.evaluate(element => document.activeElement === element)).toBe(true);
    await search.fill('missing'); expect(await page.getByTestId('model-option').count()).toBe(0);
    await search.fill('BETA'); expect(await page.getByTestId('model-option').count()).toBe(1);
    await search.press('Enter'); await expect.poll(() => model.getAttribute('data-model')).toBe('beta');
    expect(await model.evaluate(element => document.activeElement === element)).toBe(true);
    await model.click(); await search.fill('research'); expect(await page.getByTestId('model-option').count()).toBe(3);
    await search.press('ArrowDown'); expect(await page.getByTestId('model-option').first().evaluate(element => document.activeElement === element)).toBe(true);
    // End includes actions after the model choices, including Provider settings.
    await page.keyboard.press('End');
    const manageProviders = page.getByRole('menuitem', { name: '管理 Provider', exact: true });
    expect(await manageProviders.evaluate(element => document.activeElement === element)).toBe(true);
    await page.keyboard.press('Enter'); await page.waitForURL('**/settings/providers?agent=codex');
    expect(await page.getByTestId('providers-page').isVisible()).toBe(true);
    await page.goBack();
    await expect.poll(() => {
      const location = new URL(page.url());
      return location.pathname === '/new' && location.searchParams.get('w') === workspace.id && location.searchParams.get('agent') === 'codex';
    }).toBe(true);
    await model.focus();
    await page.keyboard.press('Enter');
    const returnedSearch = page.getByRole('searchbox', { name: '搜索模型或 Provider' });
    expect(await returnedSearch.evaluate(element => document.activeElement === element)).toBe(true);
    await returnedSearch.fill('research');
    await page.keyboard.press('ArrowDown');
    expect(await page.getByTestId('model-option').first().evaluate(element => document.activeElement === element)).toBe(true);
    await page.keyboard.press('Home'); await page.keyboard.press('Enter');
    await expect.poll(() => model.getAttribute('data-model')).toBe('alpha');
    await model.click(); await page.getByRole('button', { name: '思考强度', exact: true }).click();
    await page.getByRole('menuitemradio', { name: 'high', exact: true }).click();
    expect(await page.getByTestId('reasoning-menu').textContent()).toBe('思考 high');
    expect(await page.getByTestId('reasoning-menu').evaluate(element => document.activeElement === element)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);

it('a late rejected setting cannot display its error in another conversation or replace its draft', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined; let finish: (() => void) | undefined;
  try {
    const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
    adapter.listModels = async () => [{ id: 'thinking', label: 'Thinking', reasoningEfforts: ['low', 'high'] }];
    adapter.setReasoningEffort = async () => { await new Promise<void>(resolve => { finish = resolve; }); throw new Error('旧会话的迟到失败'); };
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('settings navigation', ctx.dataDir);
    const first = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex', model: 'thinking', reasoningEffort: 'low' });
    const second = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex', model: 'thinking', reasoningEffort: 'high' });
    ctx.store.setDraft(second.id, '另一个会话的草稿', []);
    browser = await chromium.launch({ headless: true }); const { page, base } = await open(ctx, browser);
    await page.goto(`${base}/s/${first.id}`);
    await page.getByTestId('reasoning-menu').click(); await page.getByRole('menuitemradio', { name: 'high', exact: true }).click();
    await expect.poll(() => finish !== undefined).toBe(true);
    await page.getByTestId('session-row').and(page.locator(`[href="/s/${second.id}"]`)).click();
    await page.waitForURL(`**/s/${second.id}`);
    finish?.();
    await expect.poll(() => page.getByTestId('reasoning-menu').textContent()).toBe('思考 high');
    expect(await page.getByTestId('session-setting-status').count()).toBe(0);
    await expect.poll(() => page.getByTestId('composer-input').inputValue()).toBe('另一个会话的草稿');
    await expect.poll(() => page.getByTestId('send-button').isEnabled()).toBe(true);
    expect(ctx.store.getSession(first.id)?.reasoningEffort).toBe('low');
  } finally { finish?.(); await browser?.close(); await ctx.close(); }
}, 60_000);
