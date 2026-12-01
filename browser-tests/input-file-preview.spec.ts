import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([{ agent: 'codex', width: 1280 }, { agent: 'claude-code', width: 390 }, { agent: 'dsh', width: 390 }])('previews saved $agent input files without downloading or changing the draft at $width', async ({ agent, width }) => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const markdown = Buffer.from('\uFEFF# 输入说明\r\n保留原始文件与当前草稿。\r\n');
    const fixtures = [
      ['说明.md', 'text/markdown', markdown],
      ['页面.html', 'text/html', Buffer.from('<h1>上传页面</h1><button id="count">点我</button><output id="result">0</output><script>document.querySelector("button").onclick=()=>document.querySelector("output").textContent="1";fetch("/api/meta").then(r=>document.body.dataset.appStatus=r.status);</script>')],
      ['图形.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#eaf1ff"/><polygon points="30,170 230,170 230,30" fill="#5b8dee"/></svg>')],
      ['流程.mmd', 'text/plain', Buffer.from('graph TD\n A[输入文件]-->B[预览]')],
      ['report.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF')],
      ['archive.zip', 'application/zip', Buffer.from([80, 75, 0, 1, 255])],
    ] as const;
    const files = [];
    for (const [name, mime, bytes] of fixtures) { const file = await ctx.files.putBuffer(bytes, name, mime); ctx.store.grantFile(sessionId, file.id, 'user-attach'); files.push(file); }
    ctx.store.appendEvent({ sessionId, turnId: 'input-preview', itemKey: 'input', kind: 'user.message', data: { text: '查看这些输入文件', contentParts: { parts: files.map(file => ({ type: 'file' as const, fileId: file.id, name: file.name, mime: file.mime, size: file.size, sha256: file.sha256 })) } } });
    ctx.store.appendEvent({ sessionId, turnId: 'input-preview', itemKey: 'done', kind: 'turn.completed', data: { status: 'completed' } });
    const before = ctx.store.allEvents(sessionId), base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const downloads: string[] = [], errors: string[] = []; page.on('download', item => downloads.push(item.suggestedFilename())); page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${base}/s/${sessionId}`); const input = page.getByTestId('composer-input'); await input.fill('还没有发送的草稿');
    const attachments = page.getByTestId('message-attachments'), dialog = page.getByTestId('uploaded-file-preview');
    await attachments.getByRole('link', { name: '说明.md', exact: true }).click();
    await browserExpect(dialog.getByRole('heading', { name: '说明.md' })).toBeVisible(); await browserExpect(dialog.locator('h1')).toHaveText('输入说明');
    expect(downloads).toEqual([]); expect(page.context().pages()).toHaveLength(1);
    const rect = await dialog.boundingBox(); expect(rect!.x).toBeGreaterThanOrEqual(0); expect(rect!.x + rect!.width).toBeLessThanOrEqual(width);
    expect(rect!.y).toBeGreaterThanOrEqual(0); expect(rect!.y + rect!.height).toBeLessThanOrEqual(844);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const evidence = process.env['WDCC_INPUT_PREVIEW_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, `input-markdown-${agent}-${width}.png`) });
    await dialog.getByRole('button', { name: '源码', exact: true }).click(); await browserExpect(dialog.locator('pre')).toContainText('保留原始文件与当前草稿。');
    const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('link', { name: '下载原件' }).click()]);
    expect(await readFile((await download.path())!)).toEqual(markdown);
    await page.keyboard.press('Escape'); await browserExpect(dialog).toHaveCount(0);
    await browserExpect(attachments.getByRole('link', { name: '说明.md', exact: true })).toBeFocused(); await browserExpect(input).toHaveValue('还没有发送的草稿');
    await attachments.getByRole('link', { name: '页面.html', exact: true }).click();
    const frame = dialog.frameLocator('iframe'); await browserExpect(frame.getByRole('heading', { name: '上传页面' })).toBeVisible();
    expect(await dialog.locator('iframe').getAttribute('sandbox')).toBe('allow-scripts');
    await frame.getByRole('button', { name: '点我' }).click(); await browserExpect(frame.locator('output')).toHaveText('1');
    await browserExpect(frame.locator('body')).toHaveAttribute('data-app-status', '404');
    expect(await frame.locator('body').evaluate(() => { try { return parent.document.title; } catch { return 'blocked'; } })).toBe('blocked');
    if (evidence) await page.screenshot({ path: join(evidence, `input-html-${agent}-${width}.png`) });
    await frame.getByRole('button', { name: '点我' }).press('Escape'); await browserExpect(dialog).toHaveCount(0);
    await attachments.getByRole('link', { name: '图形.svg', exact: true }).click();
    const image = dialog.getByRole('img'); await browserExpect(image).toBeVisible(); await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(300);
    if (evidence) await page.screenshot({ path: join(evidence, `input-svg-${agent}-${width}.png`) });
    await dialog.getByRole('button', { name: '关闭文件预览' }).click();
    await attachments.getByRole('link', { name: '流程.mmd', exact: true }).click(); await browserExpect(dialog.getByRole('img', { name: 'Mermaid 流程图' })).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole('button', { name: '关闭文件预览' }).click();
    await attachments.getByRole('link', { name: 'report.pdf', exact: true }).click();
    if (await page.evaluate(() => navigator.pdfViewerEnabled)) await browserExpect(dialog.locator('iframe')).toHaveAttribute('src', `/files/${files[4]!.id}?preview=pdf`);
    else await browserExpect(dialog).toContainText('当前浏览器不支持 PDF 页内预览');
    await dialog.getByRole('button', { name: '关闭文件预览' }).click();
    await attachments.getByRole('link', { name: 'archive.zip', exact: true }).click(); await browserExpect(dialog).toContainText('暂不支持页内预览');
    await dialog.getByRole('button', { name: '关闭文件预览' }).click();
    await page.getByTestId('subagents-toggle').click();
    await page.getByTestId('session-resources-inputs').getByRole('link', { name: '说明.md', exact: true }).click();
    await browserExpect(dialog.locator('h1')).toHaveText('输入说明'); await dialog.getByRole('button', { name: '关闭文件预览' }).click();
    expect(downloads).toEqual(['说明.md']); expect(ctx.store.allEvents(sessionId)).toEqual(before); expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it('previews a newly uploaded draft and preserves the draft and file across close/reload', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { workspaceId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/new?w=${workspaceId}&agent=claude-code`); const input = page.getByTestId('new-session-input'); await input.fill('原始草稿正文');
    await page.getByTestId('add-file-input').setInputFiles({ name: 'draft.md', mimeType: 'text/markdown', buffer: Buffer.from('# 尚未发送的文件') });
    const link = page.getByTestId('composer-attachments').getByRole('link', { name: 'draft.md', exact: true });
    await browserExpect(link).toHaveAttribute('href', /\/files\//); await link.click();
    const dialog = page.getByTestId('uploaded-file-preview'); await browserExpect(dialog.locator('h1')).toHaveText('尚未发送的文件');
    await dialog.getByRole('button', { name: '关闭文件预览' }).click(); await browserExpect(input).toHaveValue('原始草稿正文');
    await page.reload(); await browserExpect(input).toHaveValue('原始草稿正文'); await link.click();
    await browserExpect(dialog.locator('h1')).toHaveText('尚未发送的文件');
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
