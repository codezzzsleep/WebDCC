import { expect, it, vi } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('reads one complete %s prompt without tool/native data or other-session text', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent), other = await seedWorkspaceAndSession(ctx, agent);
    const text = '原始 prompt\r\n' + '很长的输入'.repeat(1000) + '\nORIGINAL-END';
    const source = ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'input', kind: 'user.message', data: { text }, native: { private: 'NATIVE_NOT_INCLUDED' } });
    const command = ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'tool', kind: 'command', data: { command: 'PRIVATE_TOOL_BODY', status: 'completed' } });
    ctx.store.appendEvent({ sessionId: other.sessionId, itemKey: 'input', kind: 'user.message', data: { text: 'OTHER_PRIVATE_TEXT' } });
    const before = ctx.store.allEvents(sessionId), all = vi.spyOn(ctx.store, 'allEvents').mockImplementation(() => { throw Error('Do not load all history'); });
    const url = `/api/sessions/${sessionId}/inputs/${source.seq}`;
    expect((await ctx.app.inject(url)).statusCode).toBe(401);
    const result = await ctx.app.inject({ url, headers: { cookie: ctx.cookie } });
    expect(result.statusCode).toBe(200); expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json()).toEqual({ sessionId, seq: source.seq, text }); expect(result.body).not.toMatch(/PRIVATE_TOOL|NATIVE_NOT|OTHER_PRIVATE/);
    for (const seq of [0, -1, 1.5, 'NaN']) expect((await ctx.app.inject({ url: `/api/sessions/${sessionId}/inputs/${seq}`, headers: { cookie: ctx.cookie } })).statusCode).toBe(400);
    for (const endpoint of [`/api/sessions/missing/inputs/${source.seq}`, `/api/sessions/${sessionId}/inputs/${command.seq}`, `/api/sessions/${other.sessionId}/inputs/${command.seq}`]) expect((await ctx.app.inject({ url: endpoint, headers: { cookie: ctx.cookie } })).statusCode).toBe(404);
    all.mockRestore(); expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await ctx.close(); }
});
