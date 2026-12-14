import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

const diagram = '<svg viewBox="0 0 300 180" xmlns="http://www.w3.org/2000/svg" style="background:#1a1d27;border-radius:8px"><line x1="20" y1="150" x2="280" y2="150" stroke="#8891b4"/><polygon points="20,150 210,150 210,25" fill="#5b8dee"/><text x="65" y="110" fill="white">Preview</text></svg>';

it.each(['codex', 'claude-code', 'dsh'] as const)('%s renders raw/fenced SVG on desktop and phone, preserves source and keeps SVG isolated', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Vector previews', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent });
    const blocked = 'https://svg-resource.invalid/image.png';
    const hostile = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><rect width="100" height="60" fill="blue"/><script>parent.svgScriptExecuted=true</script><image href="${blocked}" width="10" height="10"/></svg>`;
    const text = `Raw diagram:\n\n${diagram}\n\nFenced diagram:\n\n\`\`\`svg\n${diagram}\n\`\`\`\n\nImage isolation:\n\n${hostile}\n\nExample source:\n\n\`\`\`html\n${diagram}\n\`\`\`\n\nIncomplete diagram:\n\n<svg viewBox="0 0 20 20"><path d="M0 0"`;
    ctx.store.appendEvent({ sessionId: session.id, turnId: 'turn', itemKey: 'answer', kind: 'assistant.message', data: { text, phase: 'final' } });
    ctx.store.appendEvent({ sessionId: session.id, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const before = ctx.store.allEvents(session.id);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const external: string[] = []; page.on('request', request => { if (request.url().includes('svg-resource.invalid')) external.push(request.url()); });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 }); await page.goto(`${base}/s/${session.id}`);
      const graphics = page.getByRole('img', { name: 'SVG 图形', exact: true });
      await browserExpect(graphics).toHaveCount(3);
      await expect.poll(() => graphics.evaluateAll(images => images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
      await page.getByTestId('svg-diagram').first().getByText('查看 SVG 源码', { exact: true }).click();
      await browserExpect(page.getByTestId('svg-diagram').first()).toContainText('points="20,150 210,150 210,25"');
      const incomplete = page.getByTestId('svg-diagram').filter({ hasText: '无法显示 SVG 图形' });
      await browserExpect(incomplete.locator('pre[aria-label="SVG 源码"]')).toBeVisible();
      await browserExpect(incomplete.locator('pre[aria-label="SVG 源码"]')).toContainText('<svg viewBox="0 0 20 20">');
      expect(await page.evaluate(() => 'svgScriptExecuted' in window)).toBe(false);
      expect(await page.locator('.markdown svg polygon').count()).toBe(0);
      expect(external).toEqual([]); expect(errors).toEqual([]);
      await graphics.first().scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env['WDCC_SVG_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_SVG_EVIDENCE_DIR'], `${agent}-${width}.png`) });
      await page.reload(); await browserExpect(graphics).toHaveCount(3);
    }
    expect(ctx.store.allEvents(session.id)).toEqual(before);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
