import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from '@playwright/test';
import type { AgentAdapter } from '@webdcc/protocol';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';

async function screenshot(page: Page, name: string): Promise<void> {
  const directory = process.env['WDCC_VISUAL_LAYOUT_EVIDENCE_DIR'];
  if (directory) await page.screenshot({ path: join(directory, `${name}.png`) });
}

async function textLayoutIssues(region: Locator): Promise<string[]> {
  return region.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const ranges: { text: string; rect: DOMRect }[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (!node.textContent?.trim() || !node.parentElement?.checkVisibility()) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width && rect.height) ranges.push({ text: node.textContent.trim(), rect });
    }
    const issues: string[] = [];
    for (let i = 0; i < ranges.length; i++) {
      const { text, rect } = ranges[i]!;
      if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) issues.push(`clipped: ${text}`);
      for (const other of ranges.slice(i + 1)) {
        if (Math.min(rect.right, other.rect.right) - Math.max(rect.left, other.rect.left) > 1
          && Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top) > 1) issues.push(`overlap: ${text} / ${other.text}`);
      }
    }
    return issues;
  });
}

it('keeps real two-way network labels and all server metrics readable through value changes, details, themes and sidebar widths', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    ctx.store.createWorkspace('布局检查', ctx.dataDir);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    let rx = 47.4 * 1024, tx = 19.4 * 1024;
    await page.route('**/api/system/metrics', route => route.fulfill({ json: {
      at: new Date().toISOString(), cpu: { usagePercent: 100, load1: 12.3, processPercent: 1 },
      memory: { totalBytes: 32 * 1024 ** 3, usedBytes: 32 * 1024 ** 3, availableBytes: 0, usedPercent: 100, processRssBytes: 1024 ** 3 },
      network: { rxBytes: 1234567890, txBytes: 1234567890, rxBytesPerSec: rx, txBytesPerSec: tx },
      disk: { totalBytes: 512 * 1024 ** 3, usedBytes: 512 * 1024 ** 3, availableBytes: 0, usedPercent: 95.5 },
    } }));
    await page.goto(`${base}/new`);
    const metrics = page.getByRole('region', { name: '服务器资源使用情况' });
    await browserExpect(metrics).toContainText('47.4 KB/s'); await browserExpect(metrics).toContainText('19.4 KB/s');
    await screenshot(page, 'metrics-kb-before-assertion');
    expect(await textLayoutIssues(metrics)).toEqual([]);
    rx = tx = 999.9 * 1024 ** 2;
    await browserExpect(metrics).toContainText('999.9 MB/s', { timeout: 6000 });
    for (const width of [1440, 840, 390]) {
      await page.setViewportSize({ width, height: 960 });
      await page.reload();
      if (width === 840) await page.getByRole('button', { name: '展开侧边栏', exact: true }).click();
      if (width === 390) await page.getByRole('button', { name: '会话列表', exact: true }).first().click();
      await browserExpect(metrics).toBeVisible();
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        for (const expanded of [false, true]) {
          const toggle = metrics.getByRole('button');
          if ((await toggle.getAttribute('aria-expanded') === 'true') !== expanded) await toggle.click();
          expect(await textLayoutIssues(metrics), `${width}px ${theme} expanded=${expanded}`).toEqual([]);
        }
        await screenshot(page, `metrics-${width}-${theme}`);
      }
      await metrics.getByRole('button').click();
    }
    await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
    await page.getByRole('button', { name: '会话列表', exact: true }).first().click();
    await browserExpect(metrics).toBeVisible();
    rx = tx = 0; await browserExpect(metrics).toContainText('0 B/s', { timeout: 6000 });
    expect(await textLayoutIssues(metrics)).toEqual([]);
    await page.setViewportSize({ width: 1440, height: 960 }); await page.reload();
    await browserExpect(metrics).toBeVisible(); rx = tx = 999.9 * 1024 ** 2;
    await browserExpect(metrics).toContainText('999.9 MB/s', { timeout: 6000 });
    await metrics.locator('.server-metrics-summary').evaluate(element => { element.style.fontSize = '14px'; });
    expect(await textLayoutIssues(metrics)).toEqual([]);
    await page.evaluate(() => { document.documentElement.style.zoom = '1.25'; });
    expect(await textLayoutIssues(metrics)).toEqual([]);
    await screenshot(page, 'metrics-larger-text-zoom');
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it('groups Watchdog status with its settings on the centred reading column through long recovery text and narrow panes', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1000 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    let recovering = false;
    await page.route('**/api/watchdog', route => route.fulfill({ json: { settings: { enabled: true, maxAttempts: null, maxHandoffs: 0, baseDelaySeconds: 60, maxDelaySeconds: 60 },
      jobs: recovering ? [{ sessionId, rootSessionId: sessionId, failedTurnId: 'original-turn', action: 'continue', status: 'scheduled', attempts: 1, retries: 1, handoffs: 0,
        detail: '等待原生运行恢复，保留原始会话与输入。'.repeat(15), nextAttemptAt: null, updatedAt: new Date().toISOString() }] : [] } }));
    await page.goto(`${base}/s/${sessionId}`);
    const bar = page.getByTestId('watchdog-bar'); await browserExpect(bar).toBeVisible();
    await screenshot(page, 'watchdog-wide-before-assertion');
    for (const width of [1920, 1440, 1024, 840, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const dock of ['', 'files']) {
        await page.goto(`${base}/s/${sessionId}${dock ? '?dock=files' : ''}`);
        if (dock && width < 1024) continue;
        await browserExpect(bar).toBeVisible();
        const boxes = await bar.evaluate(element => {
          const main = element.closest('main')!.getBoundingClientRect(), own = element.getBoundingClientRect();
          const actions = element.querySelector('.row-actions')!.getBoundingClientRect();
          const status = element.querySelector(':scope > span')!.getBoundingClientRect();
          return { mainCenter: main.left + main.width / 2, barCenter: own.left + own.width / 2, mainWidth: main.width, barWidth: own.width, actionGap: actions.left - status.right };
        });
        expect(Math.abs(boxes.barCenter - boxes.mainCenter), `${width}px ${dock} status centre`).toBeLessThanOrEqual(1);
        expect(boxes.barWidth).toBeLessThanOrEqual(780); expect(boxes.barWidth).toBeGreaterThanOrEqual(Math.min(780, boxes.mainWidth - 64));
        expect(boxes.actionGap, `${width}px ${dock} grouped settings`).toBeGreaterThanOrEqual(8);
        expect(boxes.actionGap, `${width}px ${dock} grouped settings`).toBeLessThanOrEqual(12);
        expect(await textLayoutIssues(bar)).toEqual([]);
      }
    }
    recovering = true; await page.goto(`${base}/s/${sessionId}`);
    await browserExpect(bar).toContainText('等待原生运行恢复');
    await browserExpect(bar.getByRole('button', { name: '取消后续恢复' })).toBeInViewport();
    expect(await textLayoutIssues(bar)).toEqual([]);
    await screenshot(page, 'watchdog-mobile-recovery');
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it('opens native history in a right-hand drawer from the aligned new-session column', async () => {
  const ctx = await createSourceTestApp();
  let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('项目工作区', ctx.dataDir);
    const profileFingerprint = 'a'.repeat(64);
    const revision = 'b'.repeat(64);
    const nativeId = 'native-history-fixture';
    const queries: Array<string | undefined> = [];
    const registerHistoryAdapter = (id: 'codex' | 'claude-code' | 'dsh' | 'antigravity') => {
      const adapter: AgentAdapter = new FakeAdapter({ id });
      adapter.listNativeSessionDirectory = async (cwd, options) => {
        expect(cwd).toBe(ctx.dataDir);
        queries.push(options.query);
        return { agent: id, profileFingerprint, entries: [{ nativeId, title: '整理工作记录', lastModified: 1, revision }], nextOffset: 0, hasMore: false };
      };
      adapter.previewNativeSession = async (cwd, requestedId, options) => {
        expect(cwd).toBe(ctx.dataDir);
        expect(requestedId).toBe(nativeId);
        expect(options.revision).toBe(revision);
        return { nativeId, profileFingerprint, revision, messages: [{ type: 'user', uuid: 'fixture-message', message: { content: '检查上次的工作记录' } }], nextOffset: 0, hasMore: false };
      };
      ctx.manager.registerAdapter(adapter);
    };
    registerHistoryAdapter('codex');
    registerHistoryAdapter('dsh');
    registerHistoryAdapter('antigravity');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
      const previousRequests = queries.length;
      await page.goto(base + '/new?w=' + workspace.id + '&agent=codex');
      const trigger = page.getByRole('button', { name: '会话历史', exact: true });
      await browserExpect(trigger).toBeVisible();
      expect(queries).toHaveLength(previousRequests);
      const cards = (await page.locator('.agent-cards').boundingBox())!;
      const entry = (await trigger.boundingBox())!;
      expect(Math.abs(entry.x + entry.width - cards.x - cards.width)).toBeLessThanOrEqual(2);

      await trigger.click();
      const panel = page.getByRole('dialog', { name: 'Codex 会话历史' });
      const session = panel.getByRole('button', { name: '整理工作记录' });
      await browserExpect(session).toBeVisible();
      const drawer = (await panel.boundingBox())!;
      expect(drawer.x).toBeGreaterThanOrEqual(0);
      expect(Math.abs(drawer.x + drawer.width - width)).toBeLessThanOrEqual(1);
      await panel.getByRole('searchbox').fill('整理');
      await panel.getByRole('button', { name: '搜索', exact: true }).click();
      await browserExpect(session).toBeEnabled();
      expect(queries.slice(previousRequests)).toEqual([undefined, '整理']);
      await session.click();
      await browserExpect(panel.getByText('检查上次的工作记录', { exact: true })).toBeVisible();
      await screenshot(page, 'native-history-drawer-' + width);
      await page.keyboard.press('Escape');
      await browserExpect(panel).toBeHidden();
      await browserExpect(trigger).toBeFocused();
      if (width === 1440) {
        for (const [id, title] of [['dsh', 'DeepSeek Harness 会话历史'], ['antigravity', 'Antigravity 会话历史']] as const) {
          await page.getByTestId(`agent-card-${id}`).click();
          await browserExpect(trigger).toBeVisible();
          await trigger.click();
          const agentPanel = page.getByRole('dialog', { name: title });
          await browserExpect(agentPanel.getByRole('button', { name: '整理工作记录' })).toBeVisible();
          await page.keyboard.press('Escape');
          await browserExpect(agentPanel).toBeHidden();
        }
      }
      await page.close();
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 50_000);

it('aligns the new-session title, Agent choices and composer to the main reading column on wide and narrow screens', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('项目工作区', ctx.dataDir);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/new?w=${workspace.id}`); await browserExpect(page.getByTestId('new-session-input')).toBeEnabled();
    await screenshot(page, 'home-wide-before-assertion');
    for (const width of [1920, 1440, 840, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1080 });
      const geometry = await page.getByTestId('new-session').evaluate(element => {
        const box = (selector: string) => { const b = element.querySelector(selector)!.getBoundingClientRect(); return { left: b.left, right: b.right, center: b.left + b.width / 2, width: b.width }; };
        const b = element.getBoundingClientRect();
        return { main: { left: b.left, right: b.right, center: b.left + b.width / 2 }, title: box('.home-title'), cards: box('.agent-cards'), composer: box('.composer-wrap:has(textarea)') };
      });
      for (const part of [geometry.title, geometry.cards, geometry.composer]) {
        expect(Math.abs(part.center - geometry.main.center), `${width}px column centre`).toBeLessThanOrEqual(2);
        expect(part.left).toBeGreaterThanOrEqual(geometry.main.left); expect(part.right).toBeLessThanOrEqual(geometry.main.right);
      }
      if (width >= 768) expect(Math.abs(geometry.cards.width - geometry.composer.width)).toBeLessThanOrEqual(2);
      for (const agent of ['codex', 'claude-code', 'dsh']) {
        await page.getByTestId(`agent-card-${agent}`).click(); await page.getByTestId('new-session-input').fill(`${agent}原始草稿`);
        await browserExpect(page.getByTestId('new-session-input')).toHaveValue(`${agent}原始草稿`);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await screenshot(page, `home-aligned-${width}`);
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it('keeps long workspace names and their selection menus within the actual viewport while preserving full names', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const longName = 'VeryLongWorkspaceName'.repeat(5);
    const workspace = ctx.store.createWorkspace(longName, ctx.dataDir);
    const other = ctx.store.createWorkspace('很长的中文工作区名称'.repeat(10), join(ctx.dataDir, 'other'));
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    for (const width of [1920, 1440, 840, 390, 320]) {
      await page.setViewportSize({ width, height: 844 }); await page.goto(`${base}/new?w=${workspace.id}`);
      const chip = page.getByTestId('workspace-chip'); await browserExpect(chip).toContainText(longName);
      const bounds = await chip.boundingBox(); expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await browserExpect(chip).toHaveAttribute('title', longName);
      expect(await page.locator('.home-title h1').evaluate(element => element.getBoundingClientRect().height <= parseFloat(getComputedStyle(element).lineHeight) + 6)).toBe(true);
      await chip.click(); const menu = page.getByRole('menu');
      const popup = await menu.boundingBox(); expect(popup!.x).toBeGreaterThanOrEqual(0); expect(popup!.x + popup!.width).toBeLessThanOrEqual(width);
      await menu.getByRole('menuitemradio').filter({ hasText: other.name }).click(); await browserExpect(chip).toContainText(other.name);
      const after = await chip.boundingBox(); expect(after!.x + after!.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await screenshot(page, `home-long-name-${width}`);
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
