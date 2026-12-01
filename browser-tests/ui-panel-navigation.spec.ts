import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([390, 1440])('switches directory/artifacts to information and restores header focus after Escape at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await page.getByTestId('composer-input').fill('始终保留原始草稿');
    for (const [trigger, panel, title] of [['open-outline', 'conversation-outline', '对话目录'], ['open-artifacts', 'artifact-catalog', '成果']] as const) {
      await page.getByTestId(trigger).click(); await browserExpect(page.getByTestId(panel)).toBeVisible();
      await page.getByTestId('subagents-toggle').click();
      await browserExpect(page.getByTestId('subagent-dock')).toBeVisible(); await browserExpect(page.getByTestId(panel)).toHaveCount(0);
      await page.getByRole('button', { name: '收起会话信息', exact: true }).click();
      await page.getByTestId(trigger).click(); await page.getByTestId(panel).getByRole('button', { name: `关闭${title}`, exact: true }).focus(); await page.keyboard.press('Escape');
      await browserExpect(page.getByTestId(panel)).toHaveCount(0); await browserExpect(page.getByTestId(trigger)).toBeFocused();
      await browserExpect(page.getByTestId('composer-input')).toHaveValue('始终保留原始草稿');
      expect(await page.getByTestId(trigger).getAttribute('aria-label')).toBe(title);
    }
  } finally { await browser?.close(); await ctx.close(); }
});
