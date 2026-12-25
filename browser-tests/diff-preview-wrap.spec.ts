import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { expect, it } from 'vitest';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp } from './helpers.js';

const longLine = `https://example.invalid/${'segment-'.repeat(64)} 中文	${'x'.repeat(1000)}`;
const longPatch = `diff --git a/long.txt b/long.txt
index 1111111..2222222 100644
--- a/long.txt
+++ b/long.txt
@@ -1 +1 @@
-before
+${longLine}
`;
const hunkOnlyPatch = `@@ -1,1 +1,1 @@\n-previous\n+CURRENT-HUNK-CONTENT\n`;

async function openSession(ctx: Awaited<ReturnType<typeof createSourceTestApp>>, viewport: { width: number; height: number }) {
  const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport });
  const [name, value] = ctx.cookie.split('=', 2);
  await page.context().addCookies([{ name: name!, value: value!, url: base }]);
  return { base, browser, page };
}

it('wraps long diff lines at mobile, tablet and desktop widths without changing stored patch bytes', async () => {
  const ctx = await createSourceTestApp();
  const adapter = new FakeAdapter({ id: 'dsh' });
  ctx.manager.registerAdapter(adapter);
  const workspace = ctx.store.createWorkspace('diff wrapping', ctx.dataDir);
  const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'dsh' });
  const patchBytes = Buffer.from(longPatch, 'utf8');
  const file = ctx.files.putBufferSync(patchBytes, 'long.txt.diff', 'text/x-diff');
  const { base, browser, page } = await openSession(ctx, { width: 390, height: 840 });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  try {
    await page.goto(`${base}/s/${session.id}?dock=diff:${file.id}&path=long.txt`);
    const preview = page.getByTestId('diff-preview');
    await expect.poll(() => preview.locator('.d2h-code-line-ctn').nth(1).textContent()).toContain('example.invalid');
    const lineCount = await preview.locator('.d2h-code-line-ctn').count();
    const wrap = page.getByTestId('diff-wrap-toggle');
    await expect.poll(() => wrap.getAttribute('aria-pressed')).toBe('true');

    for (const viewport of [{ width: 390, height: 840 }, { width: 840, height: 900 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await expect.poll(() => preview.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      expect(await preview.locator('.d2h-code-line-ctn').count()).toBe(lineCount);
      const evidenceRoot = process.env['WDCC_EVIDENCE_ROOT'];
      if (evidenceRoot !== undefined) {
        await mkdir(evidenceRoot, { recursive: true });
        await page.screenshot({ path: join(evidenceRoot, `diff-wrap-${viewport.width}.png`), fullPage: false });
      }
    }

    await page.setViewportSize({ width: 390, height: 840 });
    await wrap.click();
    await expect.poll(() => wrap.getAttribute('aria-pressed')).toBe('false');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect.poll(() => preview.locator('.d2h-code-wrapper').evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('wdcc:diff-wrap-lines'))).toBe('false');
    const before = await ctx.files.readAll(file.id);
    expect(before?.buffer.equals(patchBytes)).toBe(true);

    await page.reload();
    const wrapAfterReload = page.getByTestId('diff-wrap-toggle');
    await expect.poll(() => wrapAfterReload.getAttribute('aria-pressed')).toBe('false');
    await wrapAfterReload.click();
    await expect.poll(() => wrapAfterReload.getAttribute('aria-pressed')).toBe('true');

    await page.getByTestId('diff-copy-original').click();
    await expect.poll(() => page.getByRole('status').textContent()).toBe('已复制原始 patch');
    expect(Buffer.from(await page.evaluate(() => navigator.clipboard.readText()), 'utf8').equals(patchBytes)).toBe(true);
    const downloadStarted = page.waitForEvent('download');
    await page.getByTestId('diff-download-original').click();
    const download = await downloadStarted;
    const downloadedPath = await download.path();
    expect(downloadedPath).not.toBeNull();
    expect((await readFile(downloadedPath!)).equals(patchBytes)).toBe(true);

    await page.getByRole('button', { name: '查看原文', exact: true }).click();
    expect(await page.getByTestId('diff-original').textContent()).toBe(longPatch);
    const after = await ctx.files.readAll(file.id);
    expect(after?.buffer.equals(patchBytes)).toBe(true);
  } finally {
    await browser.close();
    await ctx.close();
  }
});

it('retains the hunk-only fallback and ignores a delayed response from a file that is no longer selected', async () => {
  const ctx = await createSourceTestApp();
  ctx.manager.registerAdapter(new FakeAdapter({ id: 'dsh' }));
  const workspace = ctx.store.createWorkspace('diff file switch', ctx.dataDir);
  const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'dsh' });
  const slowPatch = `diff --git a/slow.txt b/slow.txt\n--- a/slow.txt\n+++ b/slow.txt\n@@ -1 +1 @@\n-old\n+STALE-SLOW-CONTENT\n`;
  const slow = ctx.files.putBufferSync(Buffer.from(slowPatch), 'slow.txt.diff', 'text/x-diff');
  const current = ctx.files.putBufferSync(Buffer.from(hunkOnlyPatch), 'current.txt.diff', 'text/x-diff');
  const turnId = 'diff-preview-switch';
  ctx.store.appendEvent({ sessionId: session.id, turnId, itemKey: 'input', kind: 'user.message', data: { text: 'review files' } });
  ctx.store.appendEvent({ sessionId: session.id, turnId, itemKey: 'start', kind: 'turn.started', data: {} });
  ctx.store.appendEvent({ sessionId: session.id, turnId, itemKey: 'slow-diff', kind: 'file.change', data: { status: 'completed', changes: [{ path: 'slow.txt', kind: 'modify', added: 1, removed: 1, diffFileId: slow.id }] } });
  ctx.store.appendEvent({ sessionId: session.id, turnId, itemKey: 'current-diff', kind: 'file.change', data: { status: 'completed', changes: [{ path: 'current.txt', kind: 'modify', added: 1, removed: 1, diffFileId: current.id }] } });
  ctx.store.appendEvent({ sessionId: session.id, turnId, itemKey: 'answer', kind: 'assistant.message', data: { text: 'Review complete' } });
  ctx.store.appendEvent({ sessionId: session.id, turnId, itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', durationMs: 1, answerItemKeys: ['answer'] } });
  const { base, browser, page } = await openSession(ctx, { width: 1280, height: 900 });
  let releaseSlow!: () => void;
  let markSlowStarted!: () => void;
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
  const slowStarted = new Promise<void>(resolve => { markSlowStarted = resolve; });
  let slowFinished!: () => void;
  const finished = new Promise<void>(resolve => { slowFinished = resolve; });
  try {
    await page.route(`**/files/${slow.id}`, async route => {
      markSlowStarted();
      await slowGate;
      await route.fulfill({ status: 200, contentType: 'text/x-diff', body: slowPatch });
      slowFinished();
    });
    await page.goto(`${base}/s/${session.id}`);
    const changes = page.getByTestId('changes-card');
    await changes.getByRole('button', { name: /slow\.txt/ }).click();
    await slowStarted;
    await changes.getByRole('button', { name: /current\.txt/ }).click();
    const preview = page.getByTestId('diff-preview');
    await expect.poll(async () => (await preview.locator('.d2h-code-line-ctn').allTextContents()).join('')).toContain('CURRENT-HUNK-CONTENT');
    expect(await preview.getAttribute('aria-label')).toBe('current.txt 的改动');
    releaseSlow();
    await finished;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await preview.getAttribute('aria-label')).toBe('current.txt 的改动');
    await expect.poll(async () => (await preview.locator('.d2h-code-line-ctn').allTextContents()).join('')).toContain('CURRENT-HUNK-CONTENT');
    expect((await preview.locator('.d2h-code-line-ctn').allTextContents()).join('')).not.toContain('STALE-SLOW-CONTENT');
  } finally {
    releaseSlow();
    await browser.close();
    await ctx.close();
  }
});
