import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, expect, it } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import type { AdapterEvent, RuntimeIdentity } from '@webdcc/protocol';
import { InteractionRecorder } from '../src/interaction-recorder.js';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';

const retainedProofDir = process.env['WDCC_635_EVIDENCE_DIR'];
const proofDir = retainedProofDir || mkdtempSync(join(tmpdir(), 'wdcc-callback-isolation-'));
afterAll(() => { if (!retainedProofDir) rmSync(proofDir, { recursive: true, force: true }); });
function proof(name: string, value: unknown) {
  mkdirSync(proofDir, { recursive: true });
  writeFileSync(join(proofDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
}

async function fixture() {
  const db = openDb(':memory:'); const store = new Store(db);
  let recordFailure: ((sessionId: string, event: AdapterEvent) => boolean) | undefined;
  const recorder = new InteractionRecorder(join(proofDir, crypto.randomUUID()));
  const record = recorder.record.bind(recorder);
  recorder.record = (...args: Parameters<InteractionRecorder['record']>) => {
    if (args[1] === 'mapped' && recordFailure?.(args[0], args[3] as AdapterEvent)) throw new Error('SECRET-RECORDER-FAILURE');
    return record(...args);
  };
  const manager = new SessionManager(store, { idleDisposeMin: 0, recorder: recorder as never });
  const adapter = new FakeAdapter({ id: 'codex' });
  let callback!: (id: string, event: AdapterEvent) => void;
  adapter.onEvent = cb => { callback = cb; };
  adapter.send = async () => undefined;
  const disposed: string[] = []; const dispose = adapter.dispose.bind(adapter);
  adapter.dispose = async id => { disposed.push(id); await dispose(id); };
  manager.registerAdapter(adapter);
  const workspace = store.createWorkspace('635 controlled callback', '/tmp');
  const a = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
  const b = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
  const commandId = '635-original';
  store.journal.claim({ op: 'send', clientCommandId: commandId, sessionId: a.id, text: 'original input kept' });
  await manager.send(a.id, { text: 'original input kept' }, commandId);
  const identity = { ...manager.getRuntime(a.id)!.identity };
  const hooks = { onFeed: () => undefined, onEvent: () => undefined, onDelta: () => undefined, onUpdate: () => undefined, onStatus: () => undefined };
  function emit(id: string, event: AdapterEvent) { let escaped: string | null = null; try { callback(id, event); } catch (error) { escaped = String(error); } return escaped; }
  function message(id = a.id, runtime: RuntimeIdentity = identity, key = '635-assistant'): string | null {
    return emit(id, { type: 'item.complete', itemKey: key, kind: 'assistant.message', data: { text: 'controlled native result' }, runtime });
  }
  function snapshot(escaped: string | null) {
    return { escaped, a: a.id, b: b.id, owner: store.nativeOwners.get(a.id), otherOwner: store.nativeOwners.get(b.id),
      aRuntime: manager.getRuntime(a.id) ? { identity: manager.getRuntime(a.id)!.identity, disposing: manager.getRuntime(a.id)!.disposing } : null,
      bRuntime: manager.getRuntime(b.id) ? { identity: manager.getRuntime(b.id)!.identity, disposing: manager.getRuntime(b.id)!.disposing } : null,
      command: store.journal.get(commandId), queue: store.journal.queue(a.id), events: store.allEvents(a.id), otherEvents: store.allEvents(b.id), disposed };
  }
  return { db, store, manager, adapter, a, b, commandId, identity, hooks, emit, message, snapshot,
    failRecord: (fn: typeof recordFailure) => { recordFailure = fn; },
    cleanup: async () => { recordFailure = undefined; manager.setHooks(hooks); await manager.disposeAll(); await new Promise(resolve => setImmediate(resolve)); db.close(); } };
}

it.each(['projection', 'hook-and-notice', 'recorder'] as const)('owned %s failure is contained; original input uncertain and another session still projects', async mode => {
  const f = await fixture(); const append = f.store.appendEvent.bind(f.store);
  try {
    if (mode === 'projection') f.store.appendEvent = ((input: Parameters<Store['appendEvent']>[0]) => {
      if (input.sessionId === f.a.id && input.kind === 'assistant.message') throw new Error('SECRET-PROJECTION-FAILURE');
      return append(input);
    }) as Store['appendEvent'];
    if (mode === 'hook-and-notice') f.manager.setHooks({ ...f.hooks, onEvent: event => {
      if (event.sessionId === f.a.id) throw new Error('SECRET-HOOK-FAILURE');
    }, onFeed: id => { if (id === f.a.id) throw new Error('SECRET-PUBLICATION-FAILURE'); } });
    if (mode === 'recorder') f.failRecord(id => id === f.a.id);
    const escaped = f.message();
    const otherEscaped = f.message(f.b.id, f.manager.getRuntime(f.b.id)!.identity, '635-other');
    const actual = f.snapshot(escaped); proof(`owned-${mode}`, { ...actual, otherEscaped });
    expect(escaped).toBeNull(); expect(otherEscaped).toBeNull();
    expect(actual.owner?.state).toBe('uncertain'); expect(actual.disposed).toContain(f.a.id);
    expect(actual.command?.state).toBe('uncertain');
    expect(actual.queue).toContainEqual(expect.objectContaining({ input: { text: 'original input kept' }, state: 'uncertain' }));
    expect(actual.events).toContainEqual(expect.objectContaining({ kind: 'user.message', data: expect.objectContaining({ text: 'original input kept' }) }));
    expect(actual.events).toContainEqual(expect.objectContaining({ kind: 'notice', data: expect.objectContaining({ nativeType: 'adapter-callback-failed' }) }));
    expect(JSON.stringify(actual.events)).not.toContain('SECRET-');
    expect(actual.bRuntime?.disposing).toBe(false); expect(actual.otherOwner?.state).toBe('active');
    expect(actual.otherEvents).toContainEqual(expect.objectContaining({ kind: 'assistant.message' }));
  } finally { f.store.appendEvent = append; await f.cleanup(); }
});

it.each(['generation', 'owner', 'host'] as const)('stale %s identity with recorder failure cannot fence the current runtime', async mode => {
  const f = await fixture();
  try {
    const stale: RuntimeIdentity = { ...f.identity, ...(mode === 'generation' ? { generation: f.identity.generation - 1 }
      : mode === 'owner' ? { ownerId: 'old-owner' } : { hostId: 'old-host' }) };
    f.failRecord((_id, event) => event.runtime === stale);
    const escaped = f.message(f.a.id, stale, `635-stale-${mode}`);
    f.failRecord(undefined);
    const actual = f.snapshot(escaped); proof(`stale-${mode}`, { ...actual, stale, current: f.identity });
    // Baseline callback can escape; the ownership assertion independently measures collateral isolation.
    expect(actual.disposed).not.toContain(f.a.id);
    expect(actual.owner?.state).toBe('active'); expect(actual.aRuntime?.disposing).toBe(false);
    expect(actual.command?.state).not.toBe('uncertain');
    expect(f.message(f.a.id, f.identity, '635-still-current')).toBeNull();
    expect(f.store.allEvents(f.a.id)).toContainEqual(expect.objectContaining({ itemKey: '635-still-current', kind: 'assistant.message' }));
  } finally { await f.cleanup(); }
});

it('real retired generation callback does not fence the resumed replacement when recording fails', async () => {
  const f = await fixture();
  try {
    const old = { ...f.manager.getRuntime(f.b.id)!.identity };
    await f.manager.dispose(f.b.id);
    await f.manager.slashCommands(f.b.id);
    const current = { ...f.manager.getRuntime(f.b.id)!.identity };
    const beforeDisposed = f.snapshot(null).disposed.length;
    f.failRecord((_id, event) => event.runtime === old);
    const escaped = f.message(f.b.id, old, '635-real-retired');
    f.failRecord(undefined);
    const actual = f.snapshot(escaped); proof('real-retired-generation', { ...actual, beforeDisposed, old, current });
    expect(current.generation).toBeGreaterThan(old.generation);
    expect(actual.disposed).toHaveLength(beforeDisposed); expect(actual.bRuntime?.disposing).toBe(false);
    expect(actual.otherOwner?.state).toBe('active');
  } finally { await f.cleanup(); }
});

it('stale host SQL recorder failure cannot fence the replacement runtime', async () => {
  const f = await fixture();
  try {
    const stale = { ...f.identity, hostId: 'retired-host' };
    f.failRecord((_id, event) => { if (event.runtime === stale) throw Object.assign(new Error('controlled SQL failure'), { code: 'SQLITE_BUSY' }); return false; });
    const escaped = f.message(f.a.id, stale, '635-stale-sql');
    f.failRecord(undefined);
    const actual = f.snapshot(escaped);
    expect(escaped).toBeNull(); expect(actual.disposed).not.toContain(f.a.id);
    expect(actual.owner?.state).toBe('active'); expect(actual.command?.state).not.toBe('uncertain');
    expect(f.message(f.a.id, f.identity, '635-still-current-sql')).toBeNull();
  } finally { await f.cleanup(); }
});
it.each(['error', 'non-error'] as const)('process fault %s reasons fence active runtimes without leaking diagnostics into public events', async mode => {
  const f = await fixture();
  try {
    const secret = 'fake-process-fault-secret'; f.store.nativeEvents.addSecret(secret);
    const reason = mode === 'error' ? new Error(secret) : Object.create(null);
    expect(() => f.manager.handleProcessFault('unhandledRejection', reason)).not.toThrow();
    const actual = f.snapshot(null);
    expect(actual.owner?.state).toBe('uncertain'); expect(actual.otherOwner?.state).toBe('uncertain');
    expect(actual.disposed).toContain(f.a.id); expect(actual.disposed).toContain(f.b.id);
    expect(JSON.stringify([...actual.events, ...actual.otherEvents])).not.toContain(secret);
    expect(actual.command?.state).not.toBe('completed');
  } finally { await f.cleanup(); }
});
