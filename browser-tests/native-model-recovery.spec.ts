import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { AgentAdapter } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp } from './helpers.js';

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
    await page.goto(`${base}/s/${session.id}`); await page.getByTestId('subagents-toggle').click();
    await page.getByTestId('subagent-model-settings').locator('summary').click();
    await expect.poll(() => page.getByLabel('默认子 Agent 模型').isEnabled()).toBe(true);
    await page.getByLabel('默认子 Agent 模型').selectOption('child'); await page.getByLabel('子 Agent 思考强度').selectOption('high');
    await page.getByLabel('提供可用模型 Skill').check(); await page.getByTestId('subagent-model-settings').getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => page.getByTestId('subagent-model-notice').textContent()).toContain('已保存');
    expect(ctx.store.getSession(session.id)?.model).toBe('parent');
    await page.reload(); if (!await page.getByTestId('subagent-dock').isVisible()) await page.getByTestId('subagents-toggle').click(); await page.getByTestId('subagent-model-settings').locator('summary').click();
    await expect.poll(() => page.getByLabel('默认子 Agent 模型').inputValue()).toBe('child');
    expect(await page.getByLabel('提供可用模型 Skill').isChecked()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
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
