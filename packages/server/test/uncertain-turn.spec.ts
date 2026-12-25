import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import type { AdapterEvent, AgentAdapter, AgentId, FeedPatch } from '@webdcc/protocol';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';

async function lifecycleFixture(idleDisposeMin = 0) {
  const db = openDb(':memory:');
  const store = new Store(db);
  const workspace = store.createWorkspace('Lifecycle', tmpdir());
  const provider = { id: 'target', name: 'Target', baseUrl: 'https://example.invalid', protocols: ['openai-responses'] };
  const manager = new SessionManager(store, { idleDisposeMin, resolveProvider: id => id === provider.id ? provider : null });
  const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
  let emit!: (id: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; };
  adapter.send = vi.fn(async id => { emit(id, { type: 'turn.start', nativeTurnId: 'native-turn' }); });
  manager.registerAdapter(adapter);
  const create = () => manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
  const session = await create();
  const feed: { patch: FeedPatch; seq: number }[] = [];
  const onStatus = vi.fn();
  manager.setHooks({ onFeed: (_id, patch, seq) => feed.push({ patch, seq }), onStatus, onEvent: vi.fn(), onUpdate: vi.fn(), onDelta: vi.fn() });
  return { manager, adapter, store, create, session, feed, onStatus, provider,
    emit: (event: AdapterEvent) => emit(session.id, event),
    close: async () => { try { await manager.disposeAll(); } finally { db.close(); } } };
}

it('shares one disposal promise per generation and admits a later generation only after verified close', async () => {
  const ctx = await lifecycleFixture();
  const { manager, session, adapter, store } = ctx;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const close = vi.spyOn(adapter, 'dispose').mockImplementationOnce(() => gate);
  try {
    const first = manager.getRuntime(session.id)!;
    const pending = manager.dispose(session.id);
    expect(manager.dispose(session.id)).toBe(pending);
    expect(close).toHaveBeenCalledTimes(1);
    expect(store.nativeOwners.get(session.id)?.state).toBe('closing');
    release(); await pending;
    expect(manager.getRuntime(session.id)).toBeUndefined();
    expect(store.nativeOwners.get(session.id)?.state).toBe('released');
    adapter.nativeState = () => ({});
    await manager.connectNativeControls(session.id, { commandId: 'reconnect', action: { type: 'connect' } });
    expect(manager.getRuntime(session.id)!.identity.generation).toBeGreaterThan(first.identity.generation);
    await manager.dispose(session.id);
    expect(close).toHaveBeenCalledTimes(2);
  } finally { release(); await ctx.close(); }
});

it.each(['explicit', 'transport'])('commits a confirmed completion exactly once on %s disposal without draining or restarting recovery', async mode => {
  const ctx = await lifecycleFixture();
  const { manager, session, adapter, store, feed, onStatus } = ctx;
  const terminal = vi.spyOn(manager.watchdog, 'terminal');
  const close = vi.spyOn(adapter, 'dispose');
  try {
    const sessionId = session.id;
    store.journal.claim({ op: 'send', text: 'first', sessionId, clientCommandId: 'first' });
    const sent = await manager.send(sessionId, { text: 'first' }, 'first');
    const receipt = { ok: true, value: sent };
    store.journal.state('first', 'native-accepted', receipt);
    await manager.send(sessionId, { text: 'second', delivery: 'queue' }, 'second');
    ctx.emit({ type: 'turn.end', nativeTurnId: 'native-turn', status: 'completed' });
    const runtime = manager.getRuntime(sessionId)!;
    expect(runtime.finishAction).not.toBeNull();
    if (mode === 'transport') ctx.emit({ type: 'transport.closed', activeWork: false, reason: 'normal exit' });
    await manager.dispose(sessionId);
    expect(runtime.finishTimer).toBeNull();
    expect(runtime.finishAction).toBeNull();
    expect(store.journal.get('first')).toMatchObject({ state: 'completed', result: receipt });
    expect(store.journal.queue(sessionId)).toMatchObject([{ commandId: 'second', state: 'queued' }]);
    expect(store.allEvents(sessionId).filter(event => event.kind === 'turn.completed')).toMatchObject([{ turnId: sent.turnId, data: { status: 'completed' } }]);
    expect(store.allEvents(sessionId).some(event => event.itemKey.startsWith('runtime-unobserved-'))).toBe(false);
    expect(store.nativeOwners.get(sessionId)).toMatchObject({ state: 'released', activeNativeTurnId: null });
    expect(adapter.send).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(terminal).not.toHaveBeenCalled();
    expect(feed.flatMap(({ patch }) => patch.status ?? [])).toEqual(['running', 'idle']);
    expect(onStatus.mock.calls).toEqual([[sessionId, 'running'], [sessionId, 'idle']]);
  } finally { await ctx.close(); }
});

it('keeps an unfinished turn uncertain and shares a failed close without leaving a live runtime', async () => {
  const ctx = await lifecycleFixture();
  const { manager, session, adapter, store } = ctx;
  const error = new Error('native close not verified');
  const close = vi.spyOn(adapter, 'dispose').mockRejectedValueOnce(error);
  try {
    await manager.send(session.id, { text: 'unfinished' }, 'unfinished');
    const results = await Promise.allSettled([manager.dispose(session.id), manager.dispose(session.id)]);
    expect(results).toEqual(Array(2).fill({ status: 'rejected', reason: error }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.getRuntime(session.id)).toBeUndefined();
    expect(store.getSession(session.id)?.status).toBe('error');
    expect(store.nativeOwners.get(session.id)?.state).toBe('uncertain');
    expect(store.journal.queue(session.id)).toMatchObject([{ state: 'uncertain' }]);
    expect(store.allEvents(session.id).some(event => event.kind === 'turn.completed')).toBe(false);
    await expect(manager.send(session.id, { text: 'blind retry' })).rejects.toMatchObject({ code: 'uncertain' });
  } finally { await ctx.close(); }
});

it('contains an idle close rejection at its own session', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const ctx = await lifecycleFixture(1);
  const { manager, session, adapter, store } = ctx;
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const other = await ctx.create();
    const release = manager.holdNativeActivity(other.id);
    const close = vi.spyOn(adapter, 'dispose').mockRejectedValueOnce(new Error('idle close failed'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(manager.getRuntime(session.id)).toBeUndefined();
    expect(store.nativeOwners.get(session.id)?.state).toBe('uncertain');
    expect(store.getSession(session.id)?.status).toBe('error');
    expect(log).toHaveBeenCalled();
    expect(manager.getRuntime(other.id)?.disposing).toBe(false);
    expect(store.nativeOwners.get(other.id)?.state).toBe('active');
    release();
  } finally { log.mockRestore(); vi.useRealTimers(); await ctx.close(); }
});

it('publishes the committed provider switch before Codex disposal can advance the feed cursor', async () => {
  const ctx = await lifecycleFixture();
  const { manager, session, adapter, store, provider, feed } = ctx;
  try {
    store.createProvider({ ...provider, models: ['next'], secretRef: '', codexCatalogPath: null });
    adapter.nativeState = () => ({ turnActive: false });
    adapter.switchProvider = async () => ({ nativeId: 'next-native', sourceNativeId: session.nativeId!, model: 'next' });
    const { revision } = await manager.nativeControls(session.id);
    const before = store.maxFeedSeq();
    adapter.dispose = async () => { await manager.rename(session.id, 'during disposal'); };
    await manager.switchProvider(session.id, { commandId: 'switch-provider', revision,
      action: { type: 'provider-switch', providerId: provider.id, model: 'next', sourceNativeId: session.nativeId } });
    expect(feed).toMatchObject([
      { seq: before + 1, patch: { providerId: provider.id, nativeId: 'next-native', model: 'next' } },
      { seq: before + 2, patch: { title: 'during disposal' } },
    ]);
  } finally { await ctx.close(); }
});

it.each(['codex', 'claude-code', 'dsh'] as AgentId[])('%s current unknown send retains native observation until its own terminal', async agent => {
  const ctx = await createTestApp(); const adapter = new FakeAdapter({ id: agent }); let emit!: (id: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; }; let sends = 0;
  adapter.send = async id => { sends++; emit(id, { type: 'turn.start', nativeTurnId: 'native-current' });
    emit(id, { type: 'item.start', itemKey: 'answer', kind: 'assistant.message', data: { text: 'streaming' }, nativeTurnId: 'native-current' });
    throw new Error('native send outcome unknown'); };
  ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const command = { op: 'send', clientCommandId: 'unknown-send', sessionId, text: ' original\r\n' };
    const response = await ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command } });
    const turnId = ctx.store.journal.get(command.clientCommandId)!.turnId!; const runtime = ctx.manager.getRuntime(sessionId)!;
    const directory = process.env['WDCC_UNCERTAIN_TURN_EVIDENCE_DIR'];
    if (directory !== undefined) await writeFile(join(directory, `${agent}.json`), JSON.stringify({ agent, command, response: response.json(), turnId,
      runtime: { turnId: runtime.turnId, status: runtime.status, hot: [...runtime.hot.values()] }, owner: ctx.store.nativeOwners.get(sessionId),
      record: ctx.store.journal.get(command.clientCommandId), queue: ctx.store.journal.queue(sessionId), events: ctx.store.allEvents(sessionId) }, null, 2));
    expect(response.json()).toMatchObject({ ok: false, code: 'uncertain' });
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'turn.completed')).toBe(false);
    expect(runtime.turnId).toBe(turnId); expect(runtime.status).toBe('running');
    expect([...runtime.hot.values()]).toHaveLength(1);
    expect(ctx.store.nativeOwners.get(sessionId)).toMatchObject({ state: 'active', activeNativeTurnId: 'native-current' });
    expect((await ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command } })).json()).toMatchObject({ ok: false, code: 'uncertain' });
    ctx.store.journal.enqueue('queued-after-unknown', sessionId, 'queued-turn', { text: 'next', delivery: 'queue' });
    expect(ctx.store.journal.next(sessionId)).toBeUndefined(); expect(sends).toBe(1);
    emit(sessionId, { type: 'turn.end', nativeTurnId: 'unrelated-native', status: 'failed' });
    expect(runtime.turnId).toBe(turnId);
    emit(sessionId, { type: 'item.delta', itemKey: 'answer', field: 'text', append: ' after lost response', nativeTurnId: 'native-current' });
    expect([...runtime.hot.values()][0]?.data).toMatchObject({ text: 'streaming after lost response' });
    // Keep the later queued input blocked on preparation, while proving that
    // the current native terminal itself releases the uncertain admission.
    ctx.store.journal.preparationError('queued-turn', 'controlled pause');
    emit(sessionId, { type: 'item.complete', itemKey: 'answer', kind: 'assistant.message', data: { text: 'streaming after lost response', phase: 'final' }, nativeTurnId: 'native-current' });
    emit(sessionId, { type: 'turn.end', nativeTurnId: 'native-current', status: 'completed' });
    await expect.poll(() => ctx.store.journal.get(command.clientCommandId)?.state, { timeout: 5000 }).toBe('completed');
    expect(ctx.store.allEvents(sessionId).filter(event => event.kind === 'turn.completed')).toHaveLength(1);
    expect(runtime.turnId).toBeNull(); expect(sends).toBe(1);
  } finally { await ctx.close(); }
});

it('SIGKILL and database reopen retain the unknown command, native identity and unfinished source turn', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wdcc-uncertain-send-crash-'));
  const child = fork(join(import.meta.dirname, 'fixtures/uncertain-send-crash.ts'), [directory], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let db: ReturnType<typeof openDb> | undefined; let manager: SessionManager | undefined;
  try {
    const [value] = await once(child, 'message'); const before = value as { sessionId: string; turnId: string; nativeRequestId: string; owner: { generation: number } };
    const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit;
    db = openDb(join(directory, 'state.db')); const store = new Store(db); manager = new SessionManager(store, { idleDisposeMin: 0 });
    manager.registerAdapter(new FakeAdapter({ id: 'codex' }));
    const evidence = process.env['WDCC_UNCERTAIN_TURN_EVIDENCE_DIR'];
    if (evidence !== undefined) await writeFile(join(evidence, 'crash-reopen.json'), JSON.stringify({ signal: child.signalCode, processExited: child.exitCode !== null || child.signalCode !== null,
      before, owner: store.nativeOwners.get(before.sessionId), command: store.journal.get('crash-command'), queue: store.journal.queue(before.sessionId),
      nativeRequestId: store.journal.nativeRequestId(before.turnId), events: store.allEvents(before.sessionId) }, null, 2));
    expect(store.journal.get('crash-command')).toMatchObject({ state: 'uncertain', turnId: before.turnId });
    expect(store.journal.nativeRequestId(before.turnId)).toBe(before.nativeRequestId);
    expect(store.nativeOwners.get(before.sessionId)).toMatchObject({ state: 'uncertain', generation: before.owner.generation, activeNativeTurnId: 'native-uncertain' });
    expect(store.allEvents(before.sessionId).some(event => event.kind === 'turn.completed')).toBe(false);
    expect(store.allEvents(before.sessionId).find(event => event.kind === 'user.message')?.data).toMatchObject({ text: 'kept original' });
    await expect(manager.send(before.sessionId, { text: 'blind restart' })).rejects.toMatchObject({ statusCode: 409 });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await manager?.disposeAll(); db?.close(); await rm(directory, { recursive: true, force: true }); }
});

it('a current unknown failure preserves completed admission rows and their original receipt', async () => {
  const ctx = await createTestApp(); const adapter = new FakeAdapter({ id: 'codex' }); let emit!: (id: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; };
  adapter.send = async id => {
    emit(id, { type: 'turn.start', nativeTurnId: 'native' });
    const turnId = ctx.store.journal.get('confirmed-input')!.turnId!;
    ctx.store.journal.inputState(turnId, 'completed');
    ctx.store.journal.state('confirmed-input', 'completed', { ok: true, value: { confirmed: true } });
    throw new Error('lost RPC after confirmed admission');
  };
  ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.journal.claim({ op: 'send', sessionId, text: 'original', clientCommandId: 'confirmed-input' });
    await expect(ctx.manager.send(sessionId, { text: 'original' }, 'confirmed-input')).rejects.toThrow('lost RPC');
    expect(ctx.store.journal.get('confirmed-input')).toMatchObject({ state: 'completed', result: { ok: true, value: { confirmed: true } } });
    expect(ctx.store.journal.queue(sessionId)).toEqual([]);
    expect(ctx.manager.getRuntime(sessionId)?.turnId).toBe(ctx.store.journal.get('confirmed-input')?.turnId);
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'turn.completed')).toBe(false);
  } finally { await ctx.close(); }
});

it('a confirmed native end pending its settle timer cannot be replaced by an unknown RPC failure', async () => {
  const ctx = await createTestApp(); const adapter = new FakeAdapter({ id: 'codex' }); let emit!: (id: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; };
  adapter.send = async id => { emit(id, { type: 'turn.start', nativeTurnId: 'native' }); emit(id, { type: 'turn.end', nativeTurnId: 'native', status: 'completed' }); throw new Error('lost response after native end'); };
  ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    await expect(ctx.manager.send(sessionId, { text: 'original' })).rejects.toThrow('lost response');
    expect(ctx.store.allEvents(sessionId).filter(event => event.kind === 'turn.completed')).toHaveLength(0);
    await expect.poll(() => ctx.store.allEvents(sessionId).find(event => event.kind === 'turn.completed')?.data, { timeout: 5000 }).toMatchObject({ status: 'completed' });
  } finally { await ctx.close(); }
});

it('an unknown send without any observed native turn closes only the unbound observation and remains uncertain', async () => {
  const ctx = await createTestApp(); const adapter = new FakeAdapter({ id: 'codex' }); let closes = 0;
  adapter.send = async () => { throw new Error('no native identity received'); }; adapter.dispose = async () => { closes++; };
  ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    await expect(ctx.manager.send(sessionId, { text: 'original' }, 'unbound')).rejects.toThrow('no native identity');
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'turn.completed')).toBe(false);
    expect(ctx.store.journal.queue(sessionId)[0]?.state).toBe('uncertain');
    expect(ctx.store.journal.nativeRequestId(ctx.store.journal.queue(sessionId)[0]!.turnId)).toBeTruthy();
    expect(ctx.manager.getRuntime(sessionId)).toBeUndefined(); expect(closes).toBe(1);
    await expect(ctx.manager.send(sessionId, { text: 'blind retry' })).rejects.toMatchObject({ statusCode: 409 });
  } finally { await ctx.close(); }
});

it('unconfirmed closure of an unbound turn preserves the original unknown input error and records cleanup failure', async () => {
  const ctx = await createTestApp(); const adapter = new FakeAdapter({ id: 'codex' });
  const original = new Error('original unknown send');
  adapter.send = async () => { throw original; }; adapter.dispose = async () => { throw new Error('native close unconfirmed'); };
  ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    await expect(ctx.manager.send(sessionId, { text: 'original' }, 'unconfirmed-close')).rejects.toBe(original);
    expect(ctx.store.journal.queue(sessionId)[0]?.state).toBe('uncertain');
    expect(ctx.store.nativeOwners.get(sessionId)?.state).toBe('uncertain');
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'turn.completed')).toBe(false);
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'notice' && (event.data as { nativeType?: string }).nativeType === 'uncertain-input-close-failed')).toBe(true);
  } finally { adapter.dispose = async () => undefined; await ctx.close(); }
});
