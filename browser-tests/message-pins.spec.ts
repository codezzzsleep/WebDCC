import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([{ agent: 'codex', width: 1280 }, { agent: 'claude-code', width: 390 }, { agent: 'dsh', width: 1280 }])('pins $agent messages persistently with a bounded list at $width px', async ({ agent, width }) => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const other = await seedWorkspaceAndSession(ctx, agent);
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'input', kind: 'user.message', data: { text: '保留这条重要要求，稍后快速返回。' } });
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'answer', kind: 'assistant.message', data: { text: '这是需要保留的回答。' + '中文与 long/path/'.repeat(25) } });
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'done', kind: 'turn.completed', data: { status: 'completed' } });
    const before = ctx.store.allEvents(sessionId), base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const context = await browser.newContext({ viewport: { width, height: 844 } });
    await context.addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const page = await context.newPage(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${base}/s/${sessionId}`);
    const userPin = page.getByTestId('user-message').getByRole('button', { name: '置顶消息', exact: true });
    await browserExpect(userPin).toBeEnabled(); await userPin.click();
    const strip = page.getByTestId('pinned-messages'); await browserExpect(strip).toContainText('置顶（1）');
    await page.getByTestId('assistant-message').getByRole('button', { name: '置顶消息', exact: true }).click();
    await browserExpect(strip).toContainText('置顶（2）');
    expect((await page.getByTestId('assistant-message').getByTestId('message-pin').boundingBox())!.width).toBeLessThan(90);
    await page.reload(); await browserExpect(strip).toContainText('置顶（2）');
    await browserExpect(page.getByTestId('user-message').getByTestId('message-pin')).toHaveAttribute('aria-pressed', 'true');
    const fresh = await context.newPage(); await fresh.goto(`${base}/s/${sessionId}`);
    await browserExpect(fresh.getByTestId('pinned-messages')).toContainText('置顶（2）');
    await page.bringToFront(); const count = strip.getByRole('button', { name: '置顶（2）' }); await count.click();
    const list = strip.locator('.pinned-message-list'); await browserExpect(list).toBeVisible();
    const geometry = await list.evaluate(el => {
      const rect = el.getBoundingClientRect(), bar = document.querySelector('.pinned-message-bar')!.getBoundingClientRect();
      return { left: rect.left, right: rect.right, bottom: rect.bottom, height: rect.height, barHeight: bar.height,
        textWidths: [...el.querySelectorAll('.pinned-message-jump > span')].map(item => item.getBoundingClientRect().width),
        overflow: el.scrollWidth > el.clientWidth + 1 };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0); expect(geometry.right).toBeLessThanOrEqual(width);
    expect(geometry.bottom).toBeLessThan(844); expect(geometry.height).toBeLessThanOrEqual(341); expect(geometry.barHeight).toBeLessThan(50);
    expect(geometry.textWidths.every(value => value > 100)).toBe(true); expect(geometry.overflow).toBe(false);
    const evidence = process.env['WDCC_PIN_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, `pins-${agent}-${width}.png`) });
    if (width === 390) {
      await page.setViewportSize({ width, height: 420 });
      await browserExpect(list).toBeInViewport();
      const small = await list.boundingBox(); expect(small!.y + small!.height).toBeLessThan(420);
      expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      if (evidence) await page.screenshot({ path: join(evidence, `pins-${agent}-390-short.png`) });
      await page.setViewportSize({ width, height: 844 });
    }
    await page.keyboard.press('Escape'); await browserExpect(list).toBeHidden(); await browserExpect(count).toBeFocused();
    await count.click(); await list.getByRole('button', { name: '取消置顶消息', exact: true }).first().click();
    await browserExpect(strip).toContainText('置顶（1）'); await browserExpect(fresh.getByTestId('pinned-messages')).toContainText('置顶（1）');
    await page.goto(`${base}/s/${other.sessionId}`); await browserExpect(page.getByTestId('pinned-messages')).toHaveCount(0);
    await page.goto(`${base}/s/${sessionId}`); await browserExpect(strip).toContainText('置顶（1）');
    await page.getByTestId('user-message').getByRole('button', { name: '取消置顶消息', exact: true }).click();
    await browserExpect(strip).toHaveCount(0); await browserExpect(fresh.getByTestId('pinned-messages')).toHaveCount(0);
    expect(ctx.store.allEvents(sessionId)).toEqual(before); expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 35_000);

it('locates an unloaded pinned message, restores the reading position and draft, and reports failed changes', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    let firstSeq = 0;
    for (let index = 0; index < 160; index++) {
      const user = ctx.store.appendEvent({ sessionId, turnId: `turn-${index}`, itemKey: 'input', kind: 'user.message', data: { text: index === 0 ? '最早的原始要求' : `原消息 ${index}` } });
      if (index === 0) firstSeq = user.seq;
      ctx.store.appendEvent({ sessionId, turnId: `turn-${index}`, itemKey: 'answer', kind: 'assistant.message', data: { text: `原始回答 ${index}` } });
      ctx.store.appendEvent({ sessionId, turnId: `turn-${index}`, itemKey: 'done', kind: 'turn.completed', data: { status: 'completed' } });
    }
    ctx.store.setMessagePin(sessionId, firstSeq, true);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await browserExpect(page.getByTestId('pinned-messages')).toContainText('置顶（1）');
    await browserExpect(page.getByTestId('user-message').filter({ hasText: '原消息 159' })).toBeInViewport();
    expect(await page.locator(`[data-event-seq="${firstSeq}"]`).count()).toBe(0);
    const input = page.getByTestId('composer-input'); await input.fill('保留未发送草稿');
    await page.locator('.pinned-preview').click();
    await browserExpect(page.locator(`[data-event-seq="${firstSeq}"]`)).toBeFocused();
    await browserExpect(page.locator(`[data-event-seq="${firstSeq}"]`)).toContainText('最早的原始要求');
    await browserExpect(input).toHaveValue('保留未发送草稿');
    await page.getByRole('button', { name: '返回原位置', exact: true }).click();
    await browserExpect(page.getByTestId('user-message').filter({ hasText: '原消息 159' })).toBeInViewport();
    await browserExpect(input).toHaveValue('保留未发送草稿');
    await page.route(`**/api/sessions/${sessionId}/pins/*`, route => route.fulfill({ status: 503, json: { message: '置顶暂时不可用' } }));
    await page.getByTestId('user-message').filter({ hasText: '原消息 159' }).getByTestId('message-pin').click();
    await browserExpect(page.getByTestId('pinned-messages').getByRole('alert')).toContainText('置顶暂时不可用');
    expect(ctx.store.messagePins(sessionId).entries).toHaveLength(1);
    await browserExpect(page.getByTestId('user-message').filter({ hasText: '原消息 159' }).getByTestId('message-pin')).toHaveAttribute('aria-pressed', 'false');
  } finally { await browser?.close(); await ctx.close(); }
}, 35_000);
