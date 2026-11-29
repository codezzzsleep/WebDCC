import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createSourceTestApp, observeSessionSnapshots } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('%s cached long execution shows history loading instead of a false running state', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  let release: (() => void) | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const common = { sessionId, turnId: 'long-turn' };
    ctx.store.updateSession(sessionId, { status: 'running' });
    ctx.store.appendFeed(sessionId, { status: 'running' });
    ctx.store.appendEvent({ ...common, itemKey: 'start', kind: 'turn.started', data: {} });
    ctx.store.appendEvent({ ...common, itemKey: 'input', kind: 'user.message', data: { text: 'A long execution', clientCommandId: 'original-input' } });
    for (let i = 0; i < 1200; i++) ctx.store.appendEvent({ ...common, itemKey: `step-${i}`, kind: 'command', data: { command: `check ${i}`, status: 'completed', exitCode: 0, outputTail: 'original output' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const snapshot = observeSessionSnapshots(page, sessionId);
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await expect.poll(snapshot).toBe(1202);
    await browserExpect(page.locator('.turn-title.running')).toBeVisible();
    // A real completed session is opened with an older running IndexedDB window.
    await page.goto(`${base}/new`);
    ctx.store.appendEvent({ ...common, itemKey: 'answer', kind: 'assistant.message', data: { text: 'Original final answer' } });
    ctx.store.appendEvent({ ...common, itemKey: 'end', kind: 'turn.completed', data: { status: 'completed' } });
    ctx.store.updateSession(sessionId, { status: 'idle' });
    ctx.store.appendFeed(sessionId, { status: 'idle' });
    const original = ctx.store.allEvents(sessionId);
    const gate = new Promise<void>(resolve => { release = resolve; });
    let fetching = false;
    await page.route(`${base}/api/sessions/${sessionId}/events?*`, async route => {
      fetching = true; await gate; await route.continue();
    });
    await page.goto(`${base}/s/${sessionId}`);
    await expect.poll(() => fetching).toBe(true);
    await browserExpect(page.locator(`a[data-testid="session-row"][href="/s/${sessionId}"] .status-idle`)).toHaveCount(1);
    const evidence = process.env['WDCC_SUBAGENT_EXPERIENCE_EVIDENCE_DIR'];
    if (evidence) {
      await page.screenshot({ path: join(evidence, `${agent}-history-loading.png`) });
      await writeFile(join(evidence, `${agent}-loading.json`), JSON.stringify({ agent, events: original.length,
        runningLabels: await page.locator('.turn-title.running').count(), loading: await page.getByTestId('history-sync-status').allTextContents() }, null, 2));
    }
    await browserExpect(page.locator('.turn-title.running')).toHaveCount(0);
    await browserExpect(page.getByTestId('history-sync-status')).toContainText('加载');
    release();
    await expect.poll(snapshot).toBe(1204);
    await browserExpect(page.getByText('Original final answer', { exact: true })).toBeVisible();
    await browserExpect(page.getByTestId('history-sync-status')).toHaveCount(0);
    await browserExpect(page.locator('.turn-title.running')).toHaveCount(0);
    await page.reload();
    await expect.poll(snapshot).toBe(1204);
    await browserExpect(page.getByText('Original final answer', { exact: true })).toBeVisible();
    expect(ctx.store.allEvents(sessionId)).toEqual(original); expect(errors).toEqual([]);
  } finally { release?.(); await browser?.close(); await ctx.close(); }
}, 30_000);

it.each([1365, 390])('many Codex children and long child results preserve the conversation and composer at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const text = '# Child result\n\n' + 'A readable paragraph with **formatted findings**.\n\n'.repeat(100) + '\nFINAL CHILD MARKER';
    for (let i = 0; i < 12; i++) ctx.store.appendEvent({ sessionId, turnId: null, itemKey: `child-${i}`, kind: 'tool.call',
      data: { name: 'subagent', status: 'completed', input: { agent: 'codex', childId: `native-child-${i}-${'x'.repeat(120)}`, parentThreadId: 'parent-native', nativeStatus: 'completed', agentPath: `/root/reviewer_${i}` },
        output: { result: { nativeTurnId: `child-turn-${i}`, itemId: `result-${i}`, text } } } });
    const original = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 844 } });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await page.getByTestId('subagents-toggle').click();
    const panel = page.getByTestId('codex-subagents-panel'); await panel.waitFor();
    const master = panel.locator(':scope > details > summary');
    if (await panel.locator(':scope > details').getAttribute('open') === null) await master.click();
    const child = panel.locator('details[data-child-id]').first();
    if (await child.count()) await child.locator(':scope > summary').click();
    else await panel.locator('summary').first().click();
    await browserExpect(panel.getByRole('heading', { name: 'Child result', exact: true })).toBeVisible();
    const evidence = process.env['WDCC_SUBAGENT_EXPERIENCE_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, `codex-children-${width}.png`) });
    const geometry = await page.evaluate(() => {
      const timeline = document.querySelector('[data-testid="timeline"]')!.getBoundingClientRect();
      const panel = document.querySelector('[data-testid="codex-subagents-panel"]')!.getBoundingClientRect();
      const input = document.querySelector('[data-testid="composer-textarea"]') ?? document.querySelector('textarea');
      const composer = input?.getBoundingClientRect();
      return { timelineHeight: timeline.height, panelHeight: panel.height, inputTop: composer?.top, inputBottom: composer?.bottom,
        viewportHeight: innerHeight, horizontalOverflow: document.documentElement.scrollWidth > innerWidth };
    });
    if (evidence) await writeFile(join(evidence, `codex-children-${width}.json`), JSON.stringify(geometry, null, 2));
    expect(geometry.timelineHeight).toBeGreaterThan(200);
    expect(geometry.inputTop).toBeGreaterThan(0); expect(geometry.inputBottom).toBeLessThanOrEqual(geometry.viewportHeight);
    const side = await page.getByTestId('subagent-dock').boundingBox();
    expect(side!.height).toBe(844);
    if (width >= 1280) { const main = await page.getByTestId('main-column').boundingBox(); expect(side!.x).toBeGreaterThanOrEqual(main!.x + main!.width); }
    expect(geometry.horizontalOverflow).toBe(false);
    await browserExpect(panel.getByRole('heading', { name: 'Child result', exact: true })).toBeVisible();
    await panel.getByText('FINAL CHILD MARKER', { exact: true }).scrollIntoViewIfNeeded();
    await browserExpect(panel.getByText('FINAL CHILD MARKER', { exact: true })).toBeVisible();
    await master.click(); await page.getByRole('button', { name: '收起子 Agent' }).click();
    await page.locator('textarea').fill('Continue the parent task');
    expect(await page.locator('textarea').inputValue()).toBe('Continue the parent task');
    await page.getByTestId('subagents-toggle').click();
    await master.click(); await browserExpect(panel.getByTestId('codex-child-result').first()).toBeVisible();
    await panel.getByRole('button', { name: '全部任务', exact: true }).click();
    const lastChild = panel.getByTestId('codex-child').last();
    await lastChild.locator(':scope > summary').click();
    await browserExpect(panel.getByRole('heading', { name: 'Child result', exact: true })).toBeInViewport();
    await panel.getByRole('button', { name: '全部任务', exact: true }).click();
    await browserExpect(lastChild.locator(':scope > summary')).toBeFocused();
    await browserExpect(lastChild.locator(':scope > summary')).toBeInViewport();
    expect(ctx.store.allEvents(sessionId)).toEqual(original); expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it.each(['codex', 'claude-code', 'dsh'])('%s completion feed arriving before its final record never continues to claim execution is running', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  const held: (() => void)[] = [];
  let releaseResult: (() => void) | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    ctx.store.updateSession(sessionId, { status: 'running' });
    ctx.store.appendFeed(sessionId, { status: 'running' });
    const common = { sessionId, turnId: 'source-turn' };
    ctx.store.appendEvent({ ...common, itemKey: 'start', kind: 'turn.started', data: {} });
    ctx.store.appendEvent({ ...common, itemKey: 'user', kind: 'user.message', data: { text: 'Original request', clientCommandId: 'original-command' } });
    for (let i = 0; i < 1200; i++) ctx.store.appendEvent({ ...common, itemKey: `command-${i}`, kind: 'command', data: { command: `step ${i}`, status: 'completed' } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.routeWebSocket('**/api/ws', socket => {
      const server = socket.connectToServer();
      server.onMessage(message => {
        const value = JSON.parse(String(message)) as { op?: string; event?: { kind?: string } };
        if (value.op === 'event' && value.event?.kind === 'turn.completed') held.push(() => socket.send(message));
        else socket.send(message);
      });
    });
    const snapshot = observeSessionSnapshots(page, sessionId);
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await expect.poll(snapshot).toBe(1202);
    await browserExpect(page.locator('.turn-title.running')).toBeVisible();
    let readingResult = false;
    const resultGate = new Promise<void>(resolve => { releaseResult = resolve; });
    await page.route(`${base}/api/sessions/${sessionId}/events?*`, async route => { readingResult = true; await resultGate; await route.continue(); });
    const final = ctx.store.appendEvent({ ...common, itemKey: 'final', kind: 'turn.completed', data: { status: 'completed' } });
    ctx.store.updateSession(sessionId, { status: 'idle' });
    const feedSeq = ctx.store.appendFeed(sessionId, { status: 'idle' });
    for (const socket of ctx.app.websocketServer.clients) {
      socket.send(JSON.stringify({ op: 'event', event: final }));
      socket.send(JSON.stringify({ op: 'feed', sessionId, feedSeq, patch: { status: 'idle' } }));
    }
    await expect.poll(() => held.length).toBe(1);
    await browserExpect(page.locator(`a[data-testid="session-row"][href="/s/${sessionId}"] .status-idle`)).toHaveCount(1);
    const evidence = process.env['WDCC_SUBAGENT_EXPERIENCE_EVIDENCE_DIR'];
    if (evidence) {
      await page.screenshot({ path: join(evidence, `${agent}-completion-delayed.png`) });
      await writeFile(join(evidence, `${agent}-completion-delayed.json`), JSON.stringify({ runningLabels: await page.locator('.turn-title.running').count(), heldFinalRecord: held.length, sourceStatus: ctx.store.getSession(sessionId)?.status }, null, 2));
    }
    await browserExpect(page.locator('.turn-title.running')).toHaveCount(0);
    await browserExpect(page.getByTestId('history-sync-status')).toContainText('加载');
    await expect.poll(() => readingResult).toBe(true);
    releaseResult();
    // The bounded HTTP page recovers completion even while the final WS record is withheld.
    await browserExpect(page.getByTestId('history-sync-status')).toHaveCount(0);
    expect(held).toHaveLength(1);
    held.splice(0).forEach(send => send());
    await browserExpect(page.locator('.turn-title')).toContainText('已完成');
    expect(ctx.store.allEvents(sessionId)).toHaveLength(1203);
  } finally { releaseResult?.(); held.splice(0).forEach(send => send()); await browser?.close(); await ctx.close(); }
}, 30_000);
