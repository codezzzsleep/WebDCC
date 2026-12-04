import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([{ width: 390, height: 900 }, { width: 390, height: 640 }, { width: 1365, height: 900 }])('keeps artifact paths and source controls inside each card at $width × $height', async viewport => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    ctx.store.updateSession(sessionId, { title: '成果目录布局验证' });
    const text = Array.from({ length: 4 }, (_, i) => `[交付文件 ${i}](deliverables/${i === 3 ? '较长名称的最终交付文档与完整说明' : `交付文件-${i}`}.md)`).join('\n\n');
    const answer = ctx.store.appendEvent({ sessionId, turnId: 'delivery', itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text } });
    ctx.store.appendEvent({ sessionId, turnId: 'delivery', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const before = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}?dock=artifacts`);
    const catalog = page.getByTestId('artifact-catalog');
    await browserExpect(catalog.locator('.artifact-tile')).toHaveCount(4);
    for (const tile of await catalog.locator('.artifact-tile').all()) {
      const bounds = await tile.evaluate(el => {
        const card = el.getBoundingClientRect();
        return { cardBottom: card.bottom, contentBottom: Math.max(...[...el.querySelectorAll('strong, small, button')].map(child => child.getBoundingClientRect().bottom)) };
      });
      expect(bounds.contentBottom).toBeLessThanOrEqual(bounds.cardBottom + 1);
    }
    const locate = catalog.locator('.artifact-tile').last().getByRole('button', { name: '定位原消息', exact: true });
    await locate.scrollIntoViewIfNeeded(); await browserExpect(locate).toBeInViewport();
    if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `artifact-cards-${viewport.width}-${viewport.height}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await locate.click(); await browserExpect(catalog).toHaveCount(0);
    await browserExpect(page.locator(`[data-event-seq="${answer.seq}"]`)).toBeVisible();
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
