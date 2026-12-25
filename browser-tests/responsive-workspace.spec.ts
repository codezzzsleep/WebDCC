import { chromium, type Browser, type Locator, type Page } from '@playwright/test';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

async function reachable(control: Locator): Promise<boolean> {
  return control.evaluate(element => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2; const y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return box.width > 0 && box.height > 0 && x >= 0 && x < innerWidth && y >= 0 && y < innerHeight
      && hit !== null && (hit === element || element.contains(hit));
  });
}
async function screenshot(page: Page, name: string): Promise<void> {
  const directory = process.env['WDCC_EXPERIENCE_EVIDENCE_DIR'];
  if (directory) await page.screenshot({ path: join(directory, name + '.png'), fullPage: true });
}

it.each([{ width: 390, height: 844 }, { width: 1366, height: 650 }, { width: 390, height: 420 }])('new page workspace and composer stay reachable with a long draft and attachment at $width×$height', async viewport => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.createWorkspace('另一个工作区', ctx.dataDir);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/new?w=${workspaceId}&agent=codex`);
    const input = page.getByTestId('new-session-input'); await expect.poll(() => input.isEnabled()).toBe(true);
    const main = page.getByTestId('new-session'); const chooser = page.getByTestId('workspace-chip');
    await main.evaluate(el => { el.scrollTop = 0; });
    await expect.poll(() => reachable(chooser)).toBe(true);
    await chooser.click(); await page.getByRole('menuitemradio').filter({ hasText: '另一个工作区' }).click();
    await expect.poll(() => input.isEnabled()).toBe(true);
    expect(await chooser.innerText()).toBe('另一个工作区');
    await chooser.click(); await page.getByRole('menuitemradio').filter({ hasText: '测试工作区' }).click();
    await expect.poll(() => input.isEnabled()).toBe(true);
    await input.fill('请检查文件，正文应保留。\n'.repeat(36));
    await page.getByTestId('add-file-input').setInputFiles({ name: 'Model-Agent-RAG-参赛推文.md', mimeType: 'text/markdown', buffer: Buffer.from('# layout original') });
    await expect.poll(() => input.inputValue()).toContain('.webdcc/uploads/');
    const draft = await input.inputValue();
    await main.evaluate(el => { el.scrollTop = 0; });
    await expect.poll(() => reachable(chooser)).toBe(true);
    await screenshot(page, `new-${viewport.width}-${viewport.height}-workspace`);
    await chooser.click(); await page.getByRole('menuitemradio').filter({ hasText: '另一个工作区' }).click();
    await expect.poll(() => input.isEnabled()).toBe(true); await chooser.click();
    await page.getByRole('menuitemradio').filter({ hasText: '测试工作区' }).click();
    await expect.poll(() => input.inputValue()).toBe(draft);
    await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect.poll(() => reachable(page.getByTestId('new-session-send'))).toBe(true);
    await page.getByTestId('model-menu').click(); await page.getByRole('menu').last().waitFor();
    await screenshot(page, `new-${viewport.width}-${viewport.height}-composer`);
    await page.keyboard.press('Escape'); await page.reload();
    await expect.poll(() => input.inputValue()).toBe(draft);
    await main.evaluate(el => { el.scrollTop = 0; }); await expect.poll(() => reachable(chooser)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(new URL(page.url()).pathname).toBe('/new');
  } finally { await browser?.close(); await ctx.close(); }
}, 40_000);

async function withMobileWorkspace(check: (page: Page, base: string, workspaceId: string, sessionId: string) => Promise<void>): Promise<void> {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { workspaceId, sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await check(page, base, workspaceId, sessionId);
  } finally { await browser?.close(); await ctx.close(); }
}

it('mobile drawers open from a new page and a resized collapsed tablet, navigate and close without losing drafts', () =>
  withMobileWorkspace(async (page, base, workspaceId, sessionId) => {
    await page.goto(`${base}/new?w=${workspaceId}&agent=codex`);
    const input = page.getByTestId('new-session-input'); await expect.poll(() => input.isEnabled()).toBe(true);
    const expectClosedDrawer = async (): Promise<void> => {
      const sidebar = page.getByTestId('sidebar');
      await expect.poll(() => sidebar.evaluate(el => getComputedStyle(el).visibility)).toBe('hidden');
      expect(await sidebar.evaluate(el => {
        el.querySelector<HTMLElement>('button')!.focus();
        return el.contains(document.activeElement);
      })).toBe(false);
    };
    await expectClosedDrawer();
    await input.fill('抽屉打开与切换会话后应保留');
    await page.getByTestId('drawer-toggle').click();
    const history = page.locator(`[data-testid="session-row"][href="/s/${sessionId}"]`);
    await expect.poll(() => page.getByTestId('sidebar').evaluate(el => Math.abs(el.getBoundingClientRect().left) < 1)).toBe(true);
    await expect.poll(() => reachable(history)).toBe(true);
    await screenshot(page, 'new-mobile-drawer'); await history.click();
    await page.getByTestId('composer-input').waitFor(); await expect.poll(() => page.getByTestId('drawer-backdrop').count()).toBe(0);
    await expectClosedDrawer();
    await page.getByTestId('drawer-toggle').click(); await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
    await expect.poll(() => page.getByTestId('drawer-backdrop').count()).toBe(0);
    await page.setViewportSize({ width: 900, height: 760 }); await page.reload();
    await page.getByRole('button', { name: '展开侧边栏', exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 }); await page.getByTestId('drawer-toggle').click();
    await expect.poll(() => page.getByTestId('sidebar').evaluate(el => Math.abs(el.getBoundingClientRect().left) < 1)).toBe(true);
    await expect.poll(() => reachable(history)).toBe(true); await screenshot(page, 'tablet-to-mobile-drawer');
    await page.getByTestId('nav-new').click(); await expect.poll(() => input.inputValue()).toBe('抽屉打开与切换会话后应保留');
    await expect.poll(() => page.getByTestId('drawer-backdrop').count()).toBe(0);
    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('nav-providers').click(); await page.waitForURL('**/settings/providers');
    await expect.poll(() => page.getByTestId('drawer-backdrop').count()).toBe(0);
  }), 40_000);

it('mobile comparison and more menus fit the header and return focus on Escape', () =>
  withMobileWorkspace(async (page, base, _workspaceId, sessionId) => {
    await page.goto(`${base}/s/${sessionId}`);
    const header = page.getByTestId('session-header');
    await header.waitFor();
    expect(await header.getByTestId('dock-toggle').getAttribute('aria-label')).toContain('并排');
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const id of ['dock-toggle', 'session-more']) {
        const trigger = header.getByTestId(id);
        await trigger.click();
        const menu = header.getByRole('menu');
        await menu.waitFor();
        const box = await menu.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(10);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width - 10);
        expect(await menu.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        await expect.poll(() => trigger.evaluate(el => document.activeElement === el)).toBe(true);
      }
    }
  }));

it('file edits survive a delayed reload, handle selected lines and IME, and offer manual copy', () =>
  withMobileWorkspace(async (page, base, workspaceId, sessionId) => {
    const file = { path: 'notes.txt', content: 'disk', truncated: false, editable: true, version: 'v1' };
    const read = `${base}/api/workspaces/${workspaceId}/fs?path=${file.path}`;
    await page.route(read, route => route.fulfill({ json: file }));
    await page.goto(`${base}/s/${sessionId}?dock=files&path=${file.path}`);
    const preview = page.getByTestId('file-preview');
    await preview.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = preview.getByRole('textbox', { name: '编辑 notes.txt' });
    const indented = '  one\n  two\n  three';
    await editor.fill(indented);
    await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 12));
    await editor.press('Shift+Tab');
    expect(await editor.inputValue()).toBe('one\ntwo\n  three');
    await expect.poll(() => editor.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 8]);
    await editor.press('Tab');
    expect(await editor.inputValue()).toBe(indented);
    for (const key of ['Tab', 'Escape']) {
      for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
        const passed = await editor.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown', {
          ...init, bubbles: true, cancelable: true,
        })) && document.activeElement === el, { key, ...ime });
        expect(passed).toBe(true);
      }
    }
    expect(await editor.inputValue()).toBe(indented);

    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    await page.route(read, async route => { await delayed; await route.fulfill({ json: file }); }, { times: 1 });
    const requested = page.waitForRequest(read);
    page.once('dialog', dialog => dialog.accept());
    await preview.getByRole('button', { name: '取消编辑' }).click();
    await requested;
    const newer = 'newer draft\n第二行';
    await editor.fill(newer);
    release();
    await preview.getByRole('alert').filter({ hasText: '已保留当前内容' }).waitFor();
    expect(await editor.inputValue()).toBe(newer);
    await page.reload();
    expect(await editor.inputValue()).toBe(newer);

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new DOMException('Denied', 'NotAllowedError'); } } });
      document.execCommand = () => false;
    });
    for (const [button, subject, expected] of [['复制内容', '文件内容', newer], ['复制当前路径', '当前路径', file.path]] as const) {
      await page.getByRole('button', { name: button, exact: true }).click();
      const field = page.getByRole('textbox', { name: `手动复制${subject}` });
      await field.waitFor();
      expect(await field.inputValue()).toBe(expected);
      expect(await field.evaluate((el: HTMLTextAreaElement) =>
        el.readOnly && el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true);
      await field.press('Escape');
      await field.waitFor({ state: 'hidden' });
    }
  }));
