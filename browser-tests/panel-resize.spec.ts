import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

async function width(element: Locator): Promise<number> { return element.evaluate(el => el.getBoundingClientRect().width); }
async function drag(page: Page, handle: Locator, delta: number): Promise<void> {
  const box = await handle.boundingBox();
  if (!box) throw new Error('Resize handle is not visible');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + delta, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
}

it('desktop columns resize with pointer and keyboard, persist, reset and keep the composer usable across viewports', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    page.on('console', message => { if (message.type() === 'error' && message.text().includes('Encountered two children')) errors.push(message.text()); });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    const sidebar = page.getByTestId('sidebar'); const left = page.getByRole('separator', { name: '调整会话栏宽度' });
    const info = page.getByTestId('subagent-dock'); const right = page.getByRole('separator', { name: '调整会话信息宽度' });
    const main = page.getByTestId('main-column');
    await browserExpect(left).toBeVisible();
    if (!await info.isVisible()) await page.getByTestId('subagents-toggle').click();
    await browserExpect(right).toBeVisible();
    const initialSidebar = await width(sidebar); const initialInfo = await width(info);
    await drag(page, left, 96);
    expect(await width(sidebar)).toBeCloseTo(initialSidebar + 96, 0);
    await drag(page, right, -100);
    expect(await width(info)).toBeCloseTo(initialInfo + 100, 0);
    const evidence = process.env['WDCC_EXPERIENCE_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, 'web-panel-resize-desktop.png'), fullPage: true });
    await page.getByTestId('composer-input').fill('调整布局后的草稿');
    await page.reload();
    await browserExpect(page.getByTestId('composer-input')).toHaveValue('调整布局后的草稿');
    if (!await info.isVisible()) await page.getByTestId('subagents-toggle').click();
    await expect.poll(() => width(sidebar)).toBeCloseTo(initialSidebar + 96, 0);
    await expect.poll(() => width(info)).toBeCloseTo(initialInfo + 100, 0);
    await left.focus(); await page.keyboard.press('ArrowLeft');
    expect(await width(sidebar)).toBeCloseTo(initialSidebar + 86, 0);
    await right.focus(); await page.keyboard.press('End');
    expect(await width(main)).toBeGreaterThanOrEqual(320);
    const preferredInfo = await width(info);
    const storedInfo = () => page.evaluate(() => localStorage.getItem('wdcc:panel-width:v1:info'));
    expect(await storedInfo()).toBe(String(preferredInfo));
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect.poll(() => width(info)).toBeLessThan(preferredInfo);
    await expect.poll(() => width(main)).toBeGreaterThanOrEqual(320);
    expect(await storedInfo()).toBe(String(preferredInfo));
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(() => width(info)).toBe(preferredInfo);
    await right.dblclick(); await left.dblclick();
    expect(await storedInfo()).toBeNull();
    await expect.poll(() => width(sidebar)).toBeCloseTo(initialSidebar, 0);
    await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
    await browserExpect(left).toHaveCount(0);
    expect(await width(sidebar)).toBe(56);
    await page.getByRole('button', { name: '展开侧边栏', exact: true }).click();
    await browserExpect(left).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await browserExpect(left).toBeHidden(); await browserExpect(right).toBeHidden();
    await page.getByRole('button', { name: '收起会话信息', exact: true }).click();
    await browserExpect(page.getByTestId('composer-input')).toHaveValue('调整布局后的草稿');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
});

it('file docks and artifact catalogs have independently remembered widths and responsive overlays', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { workspaceId, sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    const file = join(ctx.store.getWorkspace(workspaceId)!.path, 'resize-preview.html');
    await writeFile(file, '<h1>布局预览</h1><button onclick="this.textContent=\'可继续操作\'">预览操作</button>');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}?dock=files&path=${encodeURIComponent(file)}`);
    const dock = page.getByTestId('dock'); const handle = page.getByTestId('resize-dock');
    await browserExpect(handle).toBeVisible(); const initial = await width(dock);
    await drag(page, handle, -120);
    expect(await width(dock)).toBeCloseTo(initial + 120, 0);
    const preview = page.frameLocator('[data-testid="html-preview"] iframe');
    await browserExpect(preview.getByRole('heading', { name: '布局预览' })).toBeVisible();
    await drag(page, handle, 40);
    expect(await width(dock)).toBeCloseTo(initial + 80, 0);
    await drag(page, handle, -40);
    await preview.getByRole('button', { name: '预览操作' }).click();
    await browserExpect(preview.getByRole('button', { name: '可继续操作' })).toBeVisible();
    await page.reload(); await expect.poll(() => width(dock)).toBeCloseTo(initial + 120, 0);
    const evidence = process.env['WDCC_EXPERIENCE_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, 'web-panel-resize-files.png'), fullPage: true });
    await page.setViewportSize({ width: 840, height: 900 });
    await browserExpect(handle).toBeHidden(); expect(await width(dock)).toBeCloseTo(840, 0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('dock-close').click();
    await page.getByTestId('open-artifacts').click();
    const catalog = page.getByTestId('artifact-catalog'); const catalogHandle = page.getByTestId('resize-artifacts');
    await browserExpect(catalogHandle).toBeVisible(); const catalogInitial = await width(catalog);
    await drag(page, catalogHandle, -140);
    expect(await width(catalog)).toBeCloseTo(catalogInitial + 140, 0);
    await page.reload(); await expect.poll(() => width(catalog)).toBeCloseTo(catalogInitial + 140, 0);
    await page.setViewportSize({ width: 840, height: 900 });
    await browserExpect(catalogHandle).toBeHidden();
    await expect.poll(() => width(page.getByTestId('main-column'))).toBeGreaterThan(250);
    expect(await width(catalog)).toBeLessThan(400);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(() => width(catalog)).toBeCloseTo(catalogInitial + 140, 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await browserExpect(catalogHandle).toBeHidden(); expect(await width(catalog)).toBeCloseTo(390, 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
});
