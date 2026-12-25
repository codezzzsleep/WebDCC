import { expect, it } from 'vitest';
import type { ConversationInput, SessionArtifact, SessionBrowserPage, SessionDto } from '@webdcc/protocol';
import { openDb } from '../src/db.js';
import { conversationInputs } from '../src/session-browser.js';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

it('preserves sparse input ordinals, literal totals and empty pages after deduplication within the saved snapshot', () => {
  const db = openDb(':memory:');
  const session: SessionDto = { id: 's', workspaceId: 'w', agent: 'codex', status: 'idle', pinned: false, archived: false,
    lastSeq: 7, createdAt: 'now', updatedAt: 'now', conversation: { id: 'new', uuid: 'new', resetSeq: 1 } };
  try {
    db.exec(`INSERT INTO workspaces(id,name,path,created_at) VALUES ('w','test','workspace','now');
      INSERT INTO sessions(id,workspace_id,agent,last_seq,created_at,updated_at) VALUES ('s','w','codex',7,'now','now')`);
    const add = db.prepare("INSERT INTO events(session_id,seq,turn_id,item_key,kind,data,at) VALUES ('s',?,?,'input','user.message',?,'now')");
    const q = 'A%_中';
    add.run(1, 'reset', JSON.stringify({ text: q }));
    add.run(2, 'edited', JSON.stringify({ text: q }));
    add.run(3, 'edited', JSON.stringify({ text: 'changed' }));
    add.run(4, 'one', JSON.stringify({ text: 'a%_中', intent: 'steer', images: ['x'] }));
    add.run(5, 'other', JSON.stringify({ text: 'aXX中' }));
    add.run(6, 'two', JSON.stringify({ text: q + 'x'.repeat(2000), contentParts: { parts: [{ type: 'file' }, { type: 'image' }] } }));
    add.run(7, 'three', JSON.stringify({ text: q }));
    const first = conversationInputs(db, session, { q, limit: '1' });
    expect(first.total).toBe(3);
    expect(first.entries).toEqual([{ seq: 4, ordinal: 2, at: 'now', intent: 'steer', text: 'a%_中', truncated: false, attachments: 1 }]);
    add.run(8, 'two', JSON.stringify({ text: 'replacement' }));
    db.exec('UPDATE sessions SET last_seq=8');
    session.lastSeq = 8;
    const next = conversationInputs(db, session, { q, cursor: first.next, limit: '2' });
    expect(next).toMatchObject({ throughSeq: 7, total: 3, entries: [
      { seq: 6, ordinal: 4, truncated: true, attachments: 2 }, { seq: 7, ordinal: 5, truncated: false },
    ] });
    expect(next.entries[0]?.text).toHaveLength(2000);
    expect(next.next).toBeUndefined();
    const cursor = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(first.next!, 'base64url').toString()), after: 5 })).toString('base64url');
    expect(conversationInputs(db, session, { q, cursor })).toMatchObject({ total: 3, entries: [] });
    expect(conversationInputs(db, session, { q })).toMatchObject({ total: 2 });
    expect(conversationInputs(db, session, { q: 'none' })).toMatchObject({ total: 0, entries: [] });
  } finally { db.close(); }
});

it.each(['codex', 'claude-code', 'dsh'])('searches all saved %s user inputs with literal matching, stable pagination and original identities', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const other = await seedWorkspaceAndSession(ctx, agent);
    for (let i = 0; i < 115; i++) {
      const turnId = `turn-${i}`;
      ctx.store.appendEvent({ sessionId, turnId, itemKey: 'input', kind: 'user.message', data: { text: i === 0 ? 'Needle 100% _ 完整原文\n第二行' : `输入 ${i}` } });
      ctx.store.appendEvent({ sessionId, turnId, itemKey: 'process', kind: 'command', data: { command: 'echo', status: 'completed', outputTail: 'PRIVATE_PROCESS_NOT_IN_DIRECTORY' } });
    }
    ctx.store.appendEvent({ sessionId: other.sessionId, itemKey: 'other', kind: 'user.message', data: { text: 'PRIVATE_OTHER_INPUT' } });
    const get = (query = '') => ctx.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/inputs${query}`, headers: { cookie: ctx.cookie } });
    const page = (await get('?limit=50')).json<SessionBrowserPage<ConversationInput>>();
    expect(page.total).toBe(115); expect(page.entries).toHaveLength(50); expect(page.entries[0]?.ordinal).toBe(1);
    ctx.store.appendEvent({ sessionId, turnId: 'new', itemKey: 'new', kind: 'user.message', data: { text: 'new concurrent input' } });
    const next = (await get(`?limit=100&cursor=${page.next}`)).json<SessionBrowserPage<ConversationInput>>();
    expect(next.total).toBe(115); expect(next.entries).toHaveLength(65); expect(next.entries[0]?.ordinal).toBe(51);
    const found = await get('?q=100%25%20_');
    expect(found.json<SessionBrowserPage<ConversationInput>>().entries).toEqual([expect.objectContaining({ seq: page.entries[0]!.seq, text: 'Needle 100% _ 完整原文\n第二行' })]);
    expect(found.body).not.toMatch(/PRIVATE_PROCESS|PRIVATE_OTHER/);
    expect((await get(`?q=changed&cursor=${page.next}`)).statusCode).toBe(400);
    expect((await get('?limit=1000')).statusCode).toBe(400);
    expect((await ctx.app.inject({ url: `/api/sessions/${sessionId}/inputs` })).statusCode).toBe(401);
  } finally { await ctx.close(); }
});

it('indexes all deliveries beyond the resource preview limit and validates form offsets without inventing internal outputs', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    for (let i = 0; i < 205; i++) ctx.store.appendEvent({ sessionId, turnId: `t${i}`, itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text: `[Open](deliverables/report-${i}.html)` } });
    const declaration = '```artifact\n' + JSON.stringify({ type: 'form', title: '反馈表', fields: [{ id: 'notes', label: '反馈', type: 'textarea' }] }) + '\n```';
    const saved = ctx.store.appendEvent({ sessionId, turnId: 'form', itemKey: 'form', kind: 'assistant.message', data: { text: declaration } });
    ctx.store.appendEvent({ sessionId, itemKey: 'invalid', kind: 'assistant.message', data: { text: '```artifact\n{}\n```' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'internal', kind: 'file.change', data: { changes: [{ path: 'internal.html', kind: 'add' }], status: 'completed' } });
    const response = await ctx.app.inject({ url: `/api/sessions/${sessionId}/artifacts?limit=100`, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    const page = response.json<SessionBrowserPage<SessionArtifact>>();
    expect(page.total).toBe(206); expect(page.entries[0]).toMatchObject({ kind: 'form', name: '反馈表', seq: saved.seq, offset: 0 });
    const search = await ctx.app.inject({ url: `/api/sessions/${sessionId}/artifacts?q=report-0.html`, headers: { cookie: ctx.cookie } });
    expect(search.json<SessionBrowserPage<SessionArtifact>>().entries).toHaveLength(1);
    expect(response.body).not.toContain('internal.html');
  } finally { await ctx.close(); }
});

it('deduplicates native input observations and expires a cursor after the conversation resets', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const common = { sessionId, turnId: 'one', itemKey: 'same', kind: 'user.message' as const };
    ctx.store.appendEvent({ ...common, data: { text: 'original' } });
    ctx.store.appendEvent({ ...common, data: { text: 'confirmed original' } });
    ctx.store.appendEvent({ sessionId, turnId: 'two', itemKey: 'other', kind: 'user.message', data: { text: 'second' } });
    const page = ctx.store.browseSession(sessionId, 'inputs', { limit: '1' });
    expect(page.total).toBe(2); expect(page.entries[0]).toMatchObject({ text: 'confirmed original' });
    ctx.store.saveConversation(sessionId, { id: 'new-conversation', uuid: 'new-context', resetSeq: page.entries[0]!.seq });
    expect(() => ctx.store.browseSession(sessionId, 'inputs', { cursor: page.next, limit: '1' })).toThrow('对话已变化');
  } finally { await ctx.close(); }
});
