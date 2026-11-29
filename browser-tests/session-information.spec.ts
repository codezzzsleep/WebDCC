import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([1365, 390])('opens complete session information on demand, downloads real output and preserves drafts at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await writeFile(join(workspace.path, 'result.txt'), 'Actual output file\n');
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'original-input', kind: 'user.message', data: { text: 'Inspect the input and output files.' } });
    const read = ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'file-input', kind: 'file.read', data: { path: 'input.md', status: 'completed' } });
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'memory', kind: 'file.read', data: { path: 'MEMORY.md', status: 'failed' } });
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'skill', kind: 'file.read', data: { path: '.skills/example/SKILL.md', status: 'completed' } });
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'output', kind: 'file.change', data: { changes: [{ path: 'result.txt', kind: 'add', added: 1, removed: 0 }], status: 'completed' } });
    for (let i = 0; i < 210; i++) ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: `gap-${i}`, kind: 'command', data: { command: 'check', status: 'completed' } });
    ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    const initialEvents = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const resources: string[] = [], fileBodies: string[] = [], catalogs: string[] = [];
    page.on('request', request => {
      const url = request.url();
      if (url.endsWith('/resources')) resources.push(url);
      if (/\/raw\?|\/files\//u.test(url)) fileBodies.push(url);
      if (url.includes('/input-skills?')) catalogs.push(url);
    });
    await page.goto(`${base}/s/${sessionId}`);
    const entry = page.getByTestId('subagents-toggle'); await entry.waitFor();
    const panel = page.getByTestId('subagent-dock'); const input = page.getByTestId('composer-input');
    await input.fill('Keep my exact draft\nSecond line');
    expect(resources).toEqual([]); expect(fileBodies).toEqual([]); expect(catalogs).toEqual([]);
    await entry.click(); await browserExpect(panel).toBeVisible();
    await browserExpect(panel.getByTestId('session-resources-inputs')).toContainText('input.md');
    await browserExpect(panel.getByTestId('session-resources-memory')).toContainText('读取失败');
    await browserExpect(panel.getByTestId('session-resources-skills')).toContainText('example');
    await browserExpect(panel.getByRole('heading', { name: '子 Agent', exact: true })).toBeVisible();
    expect(fileBodies).toEqual([]); expect(catalogs).toEqual([]);
    const downloadPromise = page.waitForEvent('download');
    await panel.getByTestId('session-resources-outputs').getByRole('link', { name: 'result.txt', exact: true }).click();
    const download = await downloadPromise; const path = await download.path();
    expect(path).not.toBeNull(); expect(await readFile(path!, 'utf8')).toBe('Actual output file\n');
    await panel.getByRole('button', { name: '查看可用技能', exact: true }).click();
    await browserExpect(panel.getByTestId('session-resources-skills')).toContainText('当前 Agent 的可用技能');
    expect(catalogs).toHaveLength(1);
    if (width === 390) {
      await page.keyboard.press('Escape'); await browserExpect(panel).toBeHidden(); await browserExpect(entry).toBeFocused();
    } else await panel.getByRole('button', { name: '收起会话信息' }).click();
    await browserExpect(input).toHaveValue('Keep my exact draft\nSecond line');
    const closedRequests = resources.length;
    await page.waitForTimeout(5200); expect(resources).toHaveLength(closedRequests);
    await entry.click();
    await panel.getByTestId('session-resources-inputs').getByTestId('session-resource').filter({ hasText: 'input.md' }).getByRole('button', { name: '查看过程' }).click();
    await browserExpect(panel).toBeHidden();
    await browserExpect(page.locator(`[data-event-seq="${read.seq}"]`)).toBeVisible();
    await browserExpect(input).toHaveValue('Keep my exact draft\nSecond line');
    expect(ctx.store.allEvents(sessionId)).toEqual(initialEvents);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);

it('keeps resource and observed Memory/Skill records separate when switching among all three Agents', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const sessions = [];
    for (const agent of ['codex', 'claude-code', 'dsh']) {
      const seeded = await seedWorkspaceAndSession(ctx, agent); sessions.push({ ...seeded, agent });
      ctx.store.appendEvent({ sessionId: seeded.sessionId, itemKey: `read-${agent}`, kind: 'file.read', data: { path: `${agent}-input.md`, status: 'completed' } });
    }
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    for (const session of sessions) {
      await page.goto(`${base}/s/${session.sessionId}`);
      await page.getByTestId('subagents-toggle').click();
      const panel = page.getByTestId('subagent-dock');
      await browserExpect(panel.getByTestId('session-resources-inputs')).toContainText(`${session.agent}-input.md`);
      await browserExpect(panel.getByTestId('session-resources-memory')).toContainText('尚未记录');
      for (const other of sessions.filter(other => other.agent !== session.agent)) await browserExpect(panel.getByTestId('session-resources-inputs')).not.toContainText(`${other.agent}-input.md`);
      await page.reload();
      if (!await panel.isVisible()) await page.getByTestId('subagents-toggle').click();
      await browserExpect(panel.getByTestId('session-resources-inputs')).toContainText(`${session.agent}-input.md`);
      await panel.getByRole('button', { name: '收起会话信息' }).click();
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
