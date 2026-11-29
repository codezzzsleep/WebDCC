import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('%s keeps normal composition compact and its controls reachable at 1920, 1365 and 390', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const adapter = new FakeAdapter({ id: agent });
    adapter.inputModes = async () => ({ modes: [], observedMode: null, reason: 'No native mode catalog yet' });
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('项目', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent });
    const original = ctx.store.allEvents(session.id);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    for (const width of [1920, 1365, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const input = page.getByTestId('composer-input'); await input.fill('保留我的输入\n第二行');
      await browserExpect(page.locator('.composer-settings')).toHaveCount(0);
      await browserExpect(page.getByTestId('composer-settings-help')).toHaveCount(0);
      await browserExpect(page.getByTestId('codex-work-mode-state')).toHaveCount(0);
      if (agent === 'codex') {
        const execution = page.getByTestId('codex-input-mode');
        await browserExpect(execution).toHaveText('执行方式');
        await execution.click();
        await browserExpect(page.getByRole('menu', { name: '执行方式', exact: true })).toBeInViewport();
        await browserExpect(page.getByRole('menuitemradio', { name: '保持当前方式', exact: true })).toBeEnabled();
        await browserExpect(page.getByRole('menuitemradio', { name: '先做计划', exact: true })).toBeDisabled();
        await page.keyboard.press('Escape');
      }
      await page.getByTestId('model-menu').click(); await browserExpect(page.getByTestId('model-option').first()).toBeVisible(); await page.keyboard.press('Escape');
      await page.getByTestId('access-mode').click(); await browserExpect(page.getByRole('menu')).toBeVisible(); await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '添加附件', exact: true }).click();
      await browserExpect(page.getByRole('menuitem', { name: '添加图片', exact: true })).toBeVisible(); await page.keyboard.press('Escape');
      await browserExpect(input).toHaveValue('保留我的输入\n第二行'); await browserExpect(page.getByTestId('send-button')).toBeEnabled();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth); expect(overflow).toBe(false);
      const evidence = process.env['WDCC_ARCHIVE_COMPOSER_EVIDENCE_DIR'];
      if (evidence) await page.screenshot({ path: join(evidence, `composer-${agent}-${width}.png`) });
    }
    expect(ctx.store.allEvents(session.id)).toEqual(original);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
