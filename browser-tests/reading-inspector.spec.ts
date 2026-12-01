import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createSourceTestApp } from './helpers.js';

it.each([{ width: 1920, theme: 'dark' as const }, { width: 1365, theme: 'dark' as const }, { width: 390, theme: 'dark' as const }, { width: 1920, theme: 'light' as const }])('keeps a readable centred conversation and opens child details only on request at $width / $theme', async ({ width, theme }) => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('项目工作区', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.updateSession(session.id, { title: '项目维护与检查' });
    const common = { sessionId: session.id, turnId: 'original-parent-turn' };
    ctx.store.appendEvent({ ...common, itemKey: 'original-user', kind: 'user.message', data: { text: '检查项目文档和界面布局，保留完整结果。', clientCommandId: 'original-input' } });
    ctx.store.appendEvent({ ...common, itemKey: 'original-answer', kind: 'assistant.message', data: { text: '## 检查结果\n\n项目文档和界面已检查。正文应保持适合阅读的行长，输入区与正文对齐。\n\n' + '这里保留原始任务的完整回答，便于核对结果和继续工作。'.repeat(9) + '\n\n| 检查内容 | 状态 |\n|---|---|\n| 文档 | 已完成 |\n| 界面 | 已完成 |' } });
    ctx.store.appendEvent({ ...common, itemKey: 'original-end', kind: 'turn.completed', data: { status: 'completed' } });
    for (let i = 0; i < 3; i++) ctx.store.appendEvent({ sessionId: session.id, turnId: null, itemKey: `child-${i}`, kind: 'tool.call', data: {
      name: 'subagent', status: 'completed', input: { agent: 'codex', childId: `original-child-${i}`, parentThreadId: 'original-parent-native', nativeStatus: i === 0 ? 'running' : 'completed', agentPath: `/root/${['文档检查','界面复核','回归验证'][i]}` },
      output: { result: { nativeTurnId: `child-turn-${i}`, itemId: `original-result-${i}`, text: `### ${['文档检查','界面复核','回归验证'][i]}\n\n保留这项子任务的结果。\n\n` + '完整子任务结果和原始证据。\n\n'.repeat(15) } },
    } });
    const saved = ctx.store.allEvents(session.id);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme: theme });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`); await browserExpect(page.getByTestId('assistant-message')).toBeVisible();
    await page.locator('textarea').fill('继续检查这份结果，保留当前草稿。');
    const evidence = process.env['WDCC_READING_INSPECTOR_EVIDENCE_DIR'];
    if (evidence) await page.screenshot({ path: join(evidence, `reading-${width}-${theme}-initial.png`) });
    const initiallyOpen = await page.getByTestId('subagent-dock').isVisible();
    if (initiallyOpen) await page.getByRole('button', { name: '收起会话信息', exact: true }).click();
    if (evidence) await page.screenshot({ path: join(evidence, `reading-${width}-${theme}-closed.png`) });
    const boxes = await page.evaluate(() => {
      const rect = (selector: string) => { const b = document.querySelector(selector)!.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; };
      return { main: rect('[data-testid="main-column"]'), content: rect('[data-testid="timeline"] > .timeline-inner:last-child'), input: rect('[data-testid="main-column"] .composer-wrap:has(textarea)'), panel: rect('[data-testid="subagent-dock"]') };
    });
    if (evidence) await writeFile(join(evidence, `reading-${width}-${theme}-closed.json`), JSON.stringify({ initiallyOpen, ...boxes }, null, 2));
    expect(initiallyOpen).toBe(width >= 1024);
    await browserExpect(page.getByTestId('subagent-dock')).toBeHidden(); expect(boxes.panel.width).toBe(0);
    expect(boxes.content.width).toBeLessThanOrEqual(980); expect(boxes.input.width).toBeLessThanOrEqual(980);
    expect(Math.abs(boxes.content.x + boxes.content.width / 2 - boxes.main.x - boxes.main.width / 2)).toBeLessThan(2);
    expect(Math.abs(boxes.input.x + boxes.input.width / 2 - boxes.main.x - boxes.main.width / 2)).toBeLessThan(2);
    if (width >= 768) expect(Math.abs(boxes.input.width - boxes.content.width)).toBeLessThan(2);
    else {
      // The approved mobile composer has wider touch targets than the text column.
      expect(boxes.content.width).toBeGreaterThanOrEqual(boxes.main.width - 48);
      expect(boxes.input.width).toBeGreaterThanOrEqual(boxes.content.width);
      expect(boxes.input.width).toBeLessThanOrEqual(boxes.main.width - 16);
    }
    const entryBefore = await page.getByTestId('subagents-toggle').boundingBox();
    await page.getByTestId('subagents-toggle').click(); await browserExpect(page.getByTestId('subagent-dock')).toBeVisible();
    const entryAfter = await page.getByTestId('subagents-toggle').boundingBox();
    expect(entryAfter!.x).toBe(entryBefore!.x);
    expect(entryAfter!.x + entryAfter!.width).toBeGreaterThan(width - 40);
    const entryIcon = await page.getByTestId('subagents-toggle').locator('svg path').getAttribute('d');
    expect(entryIcon).not.toBe(await page.getByTestId('dock-toggle').locator('svg path').getAttribute('d'));
    for (const group of ['inputs', 'outputs', 'memory', 'skills']) await browserExpect(page.getByTestId(`session-resources-${group}`)).toBeVisible();
    await page.getByTestId('tasks-toggle').click(); await browserExpect(page.getByTestId('codex-child')).toHaveCount(3);
    if (evidence) await page.screenshot({ path: join(evidence, `reading-${width}-${theme}-overview.png`) });
    const card = await page.getByTestId('subagent-dock').evaluate(element => {
      const box = element.getBoundingClientRect(); const style = getComputedStyle(element);
      return { x: box.x, y: box.y, right: box.right, height: box.height, radius: parseFloat(style.borderRadius) };
    });
    expect(card.y).toBeGreaterThan(0); expect(card.right).toBeLessThan(width);
    // The information card now includes four file/Memory/Skills sections
    // alongside children. Its content still stays inside the viewport.
    expect(card.y + card.height).toBeLessThan(1000); expect(card.radius).toBeGreaterThan(0);
    expect(await page.getByTestId('codex-subagents-panel').locator(':scope > details').count()).toBe(0);
    if (width >= 1024) {
      await page.getByTestId('dock-toggle').click();
      await browserExpect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
    }
    await page.getByTestId('codex-child').first().locator(':scope > summary').click();
    await browserExpect(page.getByTestId('codex-child-result').first()).toBeVisible();
    if (evidence) await page.screenshot({ path: join(evidence, `reading-${width}-${theme}-open.png`) });
    const side = await page.getByTestId('subagent-dock').boundingBox();
    if (width >= 1024) expect(side!.width).toBeLessThanOrEqual(width * 0.35); else { expect(side!.width).toBeLessThan(width); expect(side!.x).toBeGreaterThan(0); }
    await page.getByTestId('codex-child-result').first().locator('.markdown p').last().scrollIntoViewIfNeeded();
    await browserExpect(page.getByRole('button', { name: '全部任务', exact: true })).toBeInViewport();
    await page.getByRole('button', { name: '全部任务', exact: true }).click();
    await browserExpect(page.getByTestId('codex-child').first().locator(':scope > summary')).toBeFocused();
    await browserExpect(page.getByTestId('codex-child').nth(1)).toBeVisible();
    await page.getByTestId('codex-child').nth(1).locator(':scope > summary').click();
    await browserExpect(page.getByTestId('codex-child-result')).toHaveAttribute('data-child-id', 'original-child-1');
    await page.getByRole('button', { name: '收起子 Agent', exact: true }).click();
    await browserExpect(page.getByTestId('subagent-dock')).toBeHidden(); await browserExpect(page.locator('textarea')).toHaveValue('继续检查这份结果，保留当前草稿。');
    await page.reload(); await browserExpect(page.getByTestId('subagent-dock')).toBeHidden();
    await page.evaluate(id => sessionStorage.setItem(`wdcc:agent-panel:${id}`, 'open'), session.id);
    await page.reload(); await browserExpect(page.getByTestId('subagent-dock')).toBeHidden();
    expect(ctx.store.allEvents(session.id)).toEqual(saved); expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
