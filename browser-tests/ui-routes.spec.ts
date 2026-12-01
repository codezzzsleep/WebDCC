import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([390, 840, 1440])('keeps every settings route, all three session interfaces and the main navigation usable at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const seeds = [];
    for (const agent of ['codex', 'claude-code', 'dsh']) {
      const seeded = await seedWorkspaceAndSession(ctx, agent); seeds.push({ ...seeded, agent });
      ctx.store.appendEvent({ sessionId: seeded.sessionId, turnId: 'review', itemKey: 'user', kind: 'user.message', data: { text: '请保留原生能力，并把结果交付给我。' } });
      ctx.store.appendEvent({ sessionId: seeded.sessionId, turnId: 'review', itemKey: 'answer', kind: 'assistant.message', data: { text: '## 已完成\n\n正文可继续阅读。\n\n[交付报告](deliverables/report.md)', phase: 'final' } });
      ctx.store.appendEvent({ sessionId: seeded.sessionId, turnId: 'review', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    }
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 960 } }); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const evidence = process.env['WDCC_UI_EVIDENCE_DIR'];
    const snapshot = async (name: string): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (evidence) await page.screenshot({ path: join(evidence, `${name}-${width}.png`) });
    };
    await page.goto(`${base}/new`); await browserExpect(page.getByTestId('new-session-input')).toBeVisible(); await snapshot('new-session');
    for (const seed of seeds) {
      await page.goto(`${base}/s/${seed.sessionId}`); await browserExpect(page.getByRole('heading', { name: '已完成', exact: true })).toBeVisible();
      await page.getByTestId('composer-input').fill(`${seed.agent} 原始草稿`); await snapshot(`conversation-${seed.agent}`);
      await page.getByTestId('open-outline').click(); await browserExpect(page.getByTestId('conversation-outline').locator('.outline-entry')).toHaveCount(1); await snapshot(`outline-${seed.agent}`);
      await page.getByRole('button', { name: '关闭对话目录', exact: true }).click();
      await revealSessionInfo(page); await browserExpect(page.getByTestId('subagent-dock')).toBeVisible();
      await snapshot(`information-${seed.agent}`); await page.getByRole('button', { name: '收起会话信息', exact: true }).click();
      await browserExpect(page.getByTestId('composer-input')).toHaveValue(`${seed.agent} 原始草稿`);
    }
    for (const route of ['providers', 'watchdog', 'extensions', 'diagnostics', 'capabilities', 'native-events']) {
      await page.goto(`${base}/settings/${route}`); await browserExpect(page.locator('.settings-navigation')).toBeVisible();
      await browserExpect(page.locator('main h1')).toBeVisible(); await snapshot(`settings-${route}`);
      await page.evaluate(() => localStorage.setItem('wdcc:theme', 'dark')); await page.reload();
      await browserExpect(page.locator('html')).toHaveAttribute('data-theme', 'dark'); await browserExpect(page.locator('main h1')).toBeVisible();
      await snapshot(`settings-${route}-dark`);
      await page.evaluate(() => localStorage.setItem('wdcc:theme', 'light')); await page.reload();
    }
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 90_000);
