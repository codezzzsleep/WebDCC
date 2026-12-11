import { chromium, type Browser } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { AgentAdapter } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp, revealSubagents } from './helpers.js';

it('lets users choose independent child defaults and optional skills in the compact inspector', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
    adapter.codexSubagentModels = async () => ({ version: '0.172.0', models: [{ id: 'parent', label: 'Parent' }, { id: 'child', label: 'Child', reasoningEfforts: ['low', 'high'] }] });
    adapter.nativeState = async () => ({ transport: 'live', turnActive: false, thread: { status: { type: 'idle' } } });
    ctx.manager.registerAdapter(adapter); const w = ctx.store.createWorkspace('model UI', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: w.id, agent: 'codex', model: 'parent' });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } }); await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice(10), url: base }]);
    await page.goto(`${base}/s/${session.id}`); await revealSubagents(page);
    await page.getByTestId('subagent-model-settings').locator('summary').click();
    await expect.poll(() => page.getByLabel('默认子 Agent 模型').isEnabled()).toBe(true);
    await page.getByLabel('默认子 Agent 模型').selectOption('child'); await page.getByLabel('子 Agent 思考强度').selectOption('high');
    await page.getByLabel('提供可用模型 Skill').check(); await page.getByTestId('subagent-model-settings').getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => page.getByTestId('subagent-model-notice').textContent()).toContain('已保存');
    expect(ctx.store.getSession(session.id)?.model).toBe('parent');
    await page.reload(); await revealSubagents(page); await page.getByTestId('subagent-model-settings').locator('summary').click();
    await expect.poll(() => page.getByLabel('默认子 Agent 模型').inputValue()).toBe('child');
    expect(await page.getByLabel('提供可用模型 Skill').isChecked()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);

it.each([1280, 390])('offers readable Provider continuation before a failure, explains context/cache changes, and preserves the source (%spx)', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    let sends = 0;
    const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
    adapter.send = async () => { sends++; }; ctx.manager.registerAdapter(adapter);
    const w = ctx.store.createWorkspace('readable Provider choice', ctx.dataDir);
    const providers: { id: string }[] = [];
    for (const name of ['Original', 'Destination']) {
      const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie },
        payload: { name, baseUrl: 'https://fixture.invalid/v1', protocols: ['openai-responses'], models: [name === 'Original' ? 'parent' : 'target'], apiKey: 'fixture-key' } });
      providers.push(response.json());
    }
    const session = await ctx.manager.createSession({ workspaceId: w.id, agent: 'codex', providerId: providers[0]!.id, model: 'parent' });
    ctx.store.appendEvent({ sessionId: session.id, turnId: 'previous', itemKey: 'original-tool-result', kind: 'tool.call',
      data: { name: 'Read', status: 'completed', input: { path: '/proof' }, output: 'ORIGINAL_RESULT_488' } });
    ctx.store.setDraft(session.id, 'keep my unsent work', []);
    const before = ctx.store.allEvents(session.id), source = ctx.store.getSession(session.id);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 844 } }); await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice(10), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    expect(await page.getByTestId('error-card').count()).toBe(0);
    // The composer is rendered before session metadata has hydrated. Wait for
    // this session's model before exercising its Harness-specific menu.
    await expect.poll(() => page.getByTestId('model-menu').getAttribute('data-model')).toBe('parent');
    await page.getByTestId('model-menu').click();
    await page.getByTestId('model-option').first().focus(); await page.keyboard.press('End');
    expect(await page.getByTestId('readable-provider-choice').evaluate(element => element === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '用可读历史切换 Provider' });
    await expect.poll(() => dialog.isVisible()).toBe(true);
    expect(await dialog.getByTestId('readable-context-notice').textContent()).toContain('模型缓存可能无法复用');
    expect(await dialog.getByTestId('readable-context-notice').textContent()).toContain('旧推理状态不会继承');
    await page.keyboard.press('Escape');
    expect(await dialog.count()).toBe(0); expect(ctx.store.listSessions().filter(s => s.parentId === session.id)).toHaveLength(0);
    expect(await page.getByTestId('model-menu').evaluate(element => element === document.activeElement)).toBe(true);
    await page.getByTestId('model-menu').click(); await page.getByTestId('readable-provider-choice').click();
    await dialog.getByLabel('接续 Provider').selectOption(providers[1]!.id);
    expect(await dialog.getByLabel('接续模型').inputValue()).toBe('target');
    mkdirSync('.artifacts/readable-provider-choice', { recursive: true });
    await page.screenshot({ path: `.artifacts/readable-provider-choice/${width}.png`, fullPage: true });
    await page.route('**/native/readable-continuation', async route => { await route.fetch(); await route.abort('connectionreset'); });
    await dialog.getByRole('button', { name: '准备接续草稿' }).click();
    await expect.poll(() => ctx.store.listSessions().filter(s => s.parentId === session.id).length).toBe(1);
    await page.reload(); await page.getByTestId('model-menu').click(); await page.getByTestId('readable-provider-choice').click();
    await dialog.getByRole('button', { name: '查询接续结果' }).click();
    await dialog.getByTestId('readable-continuation-link').click();
    await expect.poll(() => page.getByTestId('composer-input').inputValue()).toContain('索引文件');
    expect(await page.getByTestId('readable-continuation-dialog').count()).toBe(0);
    const linked = ctx.store.listSessions().find(s => s.parentId === session.id)!;
    expect(linked).toMatchObject({ providerId: providers[1]!.id, model: 'target' });
    expect(linked.nativeId).not.toBe(source?.nativeId);
    expect(ctx.store.allEvents(linked.id).some(event => event.kind === 'user.message')).toBe(false);
    expect(sends).toBe(0); expect(ctx.store.listSessions().filter(s => s.parentId === session.id)).toHaveLength(1);
    expect(ctx.store.allEvents(session.id)).toEqual(before);
    const current = ctx.store.getSession(session.id)!;
    expect(current).toEqual(source);
    expect(ctx.store.getDraft(session.id).text).toBe('keep my unsent work');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Browsing and preparing a continuation leave both sessions unsent. Only
    // an explicit send changes recent-use ordering, on the destination alone.
    expect(linked.lastUsedAt).toBeUndefined();
    await expect.poll(() => page.getByTestId('send-button').isEnabled()).toBe(true);
    await page.getByTestId('send-button').click();
    await expect.poll(() => sends).toBe(1);
    expect(ctx.store.getSession(linked.id)?.lastUsedAt).toEqual(expect.any(String));
    expect(ctx.store.getSession(session.id)).toEqual(source);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);

it.each([1280, 390])('recovers an encrypted-history failure through a new readable draft and finds a lost result after refresh (%spx)', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const w = ctx.store.createWorkspace('cipher recovery', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: w.id, agent: 'codex', model: 'destination' });
    ctx.store.appendEvent({ sessionId: session.id, turnId: 'failed', itemKey: 'error-cipher', kind: 'error', data: { message: '{"code":"invalid_encrypted_content"}' } });
    await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie }, payload: { name: 'Destination', baseUrl: 'https://fixture.invalid/v1', protocols: ['openai-responses'], models: ['destination'], apiKey: 'fixture-key' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 844 } }); await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice(10), url: base }]);
    await page.goto(`${base}/s/${session.id}`); await page.getByRole('button', { name: '用可读记录接续' }).click();
    await page.route('**/native/readable-continuation', async route => { await route.fetch(); await route.abort('connectionreset'); });
    await page.getByRole('button', { name: '准备接续草稿' }).click();
    await expect.poll(() => ctx.store.listSessions().filter(s => s.parentId === session.id).length).toBe(1);
    await page.reload(); await page.getByRole('button', { name: '用可读记录接续' }).click();
    await page.getByRole('button', { name: '查询接续结果' }).click();
    await page.getByTestId('readable-continuation-link').click(); await page.waitForURL('**/s/**');
    await expect.poll(() => page.getByTestId('composer-input').inputValue()).toContain('索引文件');
    const linked = ctx.store.listSessions().find(s => s.parentId === session.id)!;
    expect(ctx.store.allEvents(linked.id).some(event => event.kind === 'user.message')).toBe(false);
    expect(ctx.store.listSessions().filter(s => s.parentId === session.id)).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);
