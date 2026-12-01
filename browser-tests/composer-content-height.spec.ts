import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('%s grows for four rendered lines, wrapping, paste and restored drafts, then shrinks', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${base}/s/${sessionId}`); const field = page.getByTestId('composer-input'); await browserExpect(field).toBeEnabled();
    const fitsFourLines = () => field.evaluate(element => element.clientHeight >= Math.ceil(parseFloat(getComputedStyle(element).lineHeight) * 4)
      && element.scrollHeight <= element.clientHeight + 1);
    await field.fill('one line'); const short = await field.evaluate(element => element.clientHeight);
    const four = '第一行写需求\n第二行补充条件\n第三行写验收\n第四行必须看见';
    await field.fill(four);
    await expect.poll(() => field.evaluate(element => element.clientHeight)).toBeGreaterThan(short * 3);
    expect(await field.evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
    await field.fill('自动折行的文字需要撑开输入框。'.repeat(24));
    await expect.poll(() => field.evaluate(element => element.clientHeight)).toBeGreaterThan(short);
    await page.setViewportSize({ width: 390, height: 800 });
    await expect.poll(() => field.evaluate(element => element.clientHeight)).toBeGreaterThan(90);
    const long = '足够长的正文\n'.repeat(40); await field.fill(long);
    await expect.poll(() => field.evaluate(element => element.scrollHeight > element.clientHeight + 10 && getComputedStyle(element).overflowY === 'auto')).toBe(true);
    expect(await field.evaluate(element => element.clientHeight)).toBeLessThanOrEqual(240);
    await field.fill(four); await page.waitForTimeout(500); await page.reload();
    await browserExpect(field).toHaveValue(four);
    await expect.poll(fitsFourLines).toBe(true);
    expect(await page.getByTestId('send-button').isVisible()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    mkdirSync('.artifacts/ui-defects', { recursive: true });
    await page.screenshot({ path: `.artifacts/ui-defects/composer-${agent}-390.png`, fullPage: true });
    await field.fill('短'); await expect.poll(() => field.evaluate(element => element.clientHeight)).toBeLessThan(40);
    await field.press('Shift+Enter'); await field.press('Shift+Enter'); await field.press('Shift+Enter'); await field.type('fourth');
    await expect.poll(fitsFourLines).toBe(true);
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'user.message')).toBe(false);
    expect(errors).toEqual([]);
  } finally { await browser?.close();await ctx.close(); }
}, 45_000);
