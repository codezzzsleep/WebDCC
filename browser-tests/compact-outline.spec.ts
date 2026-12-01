import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([390, 720, 1440])('keeps long prompts in a small rail, loads original text only on hover and locates the source at %s', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const original = '第一条完整 prompt\r\n' + '原始输入文字\n'.repeat(600) + 'ORIGINAL-END'; let firstSeq = 0;
    for (let index = 0; index < 110; index++) {
      const input = ctx.store.appendEvent({ sessionId, turnId: `turn-${index}`, itemKey: 'input', kind: 'user.message', data: { text: index === 0 ? original : `短输入 ${index}` } });
      if (index === 0) firstSeq = input.seq;
      ctx.store.appendEvent({ sessionId, turnId: `turn-${index}`, itemKey: 'answer', kind: 'assistant.message', data: { text: `回复 ${index}` } });
      ctx.store.appendEvent({ sessionId, turnId: `turn-${index}`, itemKey: 'done', kind: 'turn.completed', data: { status: 'completed' } });
    }
    const saved = ctx.store.allEvents(sessionId), base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const height = width === 720 ? 450 : 844;
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390 });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const originals: string[] = [];
    page.on('request', request => { if (/\/inputs\/\d+$/.test(request.url())) originals.push(request.url()); });
    await page.goto(`${base}/s/${sessionId}`); const draft = page.getByTestId('composer-input'); await draft.fill('未发送草稿');
    await page.getByTestId('open-outline').click(); const outline = page.getByTestId('conversation-outline'); await browserExpect(outline.locator('.outline-entry').first()).toBeVisible(); await browserExpect(outline.locator('input')).toHaveCount(0); await browserExpect(outline.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
    const bounds = await outline.boundingBox(); expect(bounds!.width).toBeLessThanOrEqual(76); await browserExpect(draft).toBeVisible();
    const marks = outline.locator('.outline-entry'); await browserExpect(marks).toHaveCount(50);
    const heights = await marks.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().height));
    expect(Math.max(...heights)).toBeLessThanOrEqual(width < 768 ? 24 : 16); expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1);
    expect(originals).toEqual([]); await marks.first().hover(); const bubble = page.getByRole('tooltip');
    await browserExpect(bubble.locator('.outline-prompt-text')).toHaveText(original);
    expect(originals).toHaveLength(1); expect(originals[0]).toBe(`${base}/api/sessions/${sessionId}/inputs/${firstSeq}`);
    const box = await bubble.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(width); expect(box!.y + box!.height).toBeLessThanOrEqual(height); expect(box!.width).toBeLessThanOrEqual(300); expect(box!.height).toBeLessThanOrEqual(220);
    await bubble.hover(); await bubble.locator('.outline-prompt-text').evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await bubble.locator('.outline-prompt-text').textContent()).toBe(original);
    const evidence = process.env['WDCC_COMPACT_OUTLINE_EVIDENCE_DIR']; if (evidence) await page.screenshot({ path: join(evidence, `outline-${width}.png`) });
    await page.getByTestId('open-outline').hover(); await browserExpect(bubble).toHaveCount(0);
    await marks.nth(1).focus(); await browserExpect(bubble).toContainText('短输入 1'); expect(originals).toHaveLength(1);
    await page.getByTestId('open-outline').hover(); await page.getByTestId('open-outline').focus();
    await outline.locator('.browser-list').evaluate(el => { el.scrollTop = el.scrollHeight; }); await browserExpect(marks).toHaveCount(100);
    await outline.locator('.browser-list').evaluate(el => { el.scrollTop = 0; });
    await marks.first().click();
    if (width === 390) await page.getByRole('tooltip').getByRole('button', { name: '定位原消息' }).click();
    await browserExpect(page.locator(`[data-event-seq="${firstSeq}"].highlight`)).toBeVisible();
    await browserExpect(draft).toHaveValue('未发送草稿'); await page.getByRole('button', { name: '返回原位置' }).click();
    await browserExpect(draft).toHaveValue('未发送草稿'); expect(ctx.store.allEvents(sessionId)).toEqual(saved);
  } finally { await browser?.close(); await ctx.close(); }
}, 35_000);

it('updates saved input marks through WebSocket without a search or refresh control', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.appendEvent({ sessionId, itemKey: 'first', kind: 'user.message', data: { text: '第一条' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await page.getByTestId('open-outline').click();
    const outline = page.getByTestId('conversation-outline'); await browserExpect(outline.locator('.outline-entry')).toHaveCount(1);
    const input = ctx.store.appendEvent({ sessionId, itemKey: 'latest', kind: 'user.message', data: { text: '新保存的输入' } });
    for (const socket of ctx.app.websocketServer.clients) socket.send(JSON.stringify({ op: 'event', event: input }));
    await browserExpect(outline.locator('.outline-entry')).toHaveCount(2);
    await browserExpect(outline.getByRole('button', { name: /新保存的输入/ })).toBeVisible();
    await browserExpect(outline.locator('input')).toHaveCount(0); await browserExpect(outline.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0);
  } finally { await browser?.close(); await ctx.close(); }
});

it('cancels an old prompt read when a new mark is previewed and exposes lookup failures', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    const first = ctx.store.appendEvent({ sessionId, itemKey: 'first', kind: 'user.message', data: { text: 'OLDER-PROMPT-'.repeat(300) } });
    const second = ctx.store.appendEvent({ sessionId, itemKey: 'second', kind: 'user.message', data: { text: 'NEWER-PROMPT-'.repeat(300) } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.route(`**/inputs/${first.seq}`, async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }).catch(() => undefined); });
    await page.goto(`${base}/s/${sessionId}`); await page.getByTestId('open-outline').click();
    const marks = page.getByTestId('conversation-outline').locator('.outline-entry'); await browserExpect(marks).toHaveCount(2);
    const requested = page.waitForRequest(request => request.url().endsWith(`/inputs/${first.seq}`)); await marks.first().hover(); await requested;
    await marks.nth(1).hover(); await browserExpect(page.getByRole('tooltip')).toContainText('NEWER-PROMPT-'); release();
    await browserExpect(page.getByRole('tooltip').locator('.outline-prompt-text')).not.toContainText('OLDER-PROMPT-');
    await page.getByTestId('open-outline').hover(); await browserExpect(page.getByRole('tooltip')).toHaveCount(0);
    await page.route(`**/inputs/${second.seq}`, route => route.fulfill({ status: 503, json: { error: '原文暂不可用' } }));
    await marks.nth(1).hover(); await browserExpect(page.getByRole('tooltip').getByRole('alert')).toContainText('原文暂不可用');
    await page.getByRole('tooltip').getByRole('button', { name: '关闭原文气泡' }).click(); await browserExpect(page.getByRole('tooltip')).toHaveCount(0);
  } finally { release(); await browser?.close(); await ctx.close(); }
}, 30_000);
