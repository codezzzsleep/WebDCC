import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([1365, 390])('reads headerless native patches and unstructured originals from the actual changed-file entry at %spx', async width => {
  const ctx = await createSourceTestApp();let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const patch = '@@ -1,2 +1,2 @@\n unchanged\n-old_review_value\n+new_review_value\n';
    const diff = await ctx.files.putBuffer(Buffer.from(patch), 'edited.ts.diff', 'text/x-diff');
    const raw = await ctx.files.putBuffer(Buffer.from('export const brand_new_file = true;\n'), 'new.ts.diff', 'text/x-diff');
    const common = { sessionId, turnId: 'native-edit' };
    ctx.store.appendEvent({ ...common, itemKey: 'input', kind: 'user.message', data: { text: 'Make these changes' } });
    ctx.store.appendEvent({ ...common, itemKey: 'start', kind: 'turn.started', data: {} });
    ctx.store.appendEvent({ ...common, itemKey: 'edit', kind: 'file.change', data: { changes: [
      { path: 'edited.ts', kind: 'modify', added: 1, removed: 1, diffFileId: diff.id },
      { path: 'new.ts', kind: 'add', added: 1, removed: 0, diffFileId: raw.id },
    ], status: 'completed' } });
    ctx.store.appendEvent({ ...common, itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    const before = ctx.store.allEvents(sessionId), base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 900 } }); page.setDefaultTimeout(8000); await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    if (width === 390) await page.addInitScript(() => localStorage.setItem('wdcc:theme', 'dark'));
    await page.goto(`${base}/s/${sessionId}`);await page.getByTestId('composer-input').fill('keep this draft');
    await page.locator('.turn-title').first().click();
    await page.getByText('edited.ts 等 2 个文件', { exact: true }).click();
    await page.getByRole('button', { name: 'edited.ts', exact: true }).click();
    const preview = page.getByTestId('diff-preview');await browserExpect(preview).toContainText('new_review_value');await browserExpect(preview).toContainText('old_review_value');
    expect(await preview.locator('.d2h-ins').count()).toBeGreaterThan(0);expect(await preview.locator('.d2h-del').count()).toBeGreaterThan(0);
    mkdirSync('.artifacts/ui-defects', { recursive: true }); await page.screenshot({ path: `.artifacts/ui-defects/diff-rendered-${width}.png`, fullPage: true });
    await preview.getByRole('button', { name: '查看原文' }).click();await browserExpect(page.getByTestId('diff-original')).toHaveText(patch);
    mkdirSync('.artifacts/ui-defects', { recursive: true });await page.screenshot({ path: `.artifacts/ui-defects/diff-${width}.png`, fullPage: true });
    await page.getByTestId('dock-close').click();await page.getByText('new.ts', { exact: true }).first().click();
    await browserExpect(preview).toContainText('brand_new_file');await browserExpect(preview).not.toContainText('new_review_value');
    await page.getByTestId('dock-close').click();await browserExpect(page.getByTestId('composer-input')).toHaveValue('keep this draft');
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await browser?.close();await ctx.close(); }
},45_000);

it('shows fetch failures and empty records, retries explicitly, and ignores a late previous file response', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined; let release: (() => void) | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const records = await Promise.all(['late original', '', 'recovered content'].map((text, index) => ctx.files.putBuffer(Buffer.from(text), `${index}.diff`, 'text/plain')));
    ctx.store.appendEvent({ sessionId, turnId: 't', itemKey: 'input', kind: 'user.message', data: { text: 'Review' } });
    ctx.store.appendEvent({ sessionId, turnId: 't', itemKey: 'changes', kind: 'file.change', data: { status: 'completed', changes: records.map((file, index) => ({ path: `${index}.ts`, kind: 'modify', added: 1, removed: 0, diffFileId: file.id })) } });
    ctx.store.appendEvent({ sessionId, turnId: 't', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage(); page.setDefaultTimeout(8000); await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(`**/files/${records[0]!.id}`, async route => { await held; await route.fulfill({ status: 200, body: 'late original' }); });
    let failed = true;
    await page.route(`**/files/${records[2]!.id}`, async route => { if (failed) await route.fulfill({ status: 503 }); else await route.continue(); });
    await page.goto(`${base}/s/${sessionId}`);
    await page.locator('.turn-title').first().click();
    await page.getByText('0.ts 等 3 个文件', { exact: true }).click();
    await page.getByRole('button', { name: '0.ts', exact: true }).click();
    await browserExpect(page.getByRole('status')).toContainText('正在读取代码改动');
    await page.getByTestId('dock-close').click();
    await page.getByRole('button', { name: '1.ts', exact: true }).click();
    await browserExpect(page.getByTestId('diff-preview')).toContainText('没有差异正文');
    release!();
    await browserExpect(page.getByTestId('diff-preview')).not.toContainText('late original');
    await page.getByTestId('dock-close').click();
    await page.getByRole('button', { name: '2.ts', exact: true }).click();
    await browserExpect(page.getByRole('alert')).toContainText('HTTP 503');
    failed = false; await page.getByRole('button', { name: '重新加载' }).click();
    await browserExpect(page.getByTestId('diff-preview')).toContainText('recovered content');
  } finally { release?.(); await browser?.close(); await ctx.close(); }
}, 45_000);
