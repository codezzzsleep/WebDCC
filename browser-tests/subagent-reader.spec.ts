import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EventData } from '@webdcc/protocol';
import { createSourceTestApp, revealSessionInfo, revealSubagents } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([{ agent: 'codex', width: 1440 }, { agent: 'codex', width: 390 }, { agent: 'claude-code', width: 1440 }, { agent: 'claude-code', width: 390 }])(
  '$agent opens the exact child from its parent, keeps reading and drafts, and restores the selected task at $width', async ({ agent, width }) => {
    const ctx = await createSourceTestApp(); let browser: Browser | undefined;
    const evidence = process.env['WDCC_SUBAGENT_READER_EVIDENCE_DIR'];
    try {
      const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
      ctx.store.updateSession(sessionId, { title: '子任务阅读与原始记录' });
      const nativeId = ctx.store.getSession(sessionId)!.nativeId!;
      const common = { sessionId, turnId: 'public-parent' };
      const text = '# 核查结果\n\n- **任务身份**已保留。\n- 主回复与子输出分别展示。\n\n' + '这是一段用于阅读的完整子任务结果，保留标题、列表和段落。\n\n'.repeat(32) + 'RESULT-END';
      ctx.store.appendEvent({ ...common, itemKey: 'input', kind: 'user.message', data: { text: '检查子任务结果，并保留这份草稿。' } });
      ctx.store.appendEvent({ ...common, itemKey: 'spawn', kind: 'tool.call', data: { name: 'Agent', status: 'completed', input: {} }, native: agent === 'codex'
        ? { method: 'item/completed', params: { threadId: nativeId, turnId: 'native-parent', item: { type: 'subAgentActivity', agentThreadId: 'child' } } }
        : { type: 'assistant', session_id: nativeId, parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'spawn-tool', name: 'Agent', input: {} }] } } });
      if (agent === 'codex') {
        for (const [id, status] of [['child', 'completed'], ['running', 'running'], ['failed', 'failed'], ['unknown', 'unknown']]) ctx.store.appendEvent({ sessionId, turnId: null, itemKey: id!, kind: 'tool.call',
          data: { name: 'subagent', status: status === 'failed' ? 'failed' : 'completed', input: { agent: 'codex', childId: id, parentThreadId: nativeId, nativeStatus: status, agentPath: `/root/${id === 'child' ? '核查附件预览' : id}` },
            output: id === 'child' ? { result: { itemId: 'answer', nativeTurnId: 'child-turn', nativePhase: 'final_answer', text }, command: { nativeTurnId: 'child-turn', itemId: 'command', native: { type: 'commandExecution', id: 'command', command: 'read-only inspection', cwd: '/tmp', commandActions: [], status: 'completed', aggregatedOutput: 'PROCESS-OUTPUT', exitCode: 0 } } } : undefined },
          native: id === 'child' ? { method: 'item/completed', params: { threadId: nativeId, turnId: 'native-parent', item: { type: 'subAgentActivity', agentThreadId: 'child' } } } : undefined });
      } else {
        const actor = { agent: 'claude-code' as const, nativeSessionId: nativeId, parentToolUseId: 'spawn-tool', taskId: 'child', runId: '001' };
        for (const [id, status] of [['child', 'completed'], ['running', 'running'], ['failed', 'failed'], ['unknown', 'unknown']]) ctx.store.appendEvent({ sessionId, turnId: null, itemKey: id!, kind: 'tool.call',
          data: { name: 'claude-task', status: status === 'failed' ? 'failed' : 'completed', input: {} }, native: { type: 'system', subtype: status === 'completed' || status === 'failed' ? 'task_notification' : 'task_updated',
            session_id: nativeId, task_id: id, run_id: '001', tool_use_id: id === 'child' ? 'spawn-tool' : `${id}-tool`, description: id === 'child' ? '核查附件预览' : id,
            ...(status === 'completed' || status === 'failed' ? { status, summary: id === 'child' ? '已完成核查。' : '任务失败', output_file: '/tmp/original-output' } : { patch: { description: id, status } }) } });
        ctx.store.appendEvent({ sessionId, turnId: null, itemKey: 'child-answer', kind: 'assistant.message', data: { text, claudeActor: actor } });
        ctx.store.appendEvent({ sessionId, turnId: null, itemKey: 'child-thinking', kind: 'reasoning', data: { text: 'PROCESS-OUTPUT', claudeActor: actor } });
      }
      ctx.store.appendEvent({ ...common, itemKey: 'parent-answer', kind: 'assistant.message', data: { text: '主任务的结果与子任务分别保留。' } });
      ctx.store.appendEvent({ ...common, itemKey: 'done', kind: 'turn.completed', data: { status: 'completed' } });
      const original = ctx.store.allEvents(sessionId);
      const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: 'dark' });
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
      await page.goto(`${base}/s/${sessionId}`);
      const side = page.getByTestId('subagent-dock'), draft = page.getByTestId('composer-input');
      if (width >= 1024) { await browserExpect(side).toBeVisible(); await browserExpect(side).toHaveAttribute('data-mode', 'info'); }
      else await browserExpect(side).toBeHidden();
      await draft.fill('保留这份未发送草稿。');
      const chip = page.getByTestId('subagent-activity').getByRole('button', { name: /核查附件预览/ });
      await browserExpect(chip).toBeVisible(); await chip.click();
      await browserExpect(side).toHaveAttribute('data-mode', 'tasks'); await browserExpect(side.getByRole('heading', { name: '核查结果', exact: true })).toBeVisible();
      const resultText = side.getByRole('tabpanel', { name: '结果', exact: true });
      await browserExpect(resultText.locator('strong').first()).toHaveText('任务身份');
      await resultText.getByText('RESULT-END', { exact: true }).scrollIntoViewIfNeeded();
      const area = side.locator('.agent-side-content:not([hidden])'); const resultScroll = await area.evaluate(el => el.scrollTop); expect(resultScroll).toBeGreaterThan(100);
      await side.getByRole('tab', { name: '过程', exact: true }).click(); await browserExpect(side.getByRole('tabpanel', { name: '过程', exact: true })).toContainText('PROCESS-OUTPUT');
      await side.getByRole('tab', { name: '原生记录', exact: true }).click(); await browserExpect(side.getByRole('tabpanel', { name: '原生记录', exact: true })).toContainText(agent === 'codex' ? 'child' : '001');
      await side.getByRole('tab', { name: '结果', exact: true }).click(); await expect.poll(() => area.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
      await side.getByRole('button', { name: '全部任务', exact: true }).click();
      if (evidence) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: join(evidence, `${agent}-${width}-overview.png`) }); }
      await browserExpect(side.getByRole('heading', { name: /已完成\s*1/, exact: true })).toBeVisible();
      await browserExpect(side.getByRole('heading', { name: /失败\s*1/, exact: true })).toBeVisible();
      await side.locator('summary').filter({ hasText: '核查附件预览' }).click();
      await expect.poll(() => area.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
      await area.evaluate(el => { el.scrollTop = 0; });
      await browserExpect(side.getByRole('heading', { name: '核查结果', exact: true })).toBeInViewport();
      if (evidence) await page.screenshot({ path: join(evidence, `${agent}-${width}-detail.png`) });
      await side.getByRole('button', { name: '收起子 Agent', exact: true }).click(); await browserExpect(draft).toHaveValue('保留这份未发送草稿。');
      await revealSessionInfo(page); await browserExpect(side).toHaveAttribute('data-mode', 'info');
      for (const group of ['inputs', 'outputs', 'memory', 'skills']) await browserExpect(page.getByTestId(`session-resources-${group}`)).toBeVisible();
      await revealSubagents(page); await browserExpect(side.getByRole('heading', { name: '核查结果', exact: true })).toBeVisible();
      await page.reload(); await browserExpect(side).toHaveAttribute('data-mode', 'tasks'); await browserExpect(side.getByRole('heading', { name: '核查结果', exact: true })).toBeVisible();
      const bounds = await side.boundingBox(); expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width); expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(900);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(ctx.store.allEvents(sessionId).map(event => event.data as EventData[typeof event.kind])).toEqual(original.map(event => event.data)); expect(errors).toEqual([]);
    } finally { await browser?.close(); await ctx.close(); }
  }, 40_000);
