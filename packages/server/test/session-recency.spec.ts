import { expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

it('persists explicit use independently from background event timestamps', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Recency', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const before = ctx.store.getSession(session.id)!;
    const url = `/api/sessions/${session.id}/use`;
    expect((await ctx.app.inject({ method: 'POST', url })).statusCode).toBe(401);
    const response = await ctx.app.inject({ method: 'POST', url, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    const at = response.json().lastUsedAt;
    expect(ctx.store.getSession(session.id)).toMatchObject({ lastUsedAt: at, updatedAt: before.updatedAt });
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'background', kind: 'assistant.message', data: { text: 'Background reply' } });
    expect(ctx.store.getSession(session.id)?.lastUsedAt).toBe(at);
    expect(ctx.store.listSessions()[0]?.lastUsedAt).toBe(at);
    expect(ctx.store.listSessionsByWorkspace(workspace.id)[0]?.lastUsedAt).toBe(at);
    expect(ctx.store.feedSince(0).at(-1)?.patch).toMatchObject({ lastUsedAt: at });
  } finally { await ctx.close(); }
});
