import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

const declaration = JSON.stringify({ type: 'form', title: 'Project feedback', description: 'Choose what to improve next. $x^2$', fields: [
  { id: 'priority', label: 'Priority', type: 'select', options: ['Accessibility', 'Performance'], required: true },
  { id: 'notes', label: 'Notes', type: 'textarea', required: true },
] });
const message = `A reusable interaction.\n\n\`\`\`artifact\n${declaration}\n\`\`\``;
const offset = message.indexOf('```artifact');

it('keeps process file links out of the delivered-artifact flow while preserving completed answer links', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    await writeFile(join(workspace.path, 'deliverables/process.md'), '# Process file');
    await writeFile(join(workspace.path, 'deliverables/final.md'), '# Final file');
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'user', kind: 'user.message', data: { text: 'Create both files.' } });
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'process', kind: 'assistant.message', data: { phase: 'interim', text: '[Process file](deliverables/process.md)' } });
    const final = ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'final', kind: 'assistant.message', data: { phase: 'interim', text: '[Final file](deliverables/final.md)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['final'] } });
    ctx.store.appendEvent({ sessionId, turnId: 'legacy', itemKey: 'user', kind: 'user.message', data: { text: 'An earlier file update.' } });
    ctx.store.appendEvent({ sessionId, turnId: 'legacy', itemKey: 'process', kind: 'assistant.message', data: { phase: 'interim', text: '[Legacy project update](deliverables/process.md)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'legacy', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await page.locator('.turn-summary').first().click();
    const processMessage = page.locator('[data-testid="assistant-message"]').filter({ hasText: 'Process file' });
    const finalMessage = page.locator('[data-testid="assistant-message"]').filter({ hasText: 'Final file' });
    await browserExpect(processMessage.getByRole('link', { name: 'Process file' })).toBeVisible();
    await browserExpect(processMessage.locator('.artifact-delivery')).toHaveCount(0);
    await browserExpect(finalMessage.getByRole('link', { name: 'Final file' })).toHaveClass(/artifact-delivery/);
    await browserExpect(finalMessage.getByRole('link', { name: 'Final file' })).toHaveAttribute('href', new RegExp(`source=${final.seq}`));
    const legacy = page.getByRole('link', { name: 'Legacy project update' });
    await browserExpect(legacy).toBeVisible();
    await browserExpect(legacy).not.toHaveClass(/artifact-delivery/);
    await legacy.click();
    const file = page.getByTestId('file-preview');
    await browserExpect(file.getByRole('heading', { name: 'Process file' })).toBeVisible();
    await browserExpect(file.getByRole('button', { name: '复制内容', exact: true })).toBeVisible();
    await browserExpect(file.locator('.file-editor-footer')).toBeVisible();
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it('omits text-only controls for delivered binary images while keeping file actions', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6n1sAAAAASUVORK5CYII=', 'base64');
    await writeFile(join(workspace.path, 'deliverables/result.png'), image);
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text: '[Result image](deliverables/result.png)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await revealSessionInfo(page);
    await page.getByTestId('session-resources-outputs').getByRole('link', { name: 'result.png', exact: true }).click();
    const file = page.getByTestId('file-preview');
    await browserExpect(file.locator('img')).toBeVisible();
    await browserExpect(file.getByRole('button', { name: '复制内容', exact: true })).toHaveCount(0);
    await browserExpect(file.locator('.file-editor-footer')).toHaveCount(0);
    const downloadLink = file.getByRole('link', { name: '下载', exact: true });
    await browserExpect(downloadLink).toBeVisible();
    await browserExpect(downloadLink).toHaveAttribute('download', 'result.png');
    const downloadPromise = page.waitForEvent('download');
    await downloadLink.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('result.png');
    const stream = await download.createReadStream(); const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).equals(image)).toBe(true);
    const original = file.getByRole('link', { name: '打开原图', exact: true });
    await browserExpect(original).toBeVisible();
    await browserExpect(original).toHaveAttribute('target', '_blank');
    await browserExpect(original).toHaveAttribute('href', /result\.png/);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it.each(['codex', 'claude-code', 'dsh'])('%s opens shared Artifacts, recovers a lost save across refresh, exports and hands records into the current draft on desktop and phone', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'user', kind: 'user.message', data: { text: 'Collect project feedback.' } });
    const saved = ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'answer', kind: 'assistant.message', data: { text: message, phase: 'final' } });
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const events = ctx.store.allEvents(sessionId);
    await new Promise(resolve => setTimeout(resolve, 2));
    for (let index = 0; index < 13; index++) ctx.store.createSession({ workspaceId: ctx.store.getSession(sessionId)!.workspaceId, agent: agent as 'codex' | 'claude-code' | 'dsh', title: `Newer conversation ${index}` });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 }); await page.goto(`${base}/s/${sessionId}`);
      if (await page.getByTestId('subagent-dock').isVisible()) await page.getByRole('button', { name: '收起会话信息', exact: true }).click();
      await page.getByTestId('composer-input').fill(`Original draft ${width}`);
      await page.getByRole('link', { name: 'Project feedback', exact: true }).click();
      const panel = page.getByTestId('artifact-form'); await browserExpect(panel).toBeVisible();
      await panel.getByLabel('Priority', { exact: true }).selectOption('Accessibility');
      await panel.getByLabel('Notes', { exact: true }).fill(`Complete record ${width}\n第二行`);
      await page.reload();
      await browserExpect(panel.getByLabel('Notes', { exact: true })).toHaveValue(`Complete record ${width}\n第二行`);
      let first = true;
      await page.route('**/artifacts/*/*/submissions', async route => {
        if (!first) return route.continue();
        first = false;
        const response = await route.fetch(); expect(response.status()).toBe(200);
        await route.abort('failed');
      });
      await panel.getByRole('button', { name: '提交', exact: true }).click();
      await browserExpect(panel.getByRole('alert')).toBeVisible();
      await page.unroute('**/artifacts/*/*/submissions');
      await page.reload();
      await panel.getByRole('button', { name: '重试提交', exact: true }).click();
      await browserExpect(panel.getByRole('status')).toHaveText('已保存');
      const records = ctx.store.artifactState(sessionId, saved.seq, offset).submissions;
      expect(records.filter(record => record.values['notes'] === `Complete record ${width}\n第二行`)).toHaveLength(1);
      const record = panel.locator('.artifact-submission').first(); await record.locator('summary').click();
      const downloading = page.waitForEvent('download');
      await record.getByRole('button', { name: '导出 Markdown', exact: true }).click();
      const download = await downloading, stream = await download.createReadStream();
      let exported = ''; for await (const chunk of stream!) exported += String(chunk);
      expect(exported).toContain(`Complete record ${width}\n第二行`);
      if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `artifact-${agent}-${width}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await record.getByRole('button', { name: '带到对话', exact: true }).click();
      await browserExpect(page.getByTestId('handoff-dialog').locator('[data-testid^="handoff-target-"]').first()).toHaveAttribute('data-testid', `handoff-target-${sessionId}`);
      await page.getByTestId(`handoff-target-${sessionId}`).click();
      await browserExpect(page.getByTestId('handoff-dialog')).toBeHidden();
      await page.waitForURL(url => !url.searchParams.has('dock'));
      await browserExpect(page.getByTestId('composer-input')).toHaveValue(new RegExp(`Original draft ${width}[\\s\\S]*Complete record ${width}`));
      expect(ctx.store.allEvents(sessionId)).toEqual(events);
      await page.reload();
      await revealSessionInfo(page);
      await page.getByRole('link', { name: '交付指南', exact: true }).click();
      await browserExpect(page.getByTestId('artifact-guide')).toContainText('Codex、Claude Code 和 DSH');
      await page.getByTestId('dock-close').click();
      await page.getByRole('button', { name: '收起会话信息', exact: true }).click();
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 90_000);

it.each([390, 1280])('renders mathematics, Mermaid, SVG and interactive workspace HTML from shared message/file entries at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    await writeFile(join(workspace.path, 'deliverables/index.html'), '<h1>Interactive result</h1><button id="increment">Increment</button><output id="value">0</output><script src="./interaction.js"></script>');
    await writeFile(join(workspace.path, 'deliverables/interaction.js'), 'document.querySelector("#increment").onclick=()=>document.querySelector("#value").textContent="1";');
    await writeFile(join(workspace.path, 'deliverables/shape.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><script>parent.svgExecuted=true</script><circle cx="50" cy="25" r="20" fill="blue"/></svg>');
    const text = 'Inline $x^2$\n\n$$\n\\int_0^1 x\\,dx = \\frac{1}{2}\n$$\n\n```mermaid\nflowchart LR\n A[Input] --> B[Result]\n```\n\n[Open interactive result](deliverables/index.html)\n\n[Vector](deliverables/shape.svg)';
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'answer', kind: 'assistant.message', data: { text, phase: 'final' } });
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const events = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await browserExpect(page.locator('.katex')).toHaveCount(2);
    await browserExpect(page.locator('.katex-display')).toHaveCount(1);
    await browserExpect(page.getByRole('img', { name: 'Mermaid 流程图', exact: true })).toBeVisible();
    await expect.poll(() => page.getByRole('img', { name: '工作区图片', exact: true }).evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page.getByRole('link', { name: 'Open interactive result', exact: true }).click();
    const frame = page.frameLocator('[data-testid="html-preview"] iframe');
    await browserExpect(frame.getByRole('heading', { name: 'Interactive result' })).toBeVisible();
    await frame.getByRole('button', { name: 'Increment', exact: true }).click();
    await browserExpect(frame.locator('#value')).toHaveText('1');
    expect(await page.getByTestId('html-preview').locator('iframe').getAttribute('sandbox')).toBe('allow-scripts');
    expect(await page.evaluate(() => 'svgExecuted' in window)).toBe(false);
    await page.getByRole('button', { name: '源码', exact: true }).click();
    await browserExpect(page.getByTestId('file-preview')).toContainText('<h1>Interactive result</h1>');
    await page.getByTestId('dock-close').click();
    await revealSessionInfo(page);
    const outputs = page.getByTestId('session-resources-outputs');
    await outputs.getByRole('link', { name: 'index.html', exact: true }).click();
    await browserExpect(frame.getByRole('heading', { name: 'Interactive result' })).toBeVisible();
    if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `rich-preview-${width}.png`) });
    expect(ctx.store.allEvents(sessionId)).toEqual(events); expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);
