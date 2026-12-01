import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { MessagePins } from '@webdcc/protocol';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('pins saved %s messages by identity without changing history or sending native input', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const other = await seedWorkspaceAndSession(ctx, agent);
    const source = { sessionId, turnId: 'first', itemKey: 'reused', kind: 'assistant.message' as const };
    const user = ctx.store.appendEvent({ sessionId, turnId: 'first', itemKey: 'input', kind: 'user.message', data: { text: '原始用户输入' } });
    const original = ctx.store.appendEvent({ ...source, data: { text: '初始回答' } });
    ctx.store.appendEvent({ sessionId: other.sessionId, turnId: 'first', itemKey: 'input', kind: 'user.message', data: { text: 'OTHER_SESSION' } });
    const send = vi.spyOn(ctx.manager, 'send');
    const request = (method: 'GET' | 'PUT' | 'DELETE', seq?: number, authenticated = true) => ctx.app.inject({ method,
      url: `/api/sessions/${sessionId}/pins${seq === undefined ? '' : `/${seq}`}`, ...(authenticated ? { headers: { cookie: ctx.cookie } } : {}) });
    for (const method of ['GET', 'PUT', 'DELETE'] as const) expect((await request(method, method === 'GET' ? undefined : user.seq, false)).statusCode).toBe(401);
    expect((await request('GET')).json<MessagePins>().entries).toEqual([]);
    const pinned = await request('PUT', original.seq);
    expect(pinned.statusCode).toBe(200); expect(pinned.headers['cache-control']).toBe('no-store');
    const first = pinned.json<MessagePins>().entries[0]!;
    expect(first).toMatchObject({ seq: original.seq, text: '初始回答', turnId: 'first', itemKey: 'reused', kind: 'assistant.message', truncated: false });
    expect((await request('PUT', original.seq)).json<MessagePins>().entries).toEqual([first]);
    const updated = ctx.store.appendEvent({ ...source, data: { text: '完整回答'.repeat(100) } });
    ctx.store.appendEvent({ ...source, turnId: 'second', data: { text: 'REUSED_KEY_OTHER_TURN' } });
    const before = ctx.store.allEvents(sessionId);
    const allEvents = vi.spyOn(ctx.store, 'allEvents').mockImplementation(() => { throw new Error('Pin reads must not load full history'); });
    const result = await request('GET');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json<MessagePins>().entries).toEqual([expect.objectContaining({ key: first.key, seq: updated.seq, text: '完整回答'.repeat(60), truncated: true, pinnedAt: first.pinnedAt })]);
    expect((await request('PUT', updated.seq)).json<MessagePins>().entries).toHaveLength(1);
    expect((await request('PUT', user.seq)).json<MessagePins>().entries).toHaveLength(2);
    expect((await request('DELETE', original.seq)).json<MessagePins>().entries).toEqual([expect.objectContaining({ seq: user.seq, text: '原始用户输入' })]);
    expect((await request('DELETE', updated.seq)).json<MessagePins>().entries).toHaveLength(1);
    expect(result.body).not.toContain('OTHER_SESSION'); expect(result.body).not.toContain('REUSED_KEY_OTHER_TURN');
    expect(ctx.store.messagePins(other.sessionId).entries).toEqual([]);
    allEvents.mockRestore(); expect(ctx.store.allEvents(sessionId)).toEqual(before); expect(send).not.toHaveBeenCalled();
  } finally { await ctx.close(); }
});

it('rejects invalid sources, caps pins and permits removing a pin at the cap', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const request = (id: string, seq: string) => ctx.app.inject({ method: 'PUT', url: `/api/sessions/${id}/pins/${seq}`, headers: { cookie: ctx.cookie } });
    expect((await request('missing', '1')).statusCode).toBe(404);
    expect((await request(sessionId, '999')).statusCode).toBe(404);
    for (const seq of ['0', '-1', '1.5', 'NaN', '9007199254740992']) expect((await request(sessionId, seq)).statusCode).toBe(400);
    const command = ctx.store.appendEvent({ sessionId, itemKey: 'tool', kind: 'command', data: { command: 'private command', status: 'completed' } });
    expect((await request(sessionId, String(command.seq))).statusCode).toBe(400);
    const messages = Array.from({ length: 101 }, (_, index) => ctx.store.appendEvent({ sessionId, itemKey: `input-${index}`, kind: 'user.message', data: { text: `message ${index}` } }));
    for (const message of messages.slice(0, 100)) ctx.store.setMessagePin(sessionId, message.seq, true);
    expect((await request(sessionId, String(messages[100]!.seq))).statusCode).toBe(409);
    expect((await request(sessionId, String(messages[0]!.seq))).statusCode).toBe(200);
    ctx.store.setMessagePin(sessionId, messages[0]!.seq, false);
    expect((await request(sessionId, String(messages[100]!.seq))).statusCode).toBe(200);
    expect(ctx.store.messagePins(sessionId).entries).toHaveLength(100);
  } finally { await ctx.close(); }
});

it('retains source pins across database reopen and context reset, and cleans them up on session deletion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wdcc-message-pins-'));
  const file = join(dir, 'state.db'); let db = openDb(file);
  try {
    let store = new Store(db);
    const workspace = store.createWorkspace('pins', dir), session = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const source = store.appendEvent({ sessionId: session.id, itemKey: 'old-input', kind: 'user.message', data: { text: '上下文重置前的原消息' } });
    const pinned = store.setMessagePin(session.id, source.seq, true);
    store.saveConversation(session.id, { id: 'new', uuid: 'new', resetSeq: source.seq + 1 });
    db.close(); db = openDb(file); store = new Store(db);
    expect(store.messagePins(session.id)).toEqual(pinned);
    store.deleteSession(session.id);
    expect(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`message-pins:${session.id}`)).toBeUndefined();
    expect(() => store.messagePins(session.id)).toThrow('会话不存在');
  } finally { if (db.open) db.close(); await rm(dir, { recursive: true, force: true }); }
});
