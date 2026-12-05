import { expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

async function fixture() {
  const ctx = await createTestApp();
  const workspace = ctx.store.createWorkspace('Claude capacity', ctx.dataDir);
  const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'claude-code' });
  let key = 0;
  const assistant = (model = 'claude-sonnet-5', parent: string | null = null) => ctx.store.appendEvent({ sessionId: session.id, itemKey: `assistant-${key++}`,
    kind: 'assistant.message', data: { text: 'A' }, native: { type: 'assistant', parent_tool_use_id: parent, message: { model, usage: { input_tokens: 100, output_tokens: 20 } } } });
  const result = (modelUsage?: unknown) => ctx.store.appendEvent({ sessionId: session.id, itemKey: `result-${key++}`, kind: 'turn.completed',
    data: { status: 'completed' }, native: { type: 'result', ...(modelUsage === undefined ? {} : { modelUsage }) } });
  return { ...ctx, session, assistant, result, reading: () => ctx.store.sessionUsage(session.id).context };
}

it('resolves a unique explicit native canonicalModel alias through the usage API', async () => {
  const ctx = await fixture();
  try {
    ctx.assistant();
    expect(ctx.reading()).toMatchObject({ usedTokens: 120, capacityStatus: 'awaiting-result' });
    ctx.result({ 'provider/sonnet': { canonicalModel: 'claude-sonnet-5', contextWindow: 1000000 } });
    const response = await ctx.app.inject({ method: 'GET', url: `/api/sessions/${ctx.session.id}/usage`, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json().context).toMatchObject({ usedTokens: 120, capacityTokens: 1000000, capacityStatus: 'reported' });
  } finally { await ctx.close(); }
});

it('prefers the exact native model entry and never borrows a child model window', async () => {
  const ctx = await fixture();
  try {
    ctx.assistant(); ctx.assistant('claude-opus-5', 'child-tool');
    ctx.result({ 'claude-sonnet-5': { contextWindow: 200000 }, alias: { canonicalModel: 'claude-sonnet-5', contextWindow: 1000000 }, 'claude-opus-5': { contextWindow: 1000000 } });
    expect(ctx.reading()).toMatchObject({ model: 'claude-sonnet-5', capacityTokens: 200000, usedTokens: 120 });
    ctx.assistant('claude-opus-5');
    expect(ctx.reading()).toMatchObject({ model: 'claude-opus-5', capacityStatus: 'awaiting-result' });
    expect(ctx.reading()?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});

it.each([
  { values: undefined, status: 'not-reported' },
  { values: { 'claude-sonnet-5': { contextWindow: 0 } }, status: 'not-reported' },
  { values: { 'child-model': { contextWindow: 1000000 } }, status: 'model-unmatched' },
  { values: { a: { canonicalModel: 'claude-sonnet-5', contextWindow: 200000 }, b: { canonicalModel: 'claude-sonnet-5', contextWindow: 1000000 } }, status: 'ambiguous-model' },
])('explains $status without inventing a window', async ({ values, status }) => {
  const ctx = await fixture();
  try {
    ctx.assistant(); ctx.result(values);
    expect(ctx.reading()).toMatchObject({ usedTokens: 120, capacityStatus: status });
    expect(ctx.reading()?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});

it('keeps confirmed capacity for the same model while awaiting its next result and clears it on route reset', async () => {
  const ctx = await fixture();
  try {
    ctx.assistant(); ctx.result({ 'claude-sonnet-5': { contextWindow: 1000000 } }); ctx.assistant();
    expect(ctx.reading()).toMatchObject({ capacityTokens: 1000000, capacityStatus: 'reported' });
    ctx.store.appendEvent({ sessionId: ctx.session.id, itemKey: 'switch', kind: 'internal', data: { nativeType: 'provider-switch' } });
    expect(ctx.reading()).toMatchObject({ capacityStatus: 'awaiting-result', state: 'awaiting-usage' });
    expect(ctx.reading()?.usedTokens).toBeUndefined();
    expect(ctx.reading()?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});

it('distinguishes a new session from an aggregate result with no confirmed main model', async () => {
  const ctx = await fixture();
  try {
    expect(ctx.reading()).toMatchObject({ capacityStatus: 'awaiting-result', state: 'awaiting-usage' });
    ctx.result({ child: { contextWindow: 1000000 } });
    expect(ctx.reading()).toMatchObject({ capacityStatus: 'model-unmatched', state: 'awaiting-usage' });
    expect(ctx.reading()?.usedTokens).toBeUndefined(); expect(ctx.reading()?.capacityTokens).toBeUndefined();
  } finally { await ctx.close(); }
});
