import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('copies the actual %s answer in an insecure HTTP context without Clipboard API', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent), answer = '# 原始回答\n\n中文内容与 `source`，保留原文。';
    ctx.store.appendEvent({ sessionId, turnId: 'copy', itemKey: 'answer', kind: 'assistant.message', data: { text: answer, phase: 'final' } });
    ctx.store.appendEvent({ sessionId, turnId: 'copy', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    const before = ctx.store.allEvents(sessionId), secure = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const plain = `http://webdcc-copy.test:${new URL(secure).port}`;
    ctx.config.publicOrigins = [plain];
    browser = await chromium.launch({ headless: true, args: ['--no-proxy-server', '--host-resolver-rules=MAP webdcc-copy.test 127.0.0.1'] });
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: agent === 'claude-code' ? 390 : 1280, height: 844 } });
    await context.addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: plain }]);
    const reader = await context.newPage(); await reader.goto(`${secure}/api/meta`);
    await reader.bringToFront(); await reader.evaluate(() => navigator.clipboard.writeText('old-clipboard'));
    const page = await context.newPage(); page.on('requestfailed', req => console.info(JSON.stringify({ failed: req.url(), reason: req.failure() })));  await page.goto(`${plain}/s/${sessionId}`, { timeout: 10_000 });
    expect(await page.evaluate(() => isSecureContext)).toBe(false); expect(await page.evaluate(() => typeof navigator.clipboard)).toBe('undefined');
    await browserExpect(page.getByTestId('composer-input')).toBeVisible({ timeout: 8000 });
    await page.getByTestId('composer-input').fill('仍未发送的草稿');
    await browserExpect(page.getByRole('button', { name: '复制回答', exact: true })).toBeVisible({ timeout: 8000 }); await page.getByRole('button', { name: '复制回答', exact: true }).click();
    await reader.bringToFront(); const actual = await reader.evaluate(() => navigator.clipboard.readText());
    console.info(JSON.stringify({ agent, scope: 'Actual HTTP insecure context; real browser clipboard read through trusted localhost page', actual, expected: answer }));
    expect(actual).toBe(answer);
    await page.bringToFront(); await browserExpect(page.getByTestId('answer-copy-status')).toContainText('已复制');
    await browserExpect(page.getByTestId('composer-input')).toHaveValue('仍未发送的草稿'); expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it.each(['native', 'denied-fallback', 'all-denied'] as const)('copies securely or exposes exact manual text on %s', async mode => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex'), answer = '# 原文\n\n不要丢失这段回答。';
    ctx.store.appendEvent({ sessionId, turnId: 'copy', itemKey: 'answer', kind: 'assistant.message', data: { text: answer, phase: 'final' } });
    ctx.store.appendEvent({ sessionId, turnId: 'copy', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 390, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await page.getByTestId('composer-input').fill('原草稿');
    await page.evaluate(() => navigator.clipboard.writeText('PREVIOUS_CLIPBOARD'));
    if (mode !== 'native') await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new DOMException('Denied in controlled check', 'NotAllowedError'); }; });
    if (mode === 'all-denied') await page.evaluate(() => { document.execCommand = () => false; });
    await page.getByRole('button', { name: '复制回答', exact: true }).click();
    if (mode === 'all-denied') {
      const dialog = page.getByRole('dialog', { name: '手动复制回答' }); await browserExpect(dialog).toBeVisible();
      const field = dialog.getByRole('textbox', { name: '回答原文' }); await browserExpect(field).toHaveValue(answer);
      expect(await field.evaluate(el => { const t = el as HTMLTextAreaElement; return t.selectionStart === 0 && t.selectionEnd === t.value.length; })).toBe(true);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('PREVIOUS_CLIPBOARD');
      expect(await page.getByTestId('answer-copy-status').count()).toBe(0);
      await page.keyboard.press('Escape'); await browserExpect(dialog).toHaveCount(0);
      await browserExpect(page.getByRole('button', { name: '复制回答', exact: true })).toBeFocused();
    } else {
      await browserExpect(page.getByTestId('answer-copy-status')).toHaveText('已复制');
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(answer);
    }
    await browserExpect(page.getByTestId('composer-input')).toHaveValue('原草稿');
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
