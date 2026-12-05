import { expect, it } from 'vitest';
import { createTestApp } from './helpers.js';
import type { SessionContextBudget } from '@webdcc/protocol';

it.each([true, false])('accepts versioned model metadata only when the native usable budget agrees (metadata first: %s)', async metadataFirst => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex', model: 'gpt-6.1-sol' });
    const budget: SessionContextBudget = { model: 'gpt-6.1-sol', nativeVersion: '0.172.0', modelWindowTokens: 500000,
      usableBudgetTokens: 475000, autoCompactTokens: 450000, autoCompactScope: 'total', catalogSource: 'bundled-native', windowConfigured: false, compactionConfigured: false };
    const observe = () => ctx.store.appendEvent({ sessionId: session.id, itemKey: 'budget', kind: 'internal', data: { nativeType: 'context/budget', contextBudget: budget } });
    const usage = (key: string, capacity = 475000) => ctx.store.appendEvent({ sessionId: session.id, itemKey: key, kind: 'usage', data: { inputTokens: 260000, outputTokens: 4568 },
      native: { tokenUsage: { last: { totalTokens: 264568 }, modelContextWindow: capacity } } });
    if (metadataFirst) observe();
    usage('usage');
    if (!metadataFirst) observe();
    const response = await ctx.app.inject({ method: 'GET', url: `/api/sessions/${session.id}/usage`, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json().context).toMatchObject({ usedTokens: 264568, capacityTokens: 475000, capacityKind: 'usable-budget', budget });
    usage('mismatched-budget', 200000);
    expect(ctx.store.sessionUsage(session.id).context?.budget).toBeUndefined();
    ctx.store.updateSessionAndFeed(session.id, { model: 'other-model' }, { model: 'other-model' });
    expect(ctx.store.sessionUsage(session.id).context?.budget).toBeUndefined();
  } finally { await ctx.close(); }
});

it('uses the latest Codex footprint, excludes child threads and clears it on compaction', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.updateSession(session.id, { nativeId: 'main-thread' });
    const append = (key: string, last: number, total: number, threadId = 'main-thread') => ctx.store.appendEvent({ sessionId: session.id,
      itemKey: key, kind: 'usage', data: { inputTokens: last - 20, outputTokens: 20 },
      native: { threadId, tokenUsage: { modelContextWindow: 200000, last: { inputTokens: last - 20, outputTokens: 20,
        cachedInputTokens: 1000, reasoningOutputTokens: 10, totalTokens: last }, total: { totalTokens: total } } } });
    append('first', 2000, 2000); append('latest', 5000, 7000); append('child', 190000, 190000, 'child-thread');
    append('delayed', 2000, 2000);
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ usedTokens: 5000, capacityTokens: 200000, observedSeq: 2, state: 'sampled' });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'compact', kind: 'notice',
      data: { text: 'Compacted', level: 'info', nativeType: 'thread/compacted' }, native: { threadId: 'main-thread' } });
    expect(ctx.store.sessionUsage(session.id).context).toEqual({ model: undefined, capacityKind: 'usable-budget', capacityTokens: 200000, observedSeq: 5, state: 'awaiting-usage' });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'zero', kind: 'internal', data: { nativeType: 'thread/tokenUsage/updated' },
      native: { threadId: 'main-thread', tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } } });
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ usedTokens: 0, capacityTokens: 200000, state: 'sampled' });
  } finally { await ctx.close(); }
});

it('uses Claude main-assistant request cache buckets and only its matching model capacity', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'claude-code' });
    const assistant = (key: string, model: string, parent: string | null = null) => ctx.store.appendEvent({ sessionId: session.id,
      itemKey: key, kind: 'assistant.message', data: { text: 'A request' }, native: { type: 'assistant', parent_tool_use_id: parent,
        message: { model, usage: { input_tokens: 10, output_tokens: 30, cache_read_input_tokens: 8000, cache_creation_input_tokens: 1000 } } } });
    assistant('first', 'main-model'); assistant('second-block', 'main-model'); assistant('child', 'child-model', 'tool-agent');
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'result', kind: 'turn.completed', data: { status: 'completed' },
      native: { type: 'result', usage: { input_tokens: 1000000, output_tokens: 90000 }, modelUsage: {
        'main-model': { contextWindow: 200000, inputTokens: 1000000 }, 'child-model': { contextWindow: 1000000 } } } });
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ model: 'main-model', usedTokens: 9040, capacityTokens: 200000, observedSeq: 2 });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'compact', kind: 'notice', data: { text: 'Compacted', level: 'info' },
      native: { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 9000 } } });
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ capacityTokens: 200000, state: 'awaiting-usage' });
    expect(ctx.store.sessionUsage(session.id).context?.usedTokens).toBeUndefined();
    assistant('new-model', 'new-model');
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ model: 'new-model', usedTokens: 9040 });
    expect(ctx.store.sessionUsage(session.id).context?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});

it('does not infer a Claude footprint or main model from aggregate results', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'claude-code' });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'result', kind: 'turn.completed', data: { status: 'completed' },
      native: { type: 'result', usage: { input_tokens: 120000, output_tokens: 10000 }, modelUsage: { sole: { contextWindow: 200000 } } } });
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ state: 'awaiting-usage', capacityStatus: 'model-unmatched' });
    expect(ctx.store.sessionUsage(session.id).context?.usedTokens).toBeUndefined();
    expect(ctx.store.sessionUsage(session.id).context?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});

it('reads DSH native request capacity and cache-inclusive usage across compaction and model changes', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'dsh' });
    const request = (key: string, model: string, contextWindow?: number) => ctx.store.appendEvent({ sessionId: session.id,
      itemKey: key, kind: 'internal', data: { nativeType: 'request/context' }, native: { type: 'request/context', data: { model, contextWindow } } });
    const usage = (key: string, total = false) => ctx.store.appendEvent({ sessionId: session.id, itemKey: key, kind: 'usage',
      data: { inputTokens: 697, outputTokens: 20, scope: 'attempt' },
      native: { type: 'usage', usage: { inputTokens: 697, outputTokens: 20, cacheReadTokens: 8192, ...(total ? { totalTokens: 8909 } : {}) } } });
    request('request', 'dsh-main', 1048576); usage('first', true); usage('second');
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ model: 'dsh-main', usedTokens: 8909, capacityTokens: 1048576, observedSeq: 3 });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'compact', kind: 'internal', data: { nativeType: 'compaction/summary' },
      native: { type: 'compaction/summary', data: { summary: 'summary' } } });
    expect(ctx.store.sessionUsage(session.id).context?.usedTokens).toBeUndefined();
    request('switch', 'dsh-other', 200000);
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ model: 'dsh-other', capacityTokens: 200000, state: 'awaiting-usage' });
    usage('after-switch');
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ usedTokens: 8909, capacityTokens: 200000 });
    request('unknown-capacity', 'unknown');
    expect(ctx.store.sessionUsage(session.id).context?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});

it('invalidates previous route samples at the exact durable boundary even within one millisecond', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const sample = (key: string) => ctx.store.appendEvent({ sessionId: session.id, itemKey: key, kind: 'usage',
      data: { inputTokens: 100, outputTokens: 10 },
      native: { tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 100, outputTokens: 10 } } } });
    const first = sample('before');
    ctx.store.updateSessionAndFeed(session.id, { model: 'new-model' }, { model: 'new-model' });
    expect(ctx.store.sessionUsage(session.id).context).toBeUndefined();
    const second = sample('after');
    ctx.store.db.prepare('UPDATE events SET at = ? WHERE session_id = ? AND seq = ?').run(first.at, session.id, second.seq);
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ usedTokens: 110, capacityTokens: 200000 });
  } finally { await ctx.close(); }
});

it('rejects malformed native counts and never invents a capacity from the selected model', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Context', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex', model: 'gpt-5.4' });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'malformed', kind: 'usage', data: {},
      native: { tokenUsage: { modelContextWindow: -1, last: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 10 } } } });
    expect(ctx.store.sessionUsage(session.id).context).toMatchObject({ state: 'awaiting-usage' });
    expect(ctx.store.sessionUsage(session.id).context?.usedTokens).toBeUndefined();
    expect(ctx.store.sessionUsage(session.id).context?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});
