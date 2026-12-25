import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import type { SessionDto } from '@webdcc/protocol';
import { ArtifactIndex } from '../src/artifact-index.js';
import { openDb } from '../src/db.js';
import * as deliveries from '../src/delivered-files.js';
import { sessionArtifacts } from '../src/session-browser.js';
import { Store } from '../src/store.js';

const form = '```artifact\n' + JSON.stringify({ type: 'form', title: '反馈 100% _ 中文', fields: [{ id: 'notes', label: '反馈', type: 'textarea' }] }) + '\n```';

it('commits complete backfill batches under a pinned reader and resumes literal search without replaying committed events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-legacy-index-'));
  const file = join(root, 'store.db'), db = openDb(file), writer = openDb(file);
  const session: SessionDto = { id: 's', workspaceId: 'w', agent: 'codex', status: 'idle', pinned: false, archived: false,
    lastSeq: 206, createdAt: 'now', updatedAt: 'now' };
  const index = new ArtifactIndex(db);
  try {
    db.prepare("INSERT INTO workspaces(id,name,path,created_at) VALUES ('w','test',?,'now')").run(root);
    db.prepare("INSERT INTO sessions(id,workspace_id,agent,last_seq,created_at,updated_at) VALUES ('s','w','codex',?,'now','now')").run(session.lastSeq);
    const insert = db.prepare("INSERT INTO events(session_id,seq,turn_id,item_key,kind,data,at) VALUES ('s',?,?,'answer',?,?,'now')");
    db.transaction(() => {
      for (let seq = 1; seq <= 205; seq++) {
        const text = `[File](deliverables/100%25_中文-${seq === 205 ? 1 : seq}.md)`;
        insert.run(seq, String(seq), 'assistant.message', JSON.stringify({ text, phase: 'final' }));
      }
      insert.run(206, 'other', 'user.message', '{}');
      db.exec(`CREATE TRIGGER reject_batch BEFORE INSERT ON artifact_entries WHEN NEW.seq=151
        BEGIN SELECT RAISE(ABORT, 'interrupted backfill'); END`);
    })();

    // Mirror Store's enclosing transaction. Another writer must be able to
    // publish during parsing, even after the first batch was committed.
    writer.pragma('busy_timeout = 0');
    const parse = deliveries.deliveredFileReferences;
    const spy = vi.spyOn(deliveries, 'deliveredFileReferences').mockImplementation((text, path) => {
      if (text.endsWith('-101.md)')) writer.prepare("UPDATE sessions SET title='concurrent' WHERE id='s'").run();
      return parse(text, path);
    });
    const sync = db.transaction(() => index.sync(session, root));
    try { expect(sync).toThrow('interrupted backfill'); } finally { spy.mockRestore(); }
    expect(db.prepare("SELECT title FROM sessions WHERE id='s'").pluck().get()).toBe('concurrent');
    expect(db.prepare('SELECT through_seq FROM artifact_index_state').pluck().get()).toBe(100);
    expect(db.prepare('SELECT count(*) FROM artifact_entries').pluck().get()).toBe(100);
    expect(() => index.page(session, session.lastSeq, '', 0, 10)).toThrow('成果索引已变化');
    db.exec(`DROP TRIGGER reject_batch;
      CREATE TRIGGER reject_watermark BEFORE UPDATE ON artifact_index_state BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER reject_repeat BEFORE INSERT ON artifact_entries WHEN NEW.seq<=100
      BEGIN SELECT RAISE(ABORT, 'replayed committed batch'); END`);
    expect(sync).toThrow('成果索引已变化');
    expect(db.prepare('SELECT count(*) FROM artifact_entries').pluck().get()).toBe(100);
    db.exec('DROP TRIGGER reject_watermark');
    const q = '100%_中文-';
    const first = db.transaction(() => {
      index.sync(session, root);
      expect(index.fileSource(session, 205, join(root, 'deliverables', '100%_中文-1.md'))?.seq).toBe(205);
      return sessionArtifacts(index, session, { q, limit: '99' });
    })();
    expect(db.prepare('SELECT through_seq FROM artifact_index_state').pluck().get()).toBe(session.lastSeq);
    expect(first.total).toBe(204);
    const second = sessionArtifacts(index, session, { q, cursor: first.next, limit: '100' });
    const last = sessionArtifacts(index, session, { q, cursor: second.next, limit: '100' });
    expect([second.total, last.total, last.next]).toEqual([204, 204, undefined]);
    expect([...first.entries, ...second.entries, ...last.entries].map(item => item.seq)).toEqual(Array.from({ length: 204 }, (_, i) => 205 - i));
    expect(index.page(session, session.lastSeq, q, 204, 5)).toEqual({ total: 204, entries: [] });
    expect(index.page(session, session.lastSeq, '100%_中文-x', 0, 5)).toEqual({ total: 0, entries: [] });
    expect(index.page(session, 100, q, 99, 1).entries[0]?.seq).toBe(1);
  } finally { writer.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

function fixture(file = ':memory:', path = '/tmp/artifact-index-workspace') {
  const db = openDb(file), store = new Store(db), workspace = store.createWorkspace('index', path);
  const session = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
  const message = (turnId: string, text: string, phase = 'final', itemKey = 'answer') => store.appendEvent({
    sessionId: session.id, turnId, itemKey, kind: 'assistant.message', data: { text, phase } });
  return { db, store, session, workspace, message, page: (query = {}) => store.browseSession(session.id, 'artifacts', query) };
}

it('keeps a cursor snapshot across message updates, repeated file paths and concurrent new replies', () => {
  const f = fixture();
  try {
    const old = f.message('one', '[Old](deliverables/old.md)');
    f.message('two', '[Other](deliverables/other.md)');
    const first = f.page({ limit: '1' });
    f.message('one', '[New](deliverables/new.md)');
    f.message('three', '[Other again](deliverables/other.md)');
    const next = f.page({ limit: '1', cursor: first.next });
    expect(next.total).toBe(2);
    expect(next.entries).toEqual([expect.objectContaining({ seq: old.seq, path: 'deliverables/old.md' })]);
    const current = f.page();
    expect(current.total).toBe(2);
    expect(current.entries.map(entry => 'path' in entry && entry.path)).toEqual(['deliverables/other.md', 'deliverables/new.md']);
    f.store.saveConversation(f.session.id, { id: 'reset', uuid: 'reset', resetSeq: f.store.lastSeq(f.session.id) });
    expect(f.page().total).toBe(0);
    expect(() => f.page({ cursor: first.next })).toThrow('对话已变化');
    // A historical source can still be opened while reading saved history.
    expect(f.store.artifactFileSource(f.session.id, old.seq, 'deliverables/old.md').artifact.seq).toBe(old.seq);
  } finally { f.db.close(); }
});

it('preserves native final-answer promotion, form offsets, literal Unicode search and intermediate observations', () => {
  const f = fixture();
  try {
    const text = '中文前缀🙂\n\n' + form;
    const pending = f.message('turn', '[Pending](deliverables/100%25_%E4%B8%AD%E6%96%87.md)', 'interim');
    const declaration = f.message('form', text, 'interim');
    f.message('process', '[Internal](deliverables/internal.md)', 'interim');
    expect(f.page().entries).toEqual([expect.objectContaining({ kind: 'form', seq: declaration.seq, offset: text.indexOf('```artifact') })]);
    const before = f.page();
    f.store.appendEvent({ sessionId: f.session.id, turnId: 'turn', itemKey: 'done', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    expect(f.page({ q: '100%_中文' }).entries).toEqual([expect.objectContaining({ seq: pending.seq, path: 'deliverables/100%_中文.md' })]);
    const oldCursor = Buffer.from(JSON.stringify({ sessionId: f.session.id, resetSeq: 0, throughSeq: before.throughSeq, q: '', after: 0, kind: 'artifacts', order: 'latest-delivery' })).toString('base64url');
    expect(f.page({ cursor: oldCursor }).entries).toHaveLength(1);
    f.message('form', 'The form was replaced.', 'interim');
    expect(f.page().entries).toEqual([expect.objectContaining({ seq: pending.seq })]);
    expect(() => f.store.artifactFileSource(f.session.id, declaration.seq, 'deliverables/internal.md')).toThrow('不是该消息');
  } finally { f.db.close(); }
});

it('reuses persisted metadata after restart and rebuilds a discarded or incompatible cache from events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-artifact-index-'));
  const file = join(root, 'store.db'); const f = fixture(file, root);
  try {
    f.message('one', '[Saved](deliverables/saved.md)\n\n' + form);
    for (let i = 0; i < 205; i++) f.message(`legacy-${i}`, `[Saved ${i}](deliverables/saved-${i}.md)`);
    const expected = f.page();
    f.db.close();
    const db = openDb(file);
    try {
      const reopened = new Store(db);
      expect(reopened.browseSession(f.session.id, 'artifacts', {})).toEqual(expected);
      db.prepare('DELETE FROM artifact_index_state WHERE session_id=?').run(f.session.id);
      expect(reopened.browseSession(f.session.id, 'artifacts', {})).toEqual(expected);
      db.prepare('UPDATE artifact_index_state SET version=-1 WHERE session_id=?').run(f.session.id);
      expect(reopened.browseSession(f.session.id, 'artifacts', {})).toEqual(expected);
      reopened.deleteSession(f.session.id);
      expect(db.prepare('SELECT COUNT(*) AS n FROM artifact_entries').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM artifact_index_state').get()).toEqual({ n: 0 });
    } finally { db.close(); }
  } finally { if (f.db.open) f.db.close(); await rm(root, { recursive: true, force: true }); }
});

it('retains the source event if metadata publication fails, then repairs the cache gap', () => {
  const f = fixture();
  try {
    f.db.exec("CREATE TRIGGER reject_artifact_cache BEFORE INSERT ON artifact_entries BEGIN SELECT RAISE(FAIL, 'controlled metadata failure'); END");
    const saved = f.message('one', '[Keep](deliverables/keep.md)');
    expect(f.store.listEvents(f.session.id)[0]?.seq).toBe(saved.seq);
    f.db.exec('DROP TRIGGER reject_artifact_cache');
    expect(f.page().entries).toEqual([expect.objectContaining({ seq: saved.seq })]);
    // Simulate an older source writer that has no artifact-cache integration.
    const next = saved.seq + 1;
    f.db.prepare('INSERT INTO events(session_id,seq,turn_id,item_key,kind,data,at) VALUES (?,?,?,?,?,?,?)')
      .run(f.session.id, next, 'legacy', 'answer', 'assistant.message', JSON.stringify({ phase: 'final', text: '[Legacy](deliverables/legacy.md)' }), new Date().toISOString());
    f.db.prepare('UPDATE sessions SET last_seq=? WHERE id=?').run(next, f.session.id);
    f.message('new', '[New](deliverables/new.md)');
    expect(f.page().entries.map(entry => 'path' in entry && entry.path)).toEqual(['deliverables/new.md', 'deliverables/legacy.md', 'deliverables/keep.md']);
  } finally { f.db.close(); }
});
