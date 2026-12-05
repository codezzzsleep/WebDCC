import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';

it.each(['codex', 'claude-code', 'dsh'])('puts the last %s delivery first in both output lists and preserves open pagination snapshots', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const message = (itemKey: string, text: string) => ctx.store.appendEvent({ sessionId, turnId: itemKey, itemKey, kind: 'assistant.message', data: { phase: 'final', text } });
    message('older', '[旧文件](deliverables/previous.md)');
    const text = '[第一次](deliverables/z-first.md)\n\n**[第二份](deliverables/a-second.md)** [第三份][third]\n\n[最后再次交付](deliverables/z-first.md)\n\n[third]: deliverables/m-third.md';
    const latest = message('latest', text);
    const paths = ['deliverables/z-first.md', 'deliverables/m-third.md', 'deliverables/a-second.md', 'deliverables/previous.md'];
    expect(ctx.store.sessionResources(sessionId).outputs.map(entry => entry.path)).toEqual(paths);
    const first = ctx.store.browseSession(sessionId, 'artifacts', { limit: '2' });
    expect(first.entries.map(entry => 'path' in entry && entry.path)).toEqual(paths.slice(0, 2));
    expect(first.entries[0]).toMatchObject({ seq: latest.seq, offset: text.lastIndexOf('[最后再次交付]') });
    message('again', '[更新交付](deliverables/a-second.md)');
    const before = ctx.store.allEvents(sessionId);
    const rest = ctx.store.browseSession(sessionId, 'artifacts', { limit: '2', cursor: first.next });
    expect(rest.total).toBe(4); expect(rest.next).toBeUndefined();
    expect(rest.entries.map(entry => 'path' in entry && entry.path)).toEqual(paths.slice(2));
    const updated = [paths[2], paths[0], paths[1], paths[3]];
    expect(ctx.store.sessionResources(sessionId).outputs.map(entry => entry.path)).toEqual(updated);
    expect(ctx.store.browseSession(sessionId, 'artifacts', {}).entries.map(entry => 'path' in entry && entry.path)).toEqual(updated);
    expect(ctx.store.browseSession(sessionId, 'artifacts', { q: 'a-second' }).entries).toHaveLength(1);
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
    const legacy = JSON.parse(Buffer.from(first.next!, 'base64url').toString());
    delete legacy.order;
    expect(() => ctx.store.browseSession(sessionId, 'artifacts', { cursor: Buffer.from(JSON.stringify(legacy)).toString('base64url') })).toThrow('成果排序已更新，请刷新目录');
  } finally { await ctx.close(); }
});

it('rebuilds legacy file positions from saved replies without changing history or duplicating deliveries', () => {
  const db = openDb(':memory:'), store = new Store(db);
  try {
    const workspace = store.createWorkspace('cache', '/tmp/ordering-cache');
    const sessionId = store.createSession({ workspaceId: workspace.id, agent: 'codex' }).id;
    store.appendEvent({ sessionId, itemKey: 'delivery', kind: 'assistant.message', data: { phase: 'final', text: '[第一份](deliverables/z.md) [最后一份](deliverables/a.md)' } });
    const before = store.allEvents(sessionId);
    store.browseSession(sessionId, 'artifacts', {});
    db.prepare('UPDATE artifact_index_state SET version=1 WHERE session_id=?').run(sessionId);
    db.prepare('UPDATE artifact_entries SET source_offset=NULL WHERE session_id=?').run(sessionId);
    const result = store.browseSession(sessionId, 'artifacts', {});
    expect(result.entries.map(entry => 'path' in entry && entry.path)).toEqual(['deliverables/a.md', 'deliverables/z.md']);
    expect(result.entries.every(entry => 'offset' in entry && typeof entry.offset === 'number')).toBe(true);
    expect(store.allEvents(sessionId)).toEqual(before);
  } finally { db.close(); }
});
