import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db.js';
import { Store } from '../src/store.js';

function queryStore(db: Db): Store {
  const store = Object.create(Store.prototype) as Store;
  Object.defineProperty(store, 'db', { value: db });
  return store;
}

describe('原生思考强度回填', () => {
  it('从 Codex、Claude 和 DSH 原生帧回填空记录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wdcc-db-effort-'));
    const file = join(dir, 'webdcc.db');
    const first = openDb(file);
    first.prepare('INSERT INTO workspaces (id,name,path,created_at) VALUES (?,?,?,?)').run('w', 'w', dir, new Date().toISOString());
    const insert = first.prepare('INSERT INTO sessions (id,workspace_id,agent,reasoning_effort,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
    for (const [id, agent] of [['codex', 'codex'], ['claude', 'claude-code'], ['dsh', 'dsh']]) insert.run(id, 'w', agent, null, 'idle', new Date().toISOString(), new Date().toISOString());
    const event = first.prepare('INSERT INTO events (session_id,seq,turn_id,item_key,kind,data,native,at) VALUES (?,?,?,?,?,?,?,?)');
    const at = new Date().toISOString();
    event.run('codex', 1, '', 'i', 'internal', '{}', JSON.stringify({ thread: { reasoningEffort: 'xhigh' } }), at);
    event.run('claude', 1, '', 'i', 'internal', '{}', JSON.stringify({ type: 'system', subtype: 'init', effort: 'high' }), at);
    event.run('dsh', 1, '', 'i', 'internal', '{}', JSON.stringify({ type: 'request/header', data: { header: { config: { reasoningEffort: 'low' } } } }), at);
    first.close();
    const second = openDb(file);
    expect(second.prepare('SELECT id,reasoning_effort FROM sessions ORDER BY id').all()).toEqual([
      { id: 'claude', reasoning_effort: 'high' },
      { id: 'codex', reasoning_effort: 'xhigh' },
      { id: 'dsh', reasoning_effort: 'low' },
    ]);
    second.close();
    await rm(dir, { recursive: true, force: true });
  });
});

describe('历史转交类型迁移', () => {
  it('保留手动多级关系，用作业或来源命令识别 Watchdog，并推送缓存更新', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wdcc-db-handoff-'));
    const file = join(dir, 'webdcc.db');
    const first = openDb(file);
    const store = new Store(first);
    const workspace = store.createWorkspace('w', dir);
    const root = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const child = store.createSession({ workspaceId: workspace.id, agent: 'codex', parentId: root.id });
    const grandchild = store.createSession({ workspaceId: workspace.id, agent: 'codex', parentId: child.id });
    const byJob = store.createSession({ workspaceId: workspace.id, agent: 'codex', parentId: child.id });
    const byCommand = store.createSession({ workspaceId: workspace.id, agent: 'codex', parentId: child.id });
    const untouched = store.createSession({ workspaceId: workspace.id, agent: 'codex', parentId: child.id });
    // A same-session retry must not turn a manual child into a recovery peer.
    store.appendEvent({ sessionId: grandchild.id, turnId: 'retry', itemKey: 'retry', kind: 'user.message', data: { text: '继续', clientCommandId: `watchdog:${grandchild.id}:old:1` } });
    store.appendEvent({ sessionId: byCommand.id, turnId: 'handoff', itemKey: 'handoff', kind: 'user.message', data: { text: '旧会话上下文', clientCommandId: `watchdog:${child.id}:old:2` } });
    first.prepare('INSERT INTO watchdog_jobs (session_id,data) VALUES (?,?)').run(child.id, JSON.stringify({ targetSessionId: byJob.id }));
    const oldCursor = store.appendFeed(root.id, { created: true, agent: 'codex', workspaceId: workspace.id });
    first.exec('ALTER TABLE sessions DROP COLUMN handoff_kind');
    first.close();
    const second = openDb(file);
    try {
      const migrated = new Store(second);
      expect(migrated.getSession(root.id)?.handoffKind).toBeUndefined();
      expect(migrated.getSession(child.id)).toMatchObject({ parentId: root.id, handoffKind: 'manual' });
      expect(migrated.getSession(grandchild.id)).toMatchObject({ parentId: child.id, handoffKind: 'manual' });
      expect(migrated.getSession(byJob.id)).toMatchObject({ parentId: child.id, handoffKind: 'watchdog' });
      expect(migrated.getSession(byCommand.id)).toMatchObject({ parentId: child.id, handoffKind: 'watchdog' });
      expect(migrated.getSession(untouched.id)?.handoffKind).toBe('manual');
      const patches = migrated.feedSince(oldCursor);
      expect(patches).toHaveLength(5);
      expect(patches.find(patch => patch.sessionId === byCommand.id)?.patch.handoffKind).toBe('watchdog');
      const cursor = patches.at(-1)?.feedSeq as number;
      second.close();
      const third = openDb(file);
      try {
        expect(new Store(third).feedSince(cursor)).toHaveLength(0);
        expect(new Store(third).getSession(byCommand.id)?.handoffKind).toBe('watchdog');
      } finally { third.close(); }
    } finally {
      if (second.open) second.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SQLite session and recovery invariants', () => {
  it('keeps recency queries correct when the optional user-at index is absent', () => {
    const db = openDb(':memory:');
    try {
      const store = queryStore(db);
      db.exec('DROP INDEX events_user_at');
      const workspace = store.createWorkspace('recency', '/tmp/recency');
      const session = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
      const insert = db.prepare('INSERT INTO events (session_id, seq, turn_id, item_key, kind, data, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      insert.run(session.id, 1, '', 'newer', 'user.message', JSON.stringify({ text: 'newer' }), '2026-01-02T00:00:00.000Z');
      insert.run(session.id, 2, '', 'late', 'user.message', JSON.stringify({ text: 'late' }), '2026-01-01T00:00:00.000Z');
      expect(store.getSession(session.id)?.lastUsedAt).toBe('2026-01-02T00:00:00.000Z');
      expect(store.listSessions()[0]?.lastUsedAt).toBe('2026-01-02T00:00:00.000Z');
    } finally { db.close(); }
  });

  it('rolls back complete session deletion when a dependent upload rejects the parent delete', () => {
    const db = openDb(':memory:');
    try {
      const store = queryStore(db);
      const workspace = store.createWorkspace('delete', '/tmp/delete');
      const session = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
      db.prepare('INSERT INTO events (session_id, seq, turn_id, item_key, kind, data, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(session.id, 1, '', 'history', 'user.message', JSON.stringify({ text: 'retain me' }), '2026-01-01T00:00:00.000Z');
      store.createUpload({ id: 'upload', sha256: 'sha', name: 'a.txt', mime: 'text/plain', size: 1, sessionId: session.id });
      expect(() => store.deleteSession(session.id)).toThrow(/FOREIGN KEY/);
      expect(store.getSession(session.id)).toBeDefined();
      expect(store.allEvents(session.id)).toHaveLength(1);
    } finally { db.close(); }
  });

  it('keeps ordinary turn boundaries available to unfinished-turn recovery', () => {
    const db = openDb(':memory:');
    try {
      const store = queryStore(db);
      const workspace = store.createWorkspace('recovery', '/tmp/recovery');
      const session = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
      const insert = db.prepare('INSERT INTO events (session_id, seq, turn_id, item_key, kind, data, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      insert.run(session.id, 1, 'turn-1', 'start', 'turn.started', JSON.stringify({}), '2026-01-01T00:00:00.000Z');
      insert.run(session.id, 2, 'turn-1', 'end', 'turn.completed', JSON.stringify({ status: 'completed', durationMs: 1 }), '2026-01-01T00:00:01.000Z');
      expect(store.sessionControlEvents(session.id).map(event => event.kind)).toEqual(['turn.started', 'turn.completed']);
    } finally { db.close(); }
  });
});
