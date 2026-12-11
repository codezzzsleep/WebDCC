import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import type { AdapterEvent, AgentId, EventData } from '@webdcc/protocol';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(agent: AgentId = 'codex') {
  const directory = mkdtempSync(join(tmpdir(), 'webdcc-wd004-'));
  const path = join(directory, 'restart.sqlite');
  let db = openDb(path); let store = new Store(db);
  const workspace = store.createWorkspace('legacy restart', directory);
  const session = store.createSession({ workspaceId: workspace.id, agent });
  store.updateSession(session.id, { nativeId: 'controlled-legacy-native' });
  const managers: SessionManager[] = [];
  cleanups.push(async () => {
    for (const manager of managers) await manager.disposeAll();
    db.close(); rmSync(directory, { recursive: true, force: true });
  });
  const start = (turnId: string) => store.appendEvent({ sessionId: session.id, turnId, itemKey: `start-${turnId}`, kind: 'turn.started', data: {} });
  const end = (turnId: string, status: EventData['turn.completed']['status'] = 'completed', late = false) =>
    store.appendEvent({ sessionId: session.id, turnId, itemKey: `end-${turnId}`, kind: 'turn.completed', data: { status }, ...(late ? { late: true } : {}) });
  const notice = (turnId: string) => store.appendEvent({ sessionId: session.id, turnId, itemKey: `turn-uncertain-${turnId}`, kind: 'notice', data: { level: 'warning', text: 'previous restart', nativeType: 'command-uncertain' } });
  return {
    session, start, end, notice, store: () => store,
    reopen() { db.close(); db = openDb(path); store = new Store(db); },
    recover() {
      const adapter = new FakeAdapter({ id: agent });
      const send = vi.spyOn(adapter, 'send').mockResolvedValue(undefined);
      const manager = new SessionManager(store, { idleDisposeMin: 0 });
      manager.registerAdapter(adapter); managers.push(manager);
      return { manager, send };
    },
  };
}

it.each<AgentId>(['codex', 'claude-code', 'dsh'])('%s unfinished legacy turn survives DB reopen and prevents native sends without a journal', async agent => {
  const f = fixture(agent); f.start('unfinished'); f.reopen();
  expect(f.store().journal.queue(f.session.id)).toEqual([]);
  const { manager, send } = f.recover();
  await expect(manager.send(f.session.id, { text: 'must not replay' })).rejects.toMatchObject({ code: 'uncertain', statusCode: 409 });
  expect(send).not.toHaveBeenCalled(); expect(f.store().getSession(f.session.id)?.status).toBe('error');
  expect(f.store().allEvents(f.session.id).filter(event => event.itemKey === 'turn-uncertain-unfinished')).toHaveLength(1);
});

it.each<EventData['turn.completed']['status']>(['completed', 'failed', 'interrupted'])('matching %s terminal allows a new send after DB reopen despite an old uncertain notice', async status => {
  const f = fixture(); f.start('finished'); f.notice('finished'); f.end('finished', status, true); f.reopen();
  const { manager, send } = f.recover();
  await expect(manager.send(f.session.id, { text: 'new input' })).resolves.toMatchObject({ queued: false });
  expect(send).toHaveBeenCalledTimes(1);
});

it('checks every unmatched turn, including autonomous turns and starts older than a completed latest turn', async () => {
  const f = fixture(); f.start('old-open'); f.start('finished'); f.end('finished');
  f.start('autonomous-open'); f.start('latest-finished'); f.end('latest-finished'); f.reopen();
  const { manager, send } = f.recover();
  await expect(manager.send(f.session.id, { text: 'blocked' })).rejects.toMatchObject({ code: 'uncertain' });
  expect(send).not.toHaveBeenCalled();
  expect(f.store().allEvents(f.session.id).filter(event => event.kind === 'notice').map(event => event.turnId).sort()).toEqual(['autonomous-open', 'old-open']);
});

it('a terminal from an older turn cannot settle the current unmatched turn', async () => {
  const f = fixture(); f.start('old'); f.end('old'); f.start('current'); f.notice('current'); f.reopen();
  const { manager, send } = f.recover();
  await expect(manager.send(f.session.id, { text: 'blocked' })).rejects.toMatchObject({ code: 'uncertain' });
  expect(send).not.toHaveBeenCalled();
  f.recover();
  expect(f.store().allEvents(f.session.id).filter(event => event.itemKey === 'turn-uncertain-current')).toHaveLength(1);
});

it('repeated restart adds only one uncertainty notice and keeps the original turn unresolved', async () => {
  const f = fixture(); f.start('open'); f.reopen();
  const first = f.recover(); await first.manager.disposeAll(); f.reopen();
  const second = f.recover();
  await expect(second.manager.send(f.session.id, { text: 'still blocked' })).rejects.toMatchObject({ code: 'uncertain' });
  expect(first.send).not.toHaveBeenCalled(); expect(second.send).not.toHaveBeenCalled();
  expect(f.store().allEvents(f.session.id).filter(event => event.itemKey === 'turn-uncertain-open')).toHaveLength(1);
});

it('a stale generation terminal cannot hide the current unfinished turn from restart recovery', async () => {
  const db = openDb(':memory:'); const store = new Store(db);
  const manager = new SessionManager(store, { idleDisposeMin: 0 });
  const adapter = new FakeAdapter({ id: 'codex' });
  let emit!: (sessionId: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; }; adapter.send = async () => undefined;
  manager.registerAdapter(adapter);
  try {
    const workspace = store.createWorkspace('stale boundary', '/tmp');
    const session = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const old = manager.getRuntime(session.id)!.identity;
    await manager.dispose(session.id);
    const sent = await manager.send(session.id, { text: 'current input' });
    expect(manager.getRuntime(session.id)!.identity.generation).toBe(old.generation + 1);
    emit(session.id, { type: 'item.complete', itemKey: 'stale-terminal', turnId: sent.turnId,
      kind: 'turn.completed', data: { status: 'completed' }, runtime: old });
    expect(store.hasEvent(session.id, { kind: 'turn.completed', turnId: sent.turnId })).toBe(false);
    expect(store.unfinishedTurnIds(session.id)).toEqual([sent.turnId]);
    expect(store.nativeEvents.list(session.id).some(row => row.disposition === 'stale-generation')).toBe(true);
  } finally { await manager.disposeAll(); db.close(); }
});
