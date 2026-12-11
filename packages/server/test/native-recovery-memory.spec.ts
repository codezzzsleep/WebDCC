import { expect, it, vi } from 'vitest';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { storedRecoveryEvents } from '../src/native-recovery-events.js';
import { recoverNativeHot } from '../src/native-hot-recovery.js';
import { recoverCompletedSnapshot } from '../src/native-completed-snapshot.js';
import { SessionManager } from '../src/manager.js';

it('startup recovery returns only unmatched identities without hydrating long history or boundary bodies', async () => {
  const db = openDb(':memory:'); let manager: SessionManager | undefined;
  try {
    const store = new Store(db); const ws = store.createWorkspace('startup fixture', '/tmp');
    const session = store.createSession({ workspaceId: ws.id, agent: 'codex' });
    const other = store.createSession({ workspaceId: ws.id, agent: 'codex' });
    const insert = db.prepare('INSERT INTO events(session_id,seq,turn_id,item_key,kind,data,native,at) VALUES(?,?,?,?,?,?,?,?)');
    // openDb skips these derived indexes when another executor may be alive.
    db.exec('DROP INDEX events_session_kind_seq; DROP INDEX events_session_turn_seq; DROP INDEX events_semantic_witness; DROP INDEX events_terminal_witness;');
    const body = JSON.stringify({ text: 'STARTUP_HISTORY_BODY:' + 'x'.repeat(8192) });
    const native = JSON.stringify({ marker: 'STARTUP_HISTORY_BODY:' + 'x'.repeat(8192) });
    db.transaction(() => {
      for (let i = 1; i <= 2000; i++) {
        const turn = `finished-${Math.floor((i - 1) / 4)}`;
        const kind = i % 4 === 1 ? 'turn.started' : i % 4 === 0 ? 'turn.completed' : 'assistant.message';
        insert.run(session.id, i, turn, `history-${i}`, kind, body, native, new Date(0).toISOString());
      }
      insert.run(session.id, 2001, 'open', 'open-start', 'turn.started', body, native, new Date(0).toISOString());
      insert.run(session.id, 2002, 'open', 'duplicate-start', 'turn.started', body, native, new Date(0).toISOString());
      // A different session's terminal must not settle this session's turn.
      insert.run(other.id, 1, 'open', 'other-end', 'turn.completed', body, native, new Date(0).toISOString());
      db.prepare('UPDATE sessions SET last_seq = 2002 WHERE id = ?').run(session.id);
      db.prepare('UPDATE sessions SET last_seq = 1 WHERE id = ?').run(other.id);
    })();
    let historicalParses = 0; const parse = JSON.parse;
    const parser = vi.spyOn(JSON, 'parse').mockImplementation((text, ...rest) => { if (text.includes('STARTUP_HISTORY_BODY:')) historicalParses++; return parse(text, ...rest); });
    const all = vi.spyOn(store, 'allEvents').mockImplementation(() => { throw new Error('unbounded startup history'); });
    const unfinished = vi.spyOn(store, 'unfinishedTurnIds');
    try {
      manager = new SessionManager(store, { idleDisposeMin: 0 });
      const recovered = new Map(unfinished.mock.calls.map(([id], index) => [id, unfinished.mock.results[index]!.value]));
      expect(recovered.get(session.id)).toEqual(['open']); expect(recovered.get(other.id)).toEqual([]);
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT turn_id FROM events INDEXED BY events_native_item WHERE session_id = ? AND kind = 'turn.started'
        EXCEPT SELECT turn_id FROM events INDEXED BY events_native_item WHERE session_id = ? AND kind = 'turn.completed'`).all(session.id, session.id) as { detail: string }[];
      const scans = plan.filter(row => row.detail.startsWith('SEARCH') || row.detail.startsWith('SCAN'));
      expect(scans).toHaveLength(2); expect(scans.every(row => row.detail.includes('events_native_item'))).toBe(true);
      expect(plan.some(row => row.detail.includes('CORRELATED'))).toBe(false);
      expect(historicalParses).toBe(0); expect(all).not.toHaveBeenCalled();
      expect(store.getSession(session.id)?.status).toBe('error');
    } finally { parser.mockRestore(); all.mockRestore(); unfinished.mockRestore(); }
  } finally { await manager?.disposeAll(); db.close(); }
});

it('large unrelated semantic bodies never enter JSON parsing or allEvents during a read-only snapshot', () => {
  const db = openDb(':memory:');
  try {
    const store = new Store(db); const ws = store.createWorkspace('fixture', '/tmp'); const session = store.createSession({ workspaceId: ws.id, agent: 'codex' });
    const insert = db.prepare('INSERT INTO events(session_id,seq,turn_id,item_key,kind,data,at) VALUES(?,?,?,?,?,?,?)');
    const body = JSON.stringify({ text: 'HISTORY_BODY_MARKER:' + 'x'.repeat(8192) });
    db.transaction(() => { for (let i = 1; i <= 2000; i++) insert.run(session.id, i, 'old', `message-${i}`, 'assistant.message', body, new Date(0).toISOString()); })();
    let historicalParses = 0; const parse = JSON.parse;
    const parser = vi.spyOn(JSON, 'parse').mockImplementation((text, ...rest) => { if (text.includes('HISTORY_BODY_MARKER:')) historicalParses++; return parse(text, ...rest); });
    const all = vi.spyOn(store, 'allEvents').mockImplementation(() => { throw new Error('unbounded history'); });
    db.pragma('query_only = 1');
    try { expect(store.recoveredHot(session.id)).toEqual({ items: [], completed: [] }); expect(historicalParses).toBe(0); expect(all).not.toHaveBeenCalled(); }
    finally { parser.mockRestore(); all.mockRestore(); }
  } finally { db.close(); }
});

it('invalid recovery budgets reject before querying semantic witnesses', () => {
  const db = openDb(':memory:');
  try {
    const store = new Store(db); const ws = store.createWorkspace('fixture', '/tmp'); const session = store.createSession({ workspaceId: ws.id, agent: 'codex' }); const source = storedRecoveryEvents(db, session.id);
    const boundary = vi.spyOn(source, 'boundaryEnvelope').mockImplementation(() => { throw new Error('queried before budget'); });
    for (const options of [{ maxRecords: 0 }, { maxRecords: 5001 }, { maxBytes: 3 }, { maxBytes: Number.NaN }]) {
      expect(() => recoverNativeHot(store.nativeEvents, store.projectionContexts, session, source, options)).toThrow('Invalid hot recovery budget');
      expect(() => recoverCompletedSnapshot(store.nativeEvents, store.projectionContexts, session, source, options)).toThrow('Invalid completed snapshot budget');
    }
    expect(boundary).not.toHaveBeenCalled();
  } finally { db.close(); }
});
