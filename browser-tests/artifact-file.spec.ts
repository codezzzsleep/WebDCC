import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it('opens and reloads an HTML delivery from reply links and the session output list', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    const path = 'deliverables/report.html';
    const absolute = join(workspace.path, path);
    await writeFile(absolute, '<!doctype html><h1>Delivered report</h1>');
    ctx.store.appendEvent({ sessionId, turnId: 'answer', itemKey: 'answer', kind: 'assistant.message', data: {
      phase: 'final', text: `[Absolute delivery](${absolute})\n\n[Sandbox delivery](sandbox:${absolute})\n\n[Relative delivery](./${path})`,
    } });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    const file = page.getByTestId('delivered-file');
    const confirmPreview = async (): Promise<void> => {
      await browserExpect(file.getByRole('status', { name: '当前工作区文件可读取' })).toHaveAttribute('aria-label', '当前工作区文件可读取');
      await browserExpect(file.getByRole('link', { name: '下载', exact: true })).toBeVisible();
      await browserExpect(file.getByRole('button', { name: '源码', exact: true })).toBeVisible();
      await browserExpect(file.frameLocator('iframe').getByRole('heading', { name: 'Delivered report' })).toBeVisible();
      const previewMenu = file.locator('.html-preview-menu');
      await browserExpect(previewMenu.locator('summary')).toBeVisible();
      await previewMenu.locator('summary').click();
      await browserExpect(file.getByLabel('允许页面联网')).toBeVisible();
      await browserExpect(file.getByRole('button', { name: '刷新预览', exact: true })).toBeVisible();
      await previewMenu.locator('summary').click();
    };
    for (const label of ['Absolute delivery', 'Sandbox delivery', 'Relative delivery']) {
      await page.getByRole('link', { name: label, exact: true }).click();
      await confirmPreview();
      if (label === 'Absolute delivery') { await page.reload(); await confirmPreview(); }
      await page.getByTestId('dock-close').click();
    }
    await revealSessionInfo(page);
    await page.getByTestId('session-resources-outputs').getByRole('link', { name: 'report.html', exact: true }).click();
    await confirmPreview();
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it.each(['codex', 'claude-code', 'dsh'])('%s observes actual artifact files and confirms changed content before appending an editable draft on desktop and phone', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, agent), workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    ctx.store.appendEvent({ sessionId, turnId: 'one', itemKey: 'user', kind: 'user.message', data: { text: '交付报告' } });
    const answer = ctx.store.appendEvent({ sessionId, turnId: 'one', itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text: '[报告](<deliverables/需求 清单.md>)\n[缺失文件](deliverables/missing.md)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'one', itemKey: 'done', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const saved = ctx.store.allEvents(sessionId), base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const { width, height } = viewport;
      await writeFile(join(workspace.path, 'deliverables/需求 清单.md'), `# 初版 ${width}`);
      await page.setViewportSize(viewport); await page.goto(`${base}/s/${sessionId}`);
      await browserExpect(page.getByRole('button', { name: '对话目录', exact: true })).toHaveCount(0);
      await page.getByTestId('composer-input').fill(`原始草稿 ${width}`);
      await page.getByTestId('open-artifacts').click();
      await page.getByTestId('artifact-catalog').getByRole('link', { name: /需求 清单.md/ }).click();
      const file = page.getByTestId('delivered-file');
      await browserExpect(file.getByRole('status', { name: '当前工作区文件可读取' })).toHaveAttribute('aria-label', '当前工作区文件可读取');
      await browserExpect(file.getByRole('heading', { name: `初版 ${width}`, exact: true })).toBeVisible();
      await browserExpect(file.getByRole('link', { name: '下载', exact: true })).toBeVisible();
      await browserExpect(file.getByRole('button', { name: '预览', exact: true })).toBeVisible();
      await browserExpect(file.getByRole('button', { name: '源码', exact: true })).toBeVisible();
      await file.locator('.file-editor-more > summary').click();
      await browserExpect(file.locator('.file-editor-details')).toContainText('需求 清单.md');
      await browserExpect(file.locator('.file-editor-details')).toContainText('版本');
      await file.locator('.file-editor-more > summary').click();
      const toolbarGeometry = await page.getByTestId('dock').evaluate(element => {
        const height = (selector: string): number => element.querySelector<HTMLElement>(selector)?.getBoundingClientRect().height ?? 0;
        const dock = height('.dock-head'), file = height('.file-editor-head');
        return { dock, file, total: dock + file };
      });
      console.info(`WD103_ARTIFACT_GEOMETRY ${JSON.stringify({ width, height, ...toolbarGeometry })}`);
      expect(toolbarGeometry.total).toBeLessThanOrEqual(width < 768 ? 120 : 88);
      if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `artifact-valid-${agent}-${width}.png`) });
      const dock = page.getByTestId('dock'), displayMenu = dock.locator('.dock-display-menu');
      await displayMenu.locator('summary').click(); await page.getByTestId('dock-mode-wide').click();
      await browserExpect(dock).toHaveAttribute('data-display-mode', 'wide');
      const wideLayout = await dock.evaluate(element => {
        const columns = element.closest('.session-columns'), main = columns?.querySelector<HTMLElement>('.main');
        return { panelWidth: element.getBoundingClientRect().width, columnsWidth: columns?.getBoundingClientRect().width ?? 0, mainDisplay: main === null || main === undefined ? '' : getComputedStyle(main).display };
      });
      expect(wideLayout.panelWidth).toBeGreaterThanOrEqual(wideLayout.columnsWidth - 2);
      expect(wideLayout.mainDisplay).toBe('none');
      await page.keyboard.press('Escape'); await browserExpect(dock).toHaveAttribute('data-display-mode', 'docked');
      await browserExpect(displayMenu.locator('summary')).toBeFocused();
      await displayMenu.locator('summary').click(); await page.getByTestId('dock-mode-fullscreen').click();
      const fullscreenBox = await dock.boundingBox();
      expect(fullscreenBox).toMatchObject({ x: 0, y: 0, width, height });
      await page.keyboard.press('Escape'); await browserExpect(dock).toHaveAttribute('data-display-mode', 'docked');
      await browserExpect(displayMenu.locator('summary')).toBeFocused();
      await browserExpect(file.getByRole('heading', { name: `初版 ${width}`, exact: true })).toBeVisible();
      if (width < 768) {
        await displayMenu.locator('summary').click(); await page.getByTestId('dock-mode-fullscreen').click();
        await page.getByTestId('dock-back').click();
        await browserExpect(dock).toHaveAttribute('data-display-mode', 'docked');
        await browserExpect(displayMenu.locator('summary')).toBeFocused();
        await browserExpect(file.getByRole('heading', { name: `初版 ${width}`, exact: true })).toBeVisible();
      }
      await writeFile(join(workspace.path, 'deliverables/需求 清单.md'), `# 当前版 ${width}`);
      await file.locator('.file-editor-more > summary').click();
      await file.getByRole('button', { name: '继续修改', exact: true }).click();
      await browserExpect(file.getByRole('alert')).toContainText('文件已变化');
      await browserExpect(page.getByTestId('handoff-dialog')).toHaveCount(0);
      await browserExpect(file.getByRole('heading', { name: `当前版 ${width}`, exact: true })).toBeVisible();
      await file.getByRole('button', { name: '按当前版本继续修改', exact: true }).click();
      await page.getByTestId(`handoff-target-${sessionId}`).click();
      await browserExpect(page.getByTestId('handoff-dialog')).toHaveCount(0);
      await page.waitForURL(url => !url.searchParams.has('dock'));
      const draft = page.getByTestId('composer-input');
      await browserExpect(draft).toHaveValue(new RegExp(`^原始草稿 ${width}[\\s\\S]*来源服务器：`));
      const text = await draft.inputValue();
      expect(text).toContain(`来源服务器：${base}`);
      expect(text).toContain(`来源消息：${answer.seq}`);
      expect(text).toContain(createHash('sha256').update(`# 当前版 ${width}`).digest('hex'));
      expect(text).toContain('修改要求：');
      await page.reload(); await browserExpect(draft).toHaveValue(text);
      await page.getByTestId('open-artifacts').click();
      await page.getByTestId('artifact-catalog').getByRole('link', { name: /missing.md/ }).click();
      await browserExpect(file.getByRole('status')).toHaveText('当前工作区找不到这份成果');
      await browserExpect(page.getByTestId('dock').locator('.dock-display-menu > summary')).toBeVisible();
      await file.locator('.delivered-file-more > summary').click();
      await browserExpect(file.getByRole('button', { name: '继续修改', exact: true })).toBeDisabled();
      if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `file-missing-${agent}-${width}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(ctx.store.allEvents(sessionId)).toEqual(saved);
    }
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 90_000);

it('discards late artifact reads and recovers a failed continuation/recheck without changing a draft', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex'), workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    await writeFile(join(workspace.path, 'deliverables/a.md'), '# OLD A'); await writeFile(join(workspace.path, 'deliverables/b.md'), '# CURRENT B');
    const answer = ctx.store.appendEvent({ sessionId, turnId: 'one', itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text: '[A](deliverables/a.md)\n[B](deliverables/b.md)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'one', itemKey: 'done', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    const saved = ctx.store.allEvents(sessionId), base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.route('**/artifact-file?**', async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('path') !== 'deliverables/a.md') return route.continue();
      const response = await route.fetch(); await gate; await route.fulfill({ response }).catch(() => undefined);
    });
    await page.goto(`${base}/s/${sessionId}`); await page.getByTestId('composer-input').fill('保留草稿');
    await browserExpect.poll(() => ctx.store.getDraft(sessionId).text).toBe('保留草稿');
    const firstRead = page.waitForRequest(request => request.url().includes('artifact-file?') && new URL(request.url()).searchParams.get('path') === 'deliverables/a.md');
    await page.goto(`${base}/s/${sessionId}?${new URLSearchParams({ dock: 'files', path: 'deliverables/a.md', source: String(answer.seq) })}`); await firstRead;
    await page.getByTestId('open-artifacts').click(); await page.getByTestId('artifact-catalog').getByRole('link', { name: /b.md/ }).click();
    const file = page.getByTestId('delivered-file'); await browserExpect(file.getByRole('heading', { name: 'CURRENT B', exact: true })).toBeVisible(); release();
    await browserExpect(file).not.toContainText('OLD A');
    await page.route('**/artifact-file/continue', route => route.fulfill({ status: 409, json: { error: 'Controlled version change' } }));
    await page.route('**/artifact-file?**', route => route.fulfill({ status: 503, json: { error: 'Controlled read failure' } }));
    await file.locator('.file-editor-more > summary').click();
    await file.getByRole('button', { name: '继续修改', exact: true }).click();
    await browserExpect(file.getByRole('alert')).toContainText('重新核对失败');
    await browserExpect(page.getByTestId('handoff-dialog')).toHaveCount(0);
    await page.unroute('**/artifact-file?**'); await page.unroute('**/artifact-file/continue');
    await file.locator('.delivered-file-more > summary').click();
    await file.getByRole('button', { name: '重新核对', exact: true }).click();
    await browserExpect(file.getByRole('heading', { name: 'CURRENT B', exact: true })).toBeVisible();
    await page.getByTestId('dock-close').click(); await browserExpect(page.getByTestId('composer-input')).toHaveValue('保留草稿');
    expect(ctx.store.allEvents(sessionId)).toEqual(saved); expect(errors).toEqual([]);
  } finally { release(); await browser?.close(); await ctx.close(); }
}, 45_000);
