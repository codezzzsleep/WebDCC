import { chromium, type Browser } from '@playwright/test';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ClaudeAdapter } from '../packages/adapters/claude/src/adapter.js';
import type { AdapterEvent, EventData } from '@webdcc/protocol';
import { revealSubagents, revealClaudeTask, createSourceTestApp, observeSessionSnapshots } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it('Claude task hierarchy, run outputs and unknown states survive source UI refresh, reconnect and session switching', async () => {
  const evidenceRoot = join(process.cwd(), '.artifacts', 'browser-tests');
  await mkdir(evidenceRoot, { recursive: true });
  const evidenceDirectory = await mkdtemp(join(evidenceRoot, 'claude-tasks-'));
  const ctx = await createSourceTestApp();
  let browser: Browser | undefined;
  try {
    const first = await seedWorkspaceAndSession(ctx, 'claude-code');
    const otherSession = await ctx.manager.createSession({ workspaceId: first.workspaceId, agent: 'claude-code' });
    const other = { sessionId: otherSession.id };
    ctx.store.updateSession(first.sessionId, { title: 'Claude task session' });
    ctx.store.updateSession(other.sessionId, { title: 'Other Claude session' });
    const emitter = ctx.manager.adapter('claude-code') as unknown as { emit(id: string, event: AdapterEvent): void };
    const replay = ClaudeAdapter.replay(first.sessionId);
    let i = 0;
    const feed = (frame: unknown) => {
      for (const event of replay.feed({ i: ++i, t: i, dir: 'in', ch: 'sdk', frame })) emitter.emit(first.sessionId, event);
    };
    const start = (task: string, run = '001', tool = `${task}-tool`, parent?: string) => feed({ type: 'system', subtype: 'task_started',
      session_id: 'controlled-native', uuid: `${task}-${run}`, task_id: task, run_id: run, tool_use_id: tool, parent_task_id: parent,
      description: `${task} task`, is_backgrounded: true, task_type: 'local_agent' });
    const output = (tool: string, id: string, text: string) => feed({ type: 'assistant', uuid: id, session_id: 'controlled-native', parent_tool_use_id: tool,
      message: { id, stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    feed({ type: 'system', subtype: 'init', session_id: 'controlled-native', uuid: 'first-init', model: 'controlled-model', cwd: '/tmp' });
    emitter.emit(first.sessionId, { type: 'turn.start', nativeTurnId: 'parent-turn' });
    start('parent'); start('first', '001', 'first-tool', 'parent'); start('second', '001', 'second-tool', 'parent');
    output('first-tool', 'first-message', 'FIRST CHILD OUTPUT');
    output('second-tool', 'second-message', 'SECOND CHILD OUTPUT');
    feed({ type: 'assistant', uuid: 'main', session_id: 'controlled-native', parent_tool_use_id: null,
      message: { id: 'main', stop_reason: 'end_turn', content: [{ type: 'text', text: 'MAIN ANSWER ONLY' }] } });
    emitter.emit(first.sessionId, { type: 'turn.end', nativeTurnId: 'parent-turn', status: 'completed' });
    const otherReplay = ClaudeAdapter.replay(other.sessionId);
    for (const event of otherReplay.feed({ i: 1, t: 1, dir: 'in', ch: 'sdk', frame: { type: 'system', subtype: 'task_started',
      session_id: 'other-native', uuid: 'other', task_id: 'other', run_id: '001', description: 'OTHER SESSION TASK', is_backgrounded: true } })) emitter.emit(other.sessionId, event);
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address();
    if (!address || typeof address === 'string') throw new Error('missing task browser listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const throughSeq = observeSessionSnapshots(page, first.sessionId);
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${first.sessionId}`);
    await revealSubagents(page); const panel = page.getByTestId('claude-tasks-panel');
    await panel.waitFor();

    const row = (task: string) => panel.locator(`[data-task-id="${task}"]`);
    await expect.poll(() => row('first').textContent()).toContain('FIRST CHILD OUTPUT');
    await expect.poll(() => row('second').textContent()).toContain('SECOND CHILD OUTPUT');
    expect(await row('first').textContent()).not.toContain('SECOND CHILD OUTPUT');
    expect(await row('first').locator('.agent-task-parent').textContent()).toContain('parent task'); expect(await row('second').locator('.agent-task-parent').textContent()).toContain('parent task');
    expect(await page.getByTestId('assistant-message').evaluateAll(elements => elements.map(el => el.getAttribute('data-raw-text')))).toEqual(['MAIN ANSWER ONLY']);
    expect(await panel.getByRole('button', { name: /停止|继续|发送/ }).count()).toBe(0);
    feed({ type: 'system', subtype: 'task_notification', session_id: 'controlled-native', uuid: 'stopped-first', task_id: 'first', run_id: '001',
      status: 'stopped', summary: 'FIRST STOPPED', output_file: '/tmp/first-output' });
    feed({ type: 'system', subtype: 'background_tasks_changed', session_id: 'controlled-native', uuid: 'sibling-level',
      tasks: ['parent', 'second'].map(task_id => ({ task_id, run_id: '001', task_type: 'local_agent', description: `${task_id} task` })) });
    feed({ type: 'system', subtype: 'init', session_id: 'controlled-native', uuid: 'same-query-next-init', model: 'controlled-model', cwd: '/tmp' });
    await expect.poll(() => row('second').locator('.claude-task-status').textContent()).toBe('运行中');
    const expectedTaskBoundary = ctx.store.lastSeq(first.sessionId);
    await page.reload();
    await panel.waitFor();

    await expect.poll(() => row('second').locator('.claude-task-status').textContent()).toBe('运行中');
    emitter.emit(first.sessionId, { type: 'item.complete', itemKey: 'controlled-query-unavailable', kind: 'internal',
      data: { nativeType: 'claude-query-runtime', claudeTaskRuntime: { id: `replay:${first.sessionId}`, state: 'unavailable' } }, scope: 'session' });
    await expect.poll(() => row('second').locator('.claude-task-status').textContent()).toBe('状态待确认');
    expect(await row('first').locator('.claude-task-status').textContent()).toBe('已停止');
    feed({ type: 'system', subtype: 'task_progress', session_id: 'controlled-native', uuid: 'sibling-confirmed', task_id: 'second', run_id: '001', description: 'second task' });
    await expect.poll(() => row('second').locator('.claude-task-status').textContent()).toBe('运行中');
    start('first', '002', 'new-first-tool', 'parent');
    output('new-first-tool', 'new-first-message', 'NEW FIRST RUN OUTPUT');
    feed({ type: 'system', subtype: 'task_notification', session_id: 'controlled-native', uuid: 'failed-second', task_id: 'second', run_id: '001',
      status: 'failed', summary: 'SECOND FAILED', output_file: '/tmp/second-output' });
    feed({ type: 'system', subtype: 'background_tasks_changed', session_id: 'controlled-native', uuid: 'empty-level', tasks: [] });
    await expect.poll(() => row('first').getAttribute('data-run-id')).toBe('002');
    await expect.poll(() => row('first').textContent()).toContain('结果待确认');
    await expect.poll(() => row('second').textContent()).toContain('失败');
    await page.reload();
    await panel.waitFor();
    await expect.poll(() => throughSeq()).toBeGreaterThanOrEqual(expectedTaskBoundary);

    expect(await row('first').textContent()).toContain('NEW FIRST RUN OUTPUT');
    await revealClaudeTask(page, 'first', '原生记录');
    expect(await row('first').getByTestId('claude-task-prior-run').textContent()).toContain('FIRST CHILD OUTPUT');
    await row('first').locator('.claude-task-history > summary').click();
    await row('first').getByRole('button', { name: '查看此运行', exact: true }).click();
    await expect.poll(() => row('first').locator('.claude-task-detail').getAttribute('data-selected-run-id')).toBe('001');
    expect(await row('first').getByRole('tabpanel', { name: '结果', exact: true }).textContent()).toContain('FIRST CHILD OUTPUT');
    expect(await row('first').getByRole('tabpanel', { name: '结果', exact: true }).textContent()).not.toContain('NEW FIRST RUN OUTPUT');
    expect(await row('first').getByRole('button', { name: '停止此任务' }).count()).toBe(0);
    await panel.getByRole('button', { name: '全部任务', exact: true }).click();
    expect(await row('second').textContent()).toContain('SECOND FAILED');
    console.log('task session navigation identities', JSON.stringify(await page.getByTestId('session-row').evaluateAll(rows => rows.map(row => ({ href: row.getAttribute('href'), text: row.textContent })))));
    await page.locator(`a[href="/s/${other.sessionId}"]`).click(); await revealSubagents(page);
    await expect.poll(() => page.getByTestId('claude-tasks-panel').textContent()).toContain('OTHER SESSION TASK');
    expect(await page.getByTestId('claude-tasks-panel').textContent()).not.toContain('FIRST CHILD OUTPUT');
    await page.locator(`a[href="/s/${first.sessionId}"]`).click(); await revealSubagents(page);
    await expect.poll(() => panel.textContent()).toContain('NEW FIRST RUN OUTPUT');
    for (const client of ctx.app.websocketServer.clients) client.terminate();
    feed({ type: 'system', subtype: 'task_updated', session_id: 'controlled-native', uuid: 'reconnected-description', task_id: 'first', run_id: '002',
      patch: { description: 'FIRST RECOVERED TASK' } });
    const recoveredEvent = ctx.store.allEvents(first.sessionId).findLast(event => (event.native as { uuid?: string } | undefined)?.uuid === 'reconnected-description');
    expect(recoveredEvent).toBeDefined();
    await expect.poll(() => throughSeq()).toBeGreaterThanOrEqual(recoveredEvent!.seq);
    await expect.poll(() => panel.textContent()).toContain('FIRST RECOVERED TASK');

    await page.screenshot({ path: join(evidenceDirectory, 'desktop.png'), fullPage: true });
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const mobileThroughSeq = observeSessionSnapshots(mobile, first.sessionId);
    await mobile.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await mobile.goto(`${base}/s/${first.sessionId}`);
    await revealSubagents(mobile);
    const mobilePanel = mobile.getByTestId('claude-tasks-panel');
    await mobilePanel.waitFor();

    await expect.poll(() => mobileThroughSeq()).toBeGreaterThanOrEqual(recoveredEvent!.seq);
    expect(await mobilePanel.locator('[data-task-id="first"]').getAttribute('data-run-id')).toBe('002');
    expect(await mobilePanel.textContent()).toContain('NEW FIRST RUN OUTPUT');
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await mobile.screenshot({ path: join(evidenceDirectory, 'mobile.png'), fullPage: true });
    const events = ctx.store.allEvents(first.sessionId);
    const childEvents = events.filter(event => event.kind === 'assistant.message' && (event.data as EventData['assistant.message']).claudeActor !== undefined);
    expect(childEvents).toHaveLength(3);
    expect(childEvents.every(event => event.turnId === null && event.native !== undefined)).toBe(true);
    console.log('Claude task source browser proof', JSON.stringify({ evidence: 'controlled SDK-shaped producer into actual handler/server/SQLite/WebSocket/Chromium',
      evidenceDirectory, parentAnswer: 'MAIN ANSWER ONLY', childOutputs: childEvents.length, refreshedThroughSeq: throughSeq(), persistedThroughSeq: ctx.store.lastSeq(first.sessionId),
      refresh: true, websocketReconnect: true, sessionSwitch: true, sameQueryInitKeepsSiblingRunning: true, unavailableQueryKeepsTerminalAndUnknown: true,
      realProvider: false, actualStopControl: false }));
  } finally { await browser?.close(); await ctx.close(); }
}, 60000);
