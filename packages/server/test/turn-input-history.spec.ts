import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

it('returns bounded original input identities across long process gaps without mixing another turn or session', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex'); const other = await seedWorkspaceAndSession(ctx, 'codex');
    const original = ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'original-input', kind: 'user.message', data: { text: 'Original task', clientCommandId: 'original' }, native: { id: 'original-native-input' } });
    for (let i = 0; i < 30; i++) {
      ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: `input-${i}`, kind: 'user.message', data: { text: `Exact steer ${i}`, intent: 'steer', clientCommandId: `steer-${i}` }, native: { id: `original-native-${i}` } });
      for (let step = 0; step < 20; step++) ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: `command-${i}-${step}`, kind: 'command', data: { command: 'original command', status: 'completed' } });
    }
    ctx.store.appendEvent({ sessionId, turnId: 'other-turn', itemKey: 'other-input', kind: 'user.message', data: { text: 'Other turn', clientCommandId: 'other-turn' } });
    ctx.store.appendEvent({ sessionId: other.sessionId, turnId: 'turn', itemKey: 'foreign-input', kind: 'user.message', data: { text: 'Foreign input', clientCommandId: 'foreign' } });
    const saved = ctx.store.allEvents(sessionId); const url = `/api/sessions/${sessionId}/turn-inputs?turnId=turn`;
    expect((await ctx.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const response = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ turnId: 'turn', throughSeq: saved.at(-1)!.seq,
      events: [original, ...saved.filter(event => event.turnId === 'turn' && event.kind === 'user.message').slice(-20)] });
    expect(ctx.store.allEvents(sessionId)).toEqual(saved);
    expect((await ctx.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/turn-inputs`, headers: { cookie: ctx.cookie } })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/sessions/absent/turn-inputs?turnId=turn', headers: { cookie: ctx.cookie } })).statusCode).toBe(404);
  } finally { await ctx.close(); }
});
