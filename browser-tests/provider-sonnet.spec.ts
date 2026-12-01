import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it('edits, reloads and clears only the Claude Sonnet mapping while keeping main model and Provider routes', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const headers = { cookie: ctx.cookie };
    const created = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers, payload: {
      name: 'Claude mapping', baseUrl: 'https://claude.invalid', protocols: ['anthropic-messages'], models: ['provider-opus', 'provider-sonnet'], apiKey: 'fixture-key',
    } });
    const provider = created.json<{ id: string }>();
    const workspace = ctx.store.createWorkspace('Sonnet mapping', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'claude-code', providerId: provider.id, model: 'provider-opus' });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const open = async () => {
      await page.goto(`${base}/settings/providers`);
      await page.getByRole('tab', { name: /Claude Code/ }).click();
      const card = page.getByTestId(`provider-${provider.id}`);
      await card.locator('.provider-tree-head').click();
      await card.getByRole('button', { name: '编辑 Provider', exact: true }).click();
      return card;
    };
    let card = await open();
    const field = () => card.getByRole('textbox', { name: 'Sonnet 模型 ID（可选）' });
    await field().fill('provider-sonnet');
    await card.getByRole('button', { name: '保存 Provider', exact: true }).click();
    await expect.poll(() => ctx.manager.optionsProvider(provider.id)?.claudeSonnetModel).toBe('provider-sonnet');
    card = await open(); expect(await field().inputValue()).toBe('provider-sonnet');
    expect(ctx.store.getSession(session.id)?.model).toBe('provider-opus');
    expect(ctx.manager.optionsProvider(provider.id)).toMatchObject({ baseUrl: 'https://claude.invalid', apiKey: 'fixture-key' });
    await field().fill(''); await card.getByRole('button', { name: '保存 Provider', exact: true }).click();
    await expect.poll(() => ctx.manager.optionsProvider(provider.id)?.claudeSonnetModel).toBeUndefined();
    card = await open(); expect(await field().inputValue()).toBe('');
    expect(ctx.store.getSession(session.id)?.model).toBe('provider-opus');
  } finally { await browser?.close(); await ctx.close(); }
});
