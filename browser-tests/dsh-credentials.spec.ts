import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { settingsHost } from '../packages/server/test/fixtures/dsh-settings.js';

it('Chromium previews references, cancels keys, saves to the exact account and creates an isolated Provider', async () => {
  const host = await settingsHost(), ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const providers = host.state.namespaces[0]!.value['providers'] as Record<string, Record<string, unknown>>;
    providers['other']!['apiKeyEnv'] = 'OTHER_KEY'; providers['other']!['models'] = [{ id: 'other-model' }];
    const other = structuredClone(providers['other']);
    const defaults = structuredClone(host.state.namespaces[1]!.value);
    await ctx.dsh.save({ url: host.url, cookie: 'fixture-cookie', connectedAt: '2026-11-15T00:00:00Z' });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/settings/providers`);
    await page.getByRole('tab').filter({ hasText: 'DeepSeek' }).click();
    const ref = page.getByLabel('凭据引用 apiKeyEnv');
    await browserExpect(ref).toHaveValue('FIXTURE_KEY');
    await ref.fill('TARGET_NEW_KEY'); await page.getByRole('button', { name: '查看引用变更', exact: true }).click();
    await browserExpect(page.getByTestId('dsh-reference-preview')).toContainText(host.url);
    expect(providers['target']!['apiKeyEnv']).toBe('FIXTURE_KEY');
    await page.getByRole('button', { name: '取消引用变更' }).click();
    expect(host.calls.filter(call => call.method === 'settings/mutate')).toHaveLength(0);
    await ref.fill('TARGET_NEW_KEY'); await page.getByRole('button', { name: '查看引用变更', exact: true }).click();
    await page.getByRole('button', { name: '确认引用变更' }).click();
    await browserExpect(ref).toHaveValue('TARGET_NEW_KEY');
    const password = page.getByLabel('新的 API 密钥'); const secret = 'browser-only-fixture-key';
    await password.fill(secret); await page.getByRole('button', { name: '检查密钥保存目标' }).click();
    await browserExpect(page.getByTestId('dsh-key-preview')).toContainText('TARGET_NEW_KEY');
    expect(await page.getByTestId('dsh-key-preview').textContent()).not.toContain(secret);
    expect(host.credentials.has('TARGET_NEW_KEY')).toBe(false);
    await page.getByRole('button', { name: '取消密钥保存' }).click();
    await browserExpect(password).toHaveValue(''); expect(host.credentials.has('TARGET_NEW_KEY')).toBe(false);
    await password.fill(secret); await page.getByRole('button', { name: '检查密钥保存目标' }).click();
    await page.getByRole('button', { name: '确认保存密钥' }).click();
    await expect.poll(() => host.credentials.get('TARGET_NEW_KEY')).toBe(secret);
    await browserExpect(password).toHaveValue('');
    expect(host.credentials.get('FIXTURE_KEY')).toBe('original fixture key');
    expect(host.credentials.get('OTHER_KEY')).toBe('other fixture key');
    await page.getByLabel('DSH Provider', { exact: true }).selectOption('other');
    await browserExpect(ref).toHaveValue('OTHER_KEY'); await browserExpect(password).toHaveValue('');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '新增 Provider', exact: true }).click();
    const create = page.getByTestId('provider-create-form');
    await create.getByLabel('Provider 名称', { exact: true }).fill('自部署');
    await create.getByLabel('Base URL', { exact: true }).fill('https://third.example/v1');
    await create.getByLabel('模型 ID', { exact: true }).fill('third-model, fourth-model');
    const firstModel = create.getByRole('group', { name: 'third-model', exact: true });
    await firstModel.getByLabel('输入类型', { exact: true }).selectOption('text-image');
    await firstModel.getByLabel('最大输出 tokens', { exact: true }).fill('65536');
    const thirdSecret = 'fixture-third-key-with-hyphens';
    const createKey = create.getByLabel('API Key', { exact: true });
    await browserExpect(createKey).toHaveAttribute('type', 'password');
    await createKey.fill(thirdSecret);
    await browserExpect(create.getByLabel('接口协议', { exact: true })).toBeHidden();
    await browserExpect(create.getByLabel('独立凭据引用', { exact: true })).toHaveCount(0);
    expect(await create.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const writesBefore = host.calls.filter(call => call.method === 'settings/mutate').length;
    host.rejectCredentials(true);
    await create.getByRole('button', { name: '创建 Provider', exact: true }).click();
    await browserExpect(create.getByRole('alert')).toHaveText('Provider 已创建。DSH 未确认密钥保存，请重试。');
    await browserExpect(create.getByLabel('Provider 名称', { exact: true })).toBeDisabled();
    expect(await create.getByRole('alert').textContent()).not.toContain(thirdSecret);
    host.rejectCredentials(false);
    await create.getByRole('button', { name: '重试保存密钥', exact: true }).click();
    await browserExpect(create).toHaveCount(0);
    const providerSelect = page.getByLabel('DSH Provider', { exact: true });
    await browserExpect(providerSelect.locator('option:checked')).toHaveText('自部署');
    const third = await providerSelect.inputValue();
    const thirdProfile = (host.state.namespaces[0]!.value['providers'] as Record<string, Record<string, unknown>>)[third]!;
    expect(thirdProfile).toMatchObject({ displayName: '自部署', baseURL: 'https://third.example/v1', api: 'openai-completions', models: [{ id: 'third-model', input: ['text', 'image'], maxTokens: 65536 }, { id: 'fourth-model' }] });
    const reference = String(thirdProfile['apiKeyEnv']);
    expect(reference).toMatch(/^WEBDCC_[A-F0-9]+$/);
    expect(host.calls.filter(call => call.method === 'settings/mutate')).toHaveLength(writesBefore + 1);
    expect(host.credentials.get(reference)).toBe(thirdSecret);
    expect((host.state.namespaces[0]!.value['providers'] as Record<string, unknown>)['other']).toEqual(other);
    expect(host.state.namespaces[1]!.value).toEqual(defaults);
    const database = (ctx.store as unknown as { db: { serialize: () => Buffer } }).db.serialize();
    expect(database.includes(Buffer.from(secret))).toBe(false);
    expect(database.includes(Buffer.from(thirdSecret))).toBe(false);
    await page.reload(); await page.getByRole('tab').filter({ hasText: 'DeepSeek' }).click();
    await providerSelect.selectOption(third);
    await browserExpect(ref).toHaveValue(reference); await browserExpect(password).toHaveValue('');
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); await host.close(); }
}, 60_000);

it('Codex and Claude Code use the same setup fields with their own default protocols', async () => {
  const ctx = await createSourceTestApp();
  let browser: Browser | undefined;
  try {
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/settings/providers`);
    const start = () => page.getByRole('button', { name: '新增 Provider', exact: true }).click();
    const form = page.getByTestId('provider-create-form');
    await start();
    await form.getByLabel('Provider 名称').fill('unsaved Codex draft');
    await page.getByRole('tab', { name: /Claude Code/ }).click();
    await browserExpect(form.getByLabel('Provider 名称')).toHaveValue('');

    for (const [tab, protocol] of [['Claude Code', 'anthropic-messages'], ['Codex', 'openai-responses']] as const) {
      if (tab === 'Codex') {
        await page.getByRole('tab', { name: /Codex/ }).click();
        await start();
      }
      await form.getByLabel('Provider 名称').fill(`${tab} fixture`);
      await form.getByLabel('Base URL', { exact: true }).fill('https://local-fixture.example/v1');
      await form.getByLabel('模型 ID', { exact: true }).fill('fixture-model');
      const secret = 'fixture-provider-secret';
      await form.getByLabel('API Key', { exact: true }).fill(secret);
      await browserExpect(form.getByRole('checkbox', { name: /OpenAI Responses/ })).toBeHidden();
      const response = page.waitForResponse(result => result.request().method() === 'POST' && result.url().endsWith('/api/providers'));
      await form.getByRole('button', { name: '创建 Provider' }).click();
      const result = await response;
      expect(result.ok()).toBe(true);
      expect(await result.text()).not.toContain(secret);
      expect(await result.json()).toMatchObject({ name: `${tab} fixture`, protocols: [protocol], models: ['fixture-model'], hasKey: true });
      await browserExpect(form).toHaveCount(0);
    }
  } finally { await browser?.close(); await ctx.close(); }
});
