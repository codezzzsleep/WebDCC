import { expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

it('derives use from saved user messages and ignores old navigation writes', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Recency', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    ctx.store.appendFeed(session.id, { created: true, agent: 'codex', workspaceId: workspace.id });
    const at = '2026-01-01T10:00:00.000Z';
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'newer-input', kind: 'user.message', at, data: { text: 'Actual input' } });
    // Recency follows the persisted timestamp, even when a late receipt has a
    // larger sequence number.
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'late-input', kind: 'user.message', at: '2025-12-31T23:00:00.000Z', data: { text: 'Late input' } });
    const url = `/api/sessions/${session.id}/use`;
    expect((await ctx.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    const response = await ctx.app.inject({ method: 'POST', url, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ lastUsedAt: at });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'background', kind: 'assistant.message', data: { text: 'Background reply' } });
    expect(ctx.store.getSession(session.id)?.lastUsedAt).toBe(at);
    expect(ctx.store.listSessions()[0]?.lastUsedAt).toBe(at);
    expect(ctx.store.listSessionsByWorkspace(workspace.id)[0]?.lastUsedAt).toBe(at);
    const feed = ctx.store.feedSince(0);
    expect(feed).toHaveLength(1);
    expect(feed[0]?.patch.lastInputAt).toBe(at);
  } finally { await ctx.close(); }
});
