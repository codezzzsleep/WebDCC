import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

async function drawer(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 1440) < 768 && !await page.getByTestId('drawer-backdrop').count()) await page.getByRole('button', { name: '会话列表', exact: true }).first().click();
}

it.each(['codex', 'claude-code', 'dsh'].flatMap(agent => [1440, 390].map(width => ({ agent, width }))))('manages the $agent conversation, including a continuation, from its row and header at $width', async ({ agent, width }) => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('当前项目', ctx.dataDir);
    const otherWorkspace = ctx.store.createWorkspace('另一个项目', join(ctx.dataDir, 'other-project'));
    const parent = ctx.store.createSession({ workspaceId: workspace.id, agent });
    const child = ctx.store.createSession({ workspaceId: workspace.id, agent, parentId: parent.id, handoffKind: 'manual' });
    const other = ctx.store.createSession({ workspaceId: otherWorkspace.id, agent });
    for (const [session, title] of [[parent, '主会话'], [child, '接续会话'], [other, '其他项目会话']] as const) {
      ctx.store.updateSession(session.id, { title });
      ctx.store.appendFeed(session.id, { created: true, agent, workspaceId: session.workspaceId, title, ...(session.parentId ? { parentId: session.parentId, handoffKind: 'manual' as const } : {}) });
    }
    const user = ctx.store.appendEvent({ sessionId: child.id, turnId: 'saved', itemKey: 'user', kind: 'user.message', data: { text: '完整原消息' } });
    ctx.store.appendEvent({ sessionId: child.id, turnId: 'saved', itemKey: 'answer', kind: 'assistant.message', data: { text: '完整原回答' } });
    ctx.store.appendEvent({ sessionId: child.id, turnId: 'saved', itemKey: 'done', kind: 'turn.completed', data: { status: 'completed', durationMs: 0 } });
    ctx.store.setMessagePin(child.id, user.seq, true);
    const legacyPins = ctx.store.messagePins(child.id);
    const source = ctx.store.allEvents(child.id);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${parent.id}`); await drawer(page);
    const row = page.locator(`[data-session-id="${child.id}"]`);
    await browserExpect(row.getByTestId('session-row')).toHaveAttribute('data-depth', '1');
    await row.getByRole('button', { name: '管理会话 接续会话', exact: true }).click();
    const menu = page.getByRole('menu', { name: '会话操作 接续会话', exact: true });
    await browserExpect(menu.getByRole('menuitem', { name: '置顶会话', exact: true })).toBeFocused();
    const bounds = await menu.boundingBox(); expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press('ArrowDown'); await browserExpect(menu.getByRole('menuitem', { name: '归档会话', exact: true })).toBeFocused();
    await page.keyboard.press('Escape'); await browserExpect(row.getByRole('button', { name: '管理会话 接续会话', exact: true })).toBeFocused();
    await page.keyboard.press('Enter'); await browserExpect(menu).toBeVisible(); await page.keyboard.press('Tab');
    await browserExpect(menu).toHaveCount(0); expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
    await row.getByRole('button', { name: '管理会话 接续会话', exact: true }).click();
    await menu.getByRole('menuitem', { name: '置顶会话', exact: true }).click();
    await expect.poll(() => ctx.store.getSession(child.id)?.pinned).toBe(true);
    await browserExpect(page.getByTestId(`workspace-${workspace.id}`).getByTestId('session-row').first()).toHaveAttribute('href', `/s/${child.id}`);
    await browserExpect(row.getByTestId('session-row')).toHaveAttribute('data-depth', '0');
    expect(page.url()).toContain(`/s/${parent.id}`);
    if (width === 390) await browserExpect(page.getByTestId('drawer-backdrop')).toBeVisible();
    await row.getByTestId('session-row').click(); await browserExpect(page.getByTestId('assistant-message')).toContainText('完整原回答');
    await browserExpect(page.getByTestId('message-pin')).toHaveCount(0); await browserExpect(page.getByTestId('pinned-messages')).toHaveCount(0);
    const draft = page.getByTestId('composer-input'); await draft.fill('保留未发送输入');
    const headerAction = async (name: string): Promise<void> => {
      await page.getByTestId('session-more').click(); await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await headerAction('取消置顶会话'); await expect.poll(() => ctx.store.getSession(child.id)?.pinned).toBe(false);
    await headerAction('归档会话'); await expect.poll(() => ctx.store.getSession(child.id)?.archived).toBe(true);
    await browserExpect(draft).toHaveValue('保留未发送输入'); expect(page.url()).toContain(`/s/${child.id}`);
    await headerAction('恢复会话'); await expect.poll(() => ctx.store.getSession(child.id)?.archived).toBe(false);
    await headerAction('置顶会话'); await expect.poll(() => ctx.store.getSession(child.id)?.pinned).toBe(true);
    await page.reload(); await browserExpect(draft).toHaveValue('保留未发送输入'); await drawer(page);
    await browserExpect(page.getByTestId(`workspace-${workspace.id}`).getByTestId('session-row').first()).toHaveAttribute('href', `/s/${child.id}`);
    await row.getByRole('button', { name: '管理会话 接续会话', exact: true }).click(); await menu.getByRole('menuitem', { name: '归档会话', exact: true }).click();
    await browserExpect(row.getByTestId('archived-row')).toBeVisible();
    await row.getByRole('button', { name: '管理会话 接续会话', exact: true }).click(); await menu.getByRole('menuitem', { name: '恢复会话', exact: true }).click();
    await browserExpect(row.getByTestId('session-row')).toBeVisible();
    await row.getByRole('button', { name: '管理会话 接续会话', exact: true }).click(); await menu.getByRole('menuitem', { name: '取消置顶会话', exact: true }).click();
    await browserExpect(row.getByTestId('session-row')).toHaveAttribute('data-depth', '1');
    expect(ctx.store.getSession(child.id)?.parentId).toBe(parent.id);
    expect(ctx.store.getSession(other.id)).toMatchObject({ pinned: false, archived: false });
    expect(ctx.store.messagePins(child.id)).toEqual(legacyPins);
    expect(ctx.store.allEvents(child.id)).toEqual(source);
    expect(errors).toEqual([]); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const evidence = process.env['WDCC_SESSION_ACTION_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, `session-actions-${agent}-${width}.png`) });
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it.each([1440, 390])('uses one information entry with exclusive resource/task tabs and restores focus at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('导航检查', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.appendFeed(session.id, { created: true, workspaceId: workspace.id, agent: 'codex' });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    const header = page.locator('.session-header'), side = page.getByTestId('subagent-dock'), toggle = page.getByTestId('subagents-toggle');
    await browserExpect(header.getByRole('button', { name: '子 Agent', exact: true })).toHaveCount(0);
    await browserExpect(header.getByRole('button', { name: '会话信息', exact: true })).toHaveCount(1);
    if (width < 1024) { await browserExpect(side).toBeHidden(); await toggle.click(); }
    else await browserExpect(side).toBeVisible();
    await browserExpect(side.locator('.title')).toHaveText('会话信息');
    const resources = side.getByRole('tab', { name: '文件与资源', exact: true }), tasks = side.getByRole('tab', { name: '子 Agent', exact: true });
    await browserExpect(resources).toHaveAttribute('aria-selected', 'true');
    await resources.focus(); await page.keyboard.press('ArrowRight');
    await browserExpect(tasks).toBeFocused(); await browserExpect(tasks).toHaveAttribute('aria-selected', 'true');
    await browserExpect(page.locator('#session-info-content')).toBeHidden(); await browserExpect(page.locator('#session-tasks-content')).toBeVisible();
    await browserExpect(page.getByTestId('subagent-model-settings')).toBeVisible();
    await browserExpect(toggle).toHaveAttribute('aria-expanded', 'true');
    await side.getByRole('button', { name: '收起会话信息', exact: true }).click(); await browserExpect(side).toBeHidden();
    if (width < 1024) await browserExpect(toggle).toBeFocused();
    await toggle.click(); await browserExpect(tasks).toHaveAttribute('aria-selected', 'true');
    await resources.click(); await browserExpect(page.locator('#session-tasks-content')).toBeHidden();
    await browserExpect(side.getByTestId('subagent-model-settings')).not.toBeVisible();
    await browserExpect(side.locator('.session-subagent-link')).toHaveCount(0);
    await page.reload(); await browserExpect(resources).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env['WDCC_SESSION_ACTION_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_SESSION_ACTION_EVIDENCE_DIR'], `session-info-${width}.png`) });
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
