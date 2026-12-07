import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import type { AdapterEvent, AgentAdapter, NativeObservation } from '@webdcc/protocol';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';

it.each(['resolved', 'rejected', 'stalled'])('transport loss allows verified reconciliation after %s disposal and fences late output', async disposal => {
  const db = openDb(':memory:'); const store = new Store(db);
  const manager = new SessionManager(store, { idleDisposeMin: 0 });
  const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
  let emit!: (sessionId: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; };
  adapter.send = async () => undefined;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  let release!: () => void;
  const disposing = new Promise<void>(resolve => { release = resolve; });
  adapter.dispose = async () => { await disposing; if (disposal === 'rejected') throw new Error('transport already closed'); };
  manager.registerAdapter(adapter);
  try {
    const workspace = store.createWorkspace('recovery', '/tmp');
    const session = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const sent = await manager.send(session.id, { text: 'accepted' });
    const old = manager.getRuntime(session.id)!;
    store.nativeOwners.bindProcess(session.id, old.identity, child.pid!, '/tmp/fake-native-profile', '0.173.0');
    emit(session.id, { type: 'turn.start', nativeTurnId: 'native-turn', runtime: old.identity });
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    const observation: NativeObservation = {
      nativeId: old.nativeId, agent: 'codex', cwd: '/tmp', profilePath: '/tmp/fake-native-profile', version: '0.173.0',
      capturedAt: new Date().toISOString(), state: 'unknown', authority: 'history-only', releasePolicy: 'managed-process', notes: [],
      turns: [{ nativeTurnId: 'native-turn', status: 'completed', itemsComplete: true,
        startedAt: '2026-12-07T00:00:00Z', completedAt: '2026-12-07T00:01:00Z', clientCommandIds: [],
        items: [{ itemKey: 'answer', kind: 'assistant.message', data: { text: 'verified final', phase: 'final' } }] }],
    };
    adapter.observe = async () => observation;
    if (disposal === 'stalled') vi.useFakeTimers();
    emit(session.id, { type: 'transport.closed', reason: 'process-exited', activeWork: true, runtime: old.identity });
    expect(store.journal.queue(session.id).find(row => row.turnId === sent.turnId)?.state).toBe('uncertain');
    expect(manager.getRuntime(session.id)).toBe(old);
    await expect(manager.applyReconciliation(session.id, 'not-ready')).rejects.toThrow('托管实例尚未关闭');
    if (disposal === 'stalled') { await vi.advanceTimersByTimeAsync(5_000); vi.useRealTimers(); }
    else release();
    await expect.poll(() => manager.getRuntime(session.id)).toBeUndefined();
    expect(store.nativeOwners.get(session.id)?.state).toBe('uncertain');
    const preview = await manager.reconcile(session.id);
    expect(preview.reasons).toEqual([]);
    await manager.applyReconciliation(session.id, preview.revision);
    await manager.send(session.id, { text: 'next input' });
    const current = manager.getRuntime(session.id)!;
    expect(current.identity.generation).toBe(old.identity.generation + 1);
    release(); await new Promise<void>(resolve => setImmediate(resolve));
    emit(session.id, { type: 'item.complete', itemKey: 'late-old', kind: 'assistant.message', data: { text: 'stale' }, runtime: old.identity });
    expect(store.allEvents(session.id).some(event => event.itemKey === 'late-old')).toBe(false);
    expect(manager.getRuntime(session.id)).toBe(current);
  } finally { vi.useRealTimers(); release(); child.kill('SIGKILL'); adapter.dispose = async () => undefined; await manager.disposeAll(); db.close(); }
});
