import { expect, it } from 'vitest';
import type { AdapterEvent } from '@webdcc/protocol';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { storedRecoveryEvents } from '../src/native-recovery-events.js';
import { recoverNativeHot } from '../src/native-hot-recovery.js';
import { recoverCompletedSnapshot } from '../src/native-completed-snapshot.js';

function fixture() {
  const db = openDb(':memory:'); const store = new Store(db);
  const workspace = store.createWorkspace('scope', '/tmp');
  const { id } = store.createSession({ workspaceId: workspace.id, agent: 'codex' });
  store.updateSession(id, { nativeId: 'native' });
  const session = store.getSession(id)!; const identity = store.nativeOwners.acquire('owner', id, 'codex', 'native');
  store.nativeOwners.activate(id, identity, 'native');
  const context = { sessionId: id, agent: 'codex', nativeId: 'native', identity };
  const record = (event: AdapterEvent, assign = false) => {
    const row = store.nativeEvents.mapping(context, { ...event, runtime: identity }, 'accepted');
    if (assign) store.projectionContexts.record(row.id, { sessionId: id, identity, turnId: 'turn', late: false, turnEnded: false, hot: { present: false, closed: false } });
    return row.id;
  };
  store.journal.claim({ op: 'send', clientCommandId: 'cmd', sessionId: id, text: 'hello' });
  store.journal.enqueue('cmd', id, 'turn', { text: 'hello' }); store.journal.beginInput('turn');
  store.appendEvent({ sessionId: id, turnId: 'turn', kind: 'user.message', itemKey: 'user', data: { text: 'hello', clientCommandId: 'cmd' } });
  const source = storedRecoveryEvents(db, id);
  const read = (maxRecords?: number) => ({
    ...recoverNativeHot(store.nativeEvents, store.projectionContexts, session, source, { identity, maxRecords }),
    ...recoverCompletedSnapshot(store.nativeEvents, store.projectionContexts, session, source, { identity, maxRecords }),
  });
  return { db, store, id, identity, context, record, read };
}

it('recognizes exact input echoes and closed async questions without inventing any output or writing receipts', () => {
  const { db, id, store, record, read } = fixture();
  try {
    record({ type: 'item.complete', kind: 'user.message', itemKey: 'echo', data: { text: 'hello', clientCommandId: store.journal.nativeRequestId('turn') } });
    const question = { questionId: 'q', prompt: 'choice', asyncReply: { nativeId: 'native', itemId: 'question', index: 0 } };
    store.appendEvent({ sessionId: id, turnId: 'turn', kind: 'question', itemKey: 'answered', data: { ...question, status: 'answered' } });
    record({ type: 'item.complete', kind: 'question', itemKey: 'question', data: question });
    db.pragma('query_only = 1');
    expect(read()).toMatchObject({ items: [], completed: [], recovery: { coverage: 'complete' }, completedRecovery: { coverage: 'complete' } });
    expect(store.journal.get('cmd')?.state).toBe('dispatching');
  } finally { db.close(); }
});

it.each(['text', 'request', 'question', 'unanswered', 'damaged', 'publication'] as const)('keeps a %s mismatch visible without reviving an interaction', kind => {
  const { db, store, id, record, read } = fixture();
  try {
    if (kind === 'question' || kind === 'unanswered') {
      const question = { questionId: 'q', prompt: 'choice', asyncReply: { nativeId: 'native', itemId: 'item', index: 0 } };
      if (kind === 'question') store.appendEvent({ sessionId: id, turnId: 'turn', kind: 'question', itemKey: 'other', data: { ...question, status: 'answered', asyncReply: { ...question.asyncReply, index: 1 } } });
      record({ type: 'item.complete', kind: 'question', itemKey: 'question', data: question });
    } else {
      const raw = record({ type: 'item.complete', kind: 'user.message', itemKey: 'echo', data: { text: kind === 'text' ? 'changed' : 'hello', clientCommandId: kind === 'request' ? 'foreign' : store.journal.nativeRequestId('turn') } });
      if (kind === 'damaged') db.prepare("UPDATE native_event_envelopes SET payload = '{' WHERE id = ?").run(raw);
      if (kind === 'publication') db.prepare("UPDATE events SET data = json_set(data, '$.text', 'different') WHERE kind = 'user.message'").run();
    }
    db.pragma('query_only = 1');
    expect(read()).toMatchObject({ items: [], completed: [], recovery: { coverage: 'partial' }, completedRecovery: { coverage: 'partial' } });
  } finally { db.close(); }
});

it.each(['markdown', 'masked', 'legacy'] as const)('checks the redaction witness on %s transient text', kind => {
  const { db, store, record, read } = fixture();
  try {
    if (kind === 'masked') store.nativeEvents.addSecret('masked-value');
    const text = kind === 'masked' ? 'masked-value' : '***重点***';
    const raw = record({ type: 'item.start', kind: 'assistant.message', itemKey: 'text', data: { text } }, true);
    if (kind === 'legacy') db.prepare('UPDATE native_event_envelopes SET payload_redacted = NULL WHERE id = ?').run(raw);
    db.pragma('query_only = 1');
    if (kind === 'markdown') expect(read()).toMatchObject({ items: [{ data: { text } }], recovery: { coverage: 'complete' } });
    else expect(read()).toMatchObject({ items: [], recovery: { coverage: 'partial' } });
  } finally { db.close(); }
});

it('only accepts an older inventory when the original terminal assignment, payload and published status agree', () => {
  const { db, store, id, record } = fixture();
  try {
    Object.defineProperty(store.nativeEvents, 'schemaHash', { value: 'older-inventory' });
    const raw = record({ type: 'turn.end', status: 'completed' }, true);
    const read = () => store.nativeTerminalResults(id);
    expect(read().recovery.coverage).toBe('partial');
    store.appendEvent({ sessionId: id, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', durationMs: 1 }, nativeEnvelopeId: raw });
    expect(read()).toMatchObject({ outcomes: [], recovery: { coverage: 'complete' } });
    db.prepare("UPDATE events SET data = json_set(data, '$.status', 'failed') WHERE native_envelope_id = ?").run(raw);
    expect(read().recovery.coverage).toBe('partial');
    db.prepare("UPDATE native_event_envelopes SET payload = json_set(payload, '$.status', 'failed') WHERE id = ?").run(raw);
    expect(read().recovery.coverage).toBe('partial');
  } finally { db.close(); }
});

it('reads beyond previous generations and transport polling, including the bounded lookahead', () => {
  const { db, store, context, record, read, identity, id } = fixture();
  try {
    const insert = db.prepare('INSERT INTO native_event_envelopes (session_id, agent, owner_id, generation, received_at, source, direction, channel, disposition, schema_hash, payload_coverage, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    db.transaction(() => { for (let i = 0; i < 5100; i++) insert.run(id, 'codex', identity.ownerId, i % 2 ? identity.generation : 0, '', i % 2 ? 'transport' : 'mapping', 'in', i % 2 ? 'rpc' : 'item.complete', 'accepted', '', 'redacted', '{}'); })();
    record({ type: 'item.start', kind: 'assistant.message', itemKey: 'live', data: { text: 'partial' } }, true);
    record({ type: 'item.complete', kind: 'assistant.message', itemKey: 'done', data: { text: 'final' } }, true);
    store.nativeEvents.frame(context, { i: 1, t: 0, dir: 'in', ch: 'rpc', frame: {} }, true);
    expect(read(2)).toMatchObject({ items: [{ data: { text: 'partial' } }], completed: [{ data: { text: 'final' } }], recovery: { coverage: 'complete' } });
    expect(read(1)).toMatchObject({ items: [], recovery: { hasMore: true }, completedRecovery: { coverage: 'complete' } });
  } finally { db.close(); }
});

it('only skips a redacted transient body with an intact assignment and a published end for that exact turn', () => {
  const { db, store, id, read, record } = fixture();
  try {
    const raw = record({ type: 'item.start', itemKey: 'open', kind: 'assistant.message', data: { text: '<redacted>' } }, true);
    expect(read().recovery?.coverage).toBe('partial');
    store.appendEvent({ sessionId: id, turnId: 'other', itemKey: 'other-end', kind: 'turn.completed', data: { status: 'completed', durationMs: 1 } });
    expect(read().recovery?.coverage).toBe('partial');
    store.appendEvent({ sessionId: id, turnId: 'turn', itemKey: 'end', kind: 'turn.completed', data: { status: 'interrupted', durationMs: 1 } });
    expect(read()).toMatchObject({ items: [], recovery: { coverage: 'complete' } });
    db.prepare("UPDATE app_settings SET value = json_set(value, '$.contextDigest', 'corrupt') WHERE key = ?").run('native-projection-context:' + raw);
    expect(read().recovery?.coverage).toBe('partial');
  } finally { db.close(); }
});
