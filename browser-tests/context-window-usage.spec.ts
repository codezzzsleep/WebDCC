import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { EventData, EventKind } from '@webdcc/protocol';
import { createSourceTestApp } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'].flatMap(agent => [1280, 390].map(width => ({ agent, width }))))('shows current $agent context separately from cumulative tokens at $width', async ({ agent, width }) => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Context window', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent, model: 'main-model' });
    const append = (itemKey: string, kind: 'usage' | 'internal' | 'assistant.message' | 'turn.completed', data: EventData[EventKind], native: unknown) =>
      ctx.store.appendEvent({ sessionId: session.id, turnId: 'one', itemKey, kind, data, native });
    if (agent === 'codex') {
      append('usage', 'usage', { inputTokens: 48000, outputTokens: 2000 },
        { tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 48000, outputTokens: 2000, cachedInputTokens: 45000, totalTokens: 50000 }, total: { totalTokens: 900000 } } });
    } else if (agent === 'claude-code') {
      append('answer', 'assistant.message', { text: 'Context sample' }, { type: 'assistant', message: { model: 'main-model',
        usage: { input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 46000, cache_creation_input_tokens: 1000 } } });
      append('result', 'turn.completed', { status: 'completed', usage: { inputTokens: 800000, outputTokens: 100000 } },
        { type: 'result', modelUsage: { 'main-model': { contextWindow: 200000, inputTokens: 800000, outputTokens: 100000 } } });
    } else {
      append('request', 'internal', { nativeType: 'request/context' }, { type: 'request/context', data: { model: 'main-model', contextWindow: 200000 } });
      append('usage', 'usage', { inputTokens: 1000, outputTokens: 2000, cacheReadInputTokens: 46000, cacheCreationInputTokens: 1000 },
        { type: 'usage', usage: { inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 46000, cacheWriteTokens: 1000 } });
    }
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: address }]);
    await page.goto(`${address}/s/${session.id}`);
    const context = page.getByTestId('session-context-usage');
    const prefix = agent === 'codex' ? '可用上下文' : '上下文';
    const meterName = agent === 'codex' ? '原生上下文预算使用率' : '上下文窗口使用率';
    await browserExpect(context).toHaveText(`${prefix} 50,000 / 200,000 tok · 25%`);
    await browserExpect(page.getByRole('progressbar', { name: meterName })).toHaveAttribute('value', '25');
    await page.reload();
    await browserExpect(context).toHaveText(`${prefix} 50,000 / 200,000 tok · 25%`);
    if (agent === 'codex') {
      ctx.store.appendEvent({ sessionId: session.id, itemKey: 'budget', kind: 'internal', data: { nativeType: 'context/budget', contextBudget: {
        model: 'main-model', nativeVersion: '0.172.0', modelWindowTokens: 250000, usableBudgetTokens: 200000,
        autoCompactTokens: 225000, autoCompactScope: 'total', catalogSource: 'configured-catalog', windowConfigured: true, compactionConfigured: false,
      } } });
      await page.reload();
      await browserExpect(context).toHaveText('上下文 50,000 / 250,000 tok · 20%');
      await browserExpect(page.getByRole('progressbar', { name: '上下文窗口使用率' })).toHaveAttribute('value', '20');
      const details = page.getByTestId('session-context-details');
      await details.locator('summary').click();
      await browserExpect(details).toContainText('模型总窗口：250,000 tok');
      await browserExpect(details).toContainText('原生可用预算：200,000 tok');
      await browserExpect(details).toContainText('自动压缩阈值：225,000 tok');
      expect(await details.locator('[role="note"]').evaluate(el => { const b = el.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth; })).toBe(true);
      await details.locator('summary').click();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const native = agent === 'codex' ? { threadId: session.nativeId } : agent === 'claude-code'
      ? { type: 'system', subtype: 'compact_boundary' } : { type: 'compaction/summary', data: {} };
    ctx.store.appendEvent({ sessionId: session.id, turnId: 'one', itemKey: 'compact', kind: 'internal',
      data: { nativeType: agent === 'codex' ? 'thread/compacted' : 'compaction/summary' }, native });
    await page.reload();
    await browserExpect(context).toContainText(`等待原生统计 / ${agent === 'codex' ? '250,000' : '200,000'} tok`);
    await browserExpect(page.getByRole('progressbar')).toHaveCount(0);
    ctx.store.updateSessionAndFeed(session.id, { model: 'different-model' }, { model: 'different-model' });
    await page.reload();
    await browserExpect(context).toHaveText(agent === 'claude-code' ? '上下文 等待原生统计 · 等待回合统计' : '上下文 用量未知 · 容量未知');
  } finally { await browser?.close(); await ctx.close(); }
});
