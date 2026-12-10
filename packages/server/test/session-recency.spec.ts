import { expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

it('derives use from saved user messages and ignores old navigation writes', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Recency', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const at = '2026-01-01T10:00:00.000Z';
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'input', kind: 'user.message', at, data: { text: 'Actual input' } });
    const url = `/api/sessions/${session.id}/use`;
    expect((await ctx.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    const response = await ctx.app.inject({ method: 'POST', url, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ lastUsedAt: at });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'background', kind: 'assistant.message', data: { text: 'Background reply' } });
    expect(ctx.store.getSession(session.id)?.lastUsedAt).toBe(at);
    expect(ctx.store.listSessions()[0]?.lastUsedAt).toBe(at);
    expect(ctx.store.listSessionsByWorkspace(workspace.id)[0]?.lastUsedAt).toBe(at);
    expect(ctx.store.feedSince(0)).toEqual([]);
  } finally { await ctx.close(); }
});
