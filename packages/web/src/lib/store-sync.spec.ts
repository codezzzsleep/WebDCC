import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoredEvent } from '@webdcc/protocol';
import type { SyncConnectionOptions } from './connection.js';

const mocks = vi.hoisted(() => ({
  options: [] as SyncConnectionOptions[], events: vi.fn(), detail: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(),
  getEvents: vi.fn(), getMeta: vi.fn(), putEvents: vi.fn(), putOutbox: vi.fn(), getOutbox: vi.fn(), deleteOutbox: vi.fn(),
  send: vi.fn(), command: vi.fn(), queue: vi.fn(), pendingApprovals: vi.fn(), start: vi.fn(),
}));
vi.mock('./connection.js', () => ({ SyncConnection: class {
  constructor(options: SyncConnectionOptions) { mocks.options.push(options); }
  subscribe = mocks.subscribe;
  unsubscribe = mocks.unsubscribe;
  sendCommand = mocks.send;
  start = mocks.start;
} }));
vi.mock('./api.js', () => ({ api: { command: mocks.command, queue: mocks.queue, session: mocks.detail, events: mocks.events, pendingApprovals: mocks.pendingApprovals } }));
vi.mock('./db.js', () => ({ cache: {
  getEvents: mocks.getEvents, getMeta: mocks.getMeta, putSession: vi.fn().mockResolvedValue(undefined), putEvents: mocks.putEvents,
  setMeta: vi.fn(async () => undefined), putOutbox: mocks.putOutbox, getOutbox: mocks.getOutbox, deleteOutbox: mocks.deleteOutbox,
  resetSessionEvents: vi.fn(async () => undefined), resetFeed: vi.fn(async () => undefined),
  getFeedCheckpoint: vi.fn(async () => ({ sessions: [] })),
} }));
import { AppStore } from './store.js';
beforeEach(() => {
  mocks.options.length = 0; mocks.start.mockClear(); mocks.send.mockReset(); mocks.command.mockReset();
  mocks.queue.mockReset().mockResolvedValue({ inputs: [], revision: 0 });
  mocks.pendingApprovals.mockReset().mockResolvedValue({ sessionId: 's', events: [], throughSeq: 0 });
  mocks.putOutbox.mockReset().mockResolvedValue(undefined); mocks.getOutbox.mockReset().mockResolvedValue([]);
  mocks.deleteOutbox.mockReset().mockResolvedValue(undefined);
  mocks.events.mockReset(); mocks.detail.mockReset().mockResolvedValue({ id: 's', lastSeq: 7 });
  mocks.getEvents.mockReset().mockResolvedValue([]); mocks.getMeta.mockReset().mockResolvedValue(undefined);
  mocks.putEvents.mockReset().mockResolvedValue(undefined); mocks.subscribe.mockClear(); mocks.unsubscribe.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const event = (seq: number): StoredEvent => ({ sessionId: 's', seq, turnId: 't', itemKey: `item-${seq}`, kind: 'assistant.message', data: { text: 'text' }, at: new Date(0).toISOString() });

it('NP-05 does not advance past failed history and retries on a second open; later out-of-order events retain gaps', async () => {
  vi.useFakeTimers();
  const store = new AppStore();
  mocks.events.mockRejectedValueOnce(new Error('history failed')).mockResolvedValueOnce({ events: [event(6), event(7)], hasMore: true });
  await store.ensureSession('s');
  expect(mocks.subscribe).toHaveBeenLastCalledWith('s', 0);
  expect(mocks.options.at(-1)?.getSubscriptions()).toEqual([{ sessionId: 's', afterSeq: 0 }]);
  await store.ensureSession('s');
  expect(mocks.events).toHaveBeenCalledTimes(2);
  expect(mocks.subscribe).toHaveBeenLastCalledWith('s', 7);
  store.applyEvent(event(9));
  expect(mocks.options.at(-1)?.getSubscriptions()).toEqual([{ sessionId: 's', afterSeq: 7 }]);
  store.applyEvent(event(8));
  expect(mocks.options.at(-1)?.getSubscriptions()).toEqual([{ sessionId: 's', afterSeq: 7 }]);
  await vi.advanceTimersByTimeAsync(100);
  expect(mocks.options.at(-1)?.getSubscriptions()).toEqual([{ sessionId: 's', afterSeq: 9 }]);
});

it('NP-05 an empty authoritative snapshot clears previously live items', () => {
  const store = new AppStore();
  const options = mocks.options.at(-1);
  options?.onMessage({ op: 'snapshot', sessionId: 's', items: [{ itemKey: 'live', kind: 'reasoning', data: { text: 'old' } }] });
  expect(store.getHot('s')).toHaveLength(1);
  options?.onMessage({ op: 'snapshot', sessionId: 's', items: [] });
  expect(store.getHot('s')).toEqual([]);
});

it('NP-05 a partial cached history reads the newest bounded page before subscribing, and a cache failure cannot advance its cursor', async () => {
  const store = new AppStore();
  mocks.getEvents.mockResolvedValueOnce([event(1), event(2)]);
  mocks.detail.mockResolvedValueOnce({ id: 's', lastSeq: 10000 });
  const recent = Array.from({ length: 200 }, (_, index) => event(9801 + index));
  mocks.events.mockResolvedValueOnce({ events: recent, hasMore: true });
  await store.ensureSession('s');
  expect(mocks.events).toHaveBeenCalledWith('s', { before: 10001, limit: 200 }, expect.any(AbortSignal));
  expect(mocks.putEvents).toHaveBeenCalledWith(recent, { sessionId: 's', from: 9801, to: 10000 });
  expect(mocks.subscribe).toHaveBeenLastCalledWith('s', 10000);
  const failed = new AppStore();
  mocks.detail.mockResolvedValueOnce({ id: 's', lastSeq: 10000 });
  mocks.events.mockResolvedValueOnce({ events: recent, hasMore: true }); mocks.putEvents.mockRejectedValueOnce(new Error('IndexedDB unavailable'));
  await failed.ensureSession('s');
  expect(mocks.subscribe).toHaveBeenLastCalledWith('s', 0);
});

it('aborts and fences a delayed hydration after switching away from its session', async () => {
  const store = new AppStore();
  let signal: AbortSignal | undefined;
  let finish!: (value: { id: string; lastSeq: number }) => void;
  mocks.detail.mockImplementationOnce((_id: string, requestSignal: AbortSignal) => {
    signal = requestSignal;
    return new Promise(resolve => { finish = resolve; });
  });
  const loading = store.ensureSession('s');
  for (let tick = 0; tick < 10 && signal === undefined; tick++) await Promise.resolve();
  expect(signal).toBeDefined();
  store.setCurrentSession('another');
  expect(signal!.aborted).toBe(true);
  finish({ id: 's', lastSeq: 0 });
  await loading;
  expect(store.getSession('s')).toBeUndefined();
  expect(mocks.subscribe).not.toHaveBeenCalled();
});

it('NP-45 opening the list never subscribes cached or newly created background histories; switching removes old subscriptions', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  for (let i = 0; i < 100; i++) connection.onMessage({ op: 'feed', feedSeq: i + 1, sessionId: `background-${i}`, patch: { created: true, agent: 'codex', workspaceId: 'workspace', status: 'running' } });
  expect(connection.getSubscriptions()).toEqual([]); expect(mocks.subscribe).not.toHaveBeenCalled();
  connection.onMessage({ op: 'feed', feedSeq: 101, sessionId: 'background-0', patch: { status: 'idle' } });
  expect(store.unreadTotal()).toBe(1);
  mocks.events.mockResolvedValueOnce({ events: [event(6), event(7)], hasMore: true });
  await store.ensureSession('s');
  expect(connection.getSubscriptions()).toEqual([{ sessionId: 's', afterSeq: 7 }]);
  store.setCurrentSession('another');
  expect(mocks.unsubscribe).toHaveBeenCalledWith('s'); expect(connection.getSubscriptions()).toEqual([]);
});

it('NP-05 a delayed session detail cannot overwrite a newer live permission update', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  mocks.detail.mockImplementationOnce(async () => {
    connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: 's', patch: { permissions: { requested: 'workspace', effective: 'workspace', phase: 'observed', revision: 9 } } });
    return { id: 's', lastSeq: 7, permissions: { requested: null, effective: null, phase: 'unknown', revision: 1 } };
  });
  mocks.events.mockResolvedValueOnce({ events: [event(6), event(7)], hasMore: true });
  await store.ensureSession('s');
  expect(store.getSession('s')?.permissions?.revision).toBe(9);
});

it('NP-05 a transactionally cached recent window resumes at its verified end without replaying all older events', async () => {
  const store = new AppStore();
  mocks.getEvents.mockResolvedValueOnce(Array.from({ length: 200 }, (_, index) => event(9801 + index)));
  mocks.getMeta.mockResolvedValueOnce({ from: 9801, to: 10000 }); mocks.detail.mockResolvedValueOnce({ id: 's', lastSeq: 10000 });
  await store.ensureSession('s');
  expect(mocks.events).not.toHaveBeenCalled(); expect(mocks.subscribe).toHaveBeenLastCalledWith('s', 10000);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const parts = (text: string) => ({ version: 1 as const, parts: [{ type: 'text' as const, text }] });
const approval: StoredEvent = { ...event(1), kind: 'approval.request', turnId: null,
  data: { approvalId: 'a', title: 'Approve', detail: '', options: [] } };

it('replaces an aborted hydration immediately and its stale finally cannot remove the replacement', async () => {
  const store = new AppStore();
  const first = deferred<unknown>(), second = deferred<unknown>();
  mocks.getEvents.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  mocks.detail.mockResolvedValue({ id: 's', lastSeq: 0 });
  const old = store.ensureSession('s');
  store.setCurrentSession('away'); store.setCurrentSession('s');
  const fresh = store.ensureSession('s');
  expect(fresh).not.toBe(old);
  expect(mocks.getEvents).toHaveBeenCalledTimes(2);
  first.resolve([event(10)]); await old;
  expect(store.ensureSession('s')).toBe(fresh);
  second.resolve([]); await fresh;
  expect(store.getEvents('s')).toEqual([]);
  expect(mocks.subscribe).toHaveBeenCalledOnce();
});

it('requires a fresh snapshot before replaying an approval admitted across unsubscribe and reopen', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  connection.onState('online', 0);
  mocks.getEvents.mockResolvedValue([approval]); mocks.detail.mockResolvedValue({ id: 's', lastSeq: 1 });
  await store.ensureSession('s');
  const snapshot = () => connection.onMessage({ op: 'snapshot', sessionId: 's', items: [], throughSeq: 1 });
  snapshot();
  const write = deferred<void>();
  mocks.putOutbox.mockReturnValueOnce(write.promise);
  store.approve('s', 'a', 'yes');
  store.setCurrentSession('away'); snapshot();
  connection.onMessage({ op: 'event', event: event(9) });
  connection.onMessage({ op: 'update', sessionId: 's', turnId: 't', itemKey: 'late', data: { started: true, kind: 'reasoning', data: { text: 'old' } } });
  expect(store.getHot('s')).toEqual([]);
  expect(store.maxSeq('s')).toBe(1);
  store.setCurrentSession('s'); await store.ensureSession('s');
  write.resolve(); await write.promise;
  expect(store.isSessionSynced('s')).toBe(false);
  expect(mocks.send).not.toHaveBeenCalled();
  snapshot(); snapshot();
  expect(mocks.send).toHaveBeenCalledOnce();
});

it('shares a single durable admission and rejects a conflicting or mutated payload', async () => {
  const store = new AppStore();
  const write = deferred<void>(); mocks.putOutbox.mockReturnValueOnce(write.promise);
  const original = parts('one');
  const first = store.sendStructuredMessage('s', 'one', original, 'send', undefined, 'cmd');
  original.parts[0]!.text = 'changed';
  const second = store.sendStructuredMessage('s', 'one', parts('one'), 'send', undefined, 'cmd');
  await expect(store.sendStructuredMessage('s', 'changed', original, 'send', undefined, 'cmd')).rejects.toThrow('内容已变化');
  expect(mocks.putOutbox).toHaveBeenCalledOnce();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(store.getPending('s')).toHaveLength(1);
  write.resolve();
  expect(await Promise.all([first, second])).toEqual([{ commandId: 'cmd' }, { commandId: 'cmd' }]);
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(mocks.send.mock.calls[0]![0].contentParts).toEqual(parts('one'));
});

it.each(['uncertain', 'success'] as const)('failed %s ACK writes leave a durable non-replayable row after reload', async outcome => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  const warning = vi.fn();
  vi.stubGlobal('console', { ...console, warn: warning });
  connection.onState('online', 0);
  await store.sendStructuredMessage('s', 'one', parts('one'), 'send', undefined, 'cmd');
  const durable = structuredClone(mocks.putOutbox.mock.calls[0]![0]);
  mocks.putOutbox.mockRejectedValueOnce(new Error('full'));
  mocks.deleteOutbox.mockRejectedValueOnce(new Error('full'));
  connection.onMessage({ op: 'ack', clientCommandId: 'cmd', result: outcome === 'uncertain' ?
    { ok: false, code: 'uncertain', error: 'unknown' } : { ok: true, value: {} } });
  connection.onOpen?.();
  await Promise.resolve(); await Promise.resolve();
  expect(warning).toHaveBeenCalledOnce();
  expect(store.getPending('s')[0]?.error).toContain('回执');
  await expect(store.sendStructuredMessage('s', 'one', parts('one'), 'send', undefined, 'cmd')).rejects.toThrow('核对');
  mocks.getOutbox.mockResolvedValue([durable]);
  const restored = new AppStore(); const next = mocks.options.at(-1)!;
  await restored.restoreOutbox(); next.onState('online', 0); next.onOpen?.();
  expect(restored.getPending('s')[0]?.status).toBe('uncertain');
  expect(mocks.send).toHaveBeenCalledOnce();
});

it('refreshes memoized completed turns when the agent identity returns after a feed reset', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  mocks.getEvents.mockResolvedValue([event(1), { ...event(2), kind: 'turn.completed',
    data: { status: 'completed', durationMs: 1, answerItemKeys: ['item-1'] } }]);
  mocks.detail.mockResolvedValue({ id: 's', agent: 'antigravity', lastSeq: 2 });
  store.setCurrentSession('s');
  await store.ensureSession('s');
  connection.onMessage({ op: 'feed-reset', epoch: 'new' });
  expect(store.getSession('s')).toBeUndefined();
  const unknown = store.getTurns('s')[0]!;
  expect(unknown.completed).toBeDefined();
  await vi.waitFor(() => expect(store.getSession('s')?.agent).toBe('antigravity'));
  const hydrated = store.getTurns('s')[0]!;
  expect(hydrated).not.toBe(unknown);
  connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: 's', patch: { status: 'idle' } });
  expect(store.getTurns('s')[0]).toBe(hydrated);
});

it('replays a pending Stop after reload with its original command, turn and expiry, then keeps the rejection', async () => {
  const store = new AppStore();
  mocks.options.at(-1)!.onState('online', 0);
  store.interrupt('s', 'first');
  await Promise.resolve();
  const stop = mocks.send.mock.calls[0]![0];
  expect(stop).toMatchObject({ op: 'interrupt', expectedTurnId: 'first', createdAt: expect.any(Number) });
  const row = structuredClone(mocks.putOutbox.mock.calls[0]![0]);
  expect(row).toMatchObject({ command: stop, dispatchAttempted: true, status: 'pending' });

  mocks.getOutbox.mockResolvedValue([row]);
  mocks.send.mockClear();
  const restored = new AppStore(); const connection = mocks.options.at(-1)!;
  await restored.restoreOutbox();
  expect(mocks.send).not.toHaveBeenCalled();
  connection.onState('online', 0); connection.onOpen?.();
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith(stop);
  const error = '要停止的轮次已结束或已切换';
  connection.onMessage({ op: 'ack', clientCommandId: stop.clientCommandId, result: { ok: false, code: 'conflict', error } });
  expect(restored.interruptError('s')).toBe(error);
  expect(mocks.putOutbox).toHaveBeenLastCalledWith(expect.objectContaining({ command: stop, status: 'failed', error }));
  connection.onOpen?.();
  expect(mocks.send).toHaveBeenCalledOnce();
});

it('restores an attempted secret answer as a re-entry prompt and never sends the redacted receipt', async () => {
  const command = { op: 'answer', sessionId: 's', questionId: 'q', clientCommandId: 'secret', answer: { omitted: 'sensitive-answer' } };
  mocks.getOutbox.mockResolvedValue([{ command, clientCommandId: 'secret', createdAt: 1, status: 'pending', sensitive: true, dispatchAttempted: true }]);
  mocks.getEvents.mockResolvedValue([{ ...event(1), kind: 'question', data: { questionId: 'q', prompt: 'Password', isSecret: true } }]);
  mocks.detail.mockResolvedValue({ id: 's', lastSeq: 1 });
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  await store.restoreOutbox(); await store.ensureSession('s');
  connection.onState('online', 0); connection.onOpen?.();
  connection.onMessage({ op: 'snapshot', sessionId: 's', items: [], throughSeq: 1 });
  expect(store.isInteractionSynced('s', 'answer', 'q')).toBe(true);
  expect(store.getInteractionSubmission('s', 'answer', 'q')).toMatchObject({ status: 'failed', error: expect.stringContaining('请重新输入') });
  expect(mocks.send).not.toHaveBeenCalled();
});

it.each(['rollback', 'feed reset'])('discards late queue and pending approval reads across %s', async reset => {
  vi.useFakeTimers();
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  connection.onState('online', 0);
  const queue = deferred<unknown>(), approvals = deferred<unknown>();
  mocks.queue.mockReturnValueOnce(queue.promise); mocks.pendingApprovals.mockReturnValueOnce(approvals.promise);
  const reads = [store.refreshQueue('s'), store.discoverPendingApprovals('s')];
  if (reset === 'rollback') {
    mocks.getEvents.mockResolvedValue([event(5)]); mocks.detail.mockResolvedValue({ id: 's', lastSeq: 0 });
    await store.ensureSession('s');
  } else connection.onMessage({ op: 'feed-reset', epoch: 'next' });
  queue.resolve({ revision: 50, inputs: [{ commandId: 'old', state: 'queued', input: { text: 'old' } }] });
  approvals.resolve({ sessionId: 's', throughSeq: 5, events: [approval] });
  await Promise.all(reads);
  expect(store.getPending('s')).toEqual([]);
  expect(store.getEvents('s')).toEqual([]);
  expect(store.pendingApprovalError('s')).toBeUndefined();
});

it.each(['before', 'after'] as const)('shows steer acceptance from a queue snapshot arriving %s the ACK while outbox deletion is pending', async order => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  connection.onState('online', 0);
  const deletion = deferred<void>();
  mocks.deleteOutbox.mockReturnValueOnce(deletion.promise);
  await store.sendStructuredMessage('s', 'more', parts('more'), 'steer', 't', 'cmd');
  const steer: StoredEvent = { ...event(1), kind: 'user.message', data: { text: 'more', intent: 'steer', clientCommandId: 'cmd' } };
  store.applyEvent(steer);
  expect(store.inputDeliveryLabel('s', 'cmd')).toBe('正在提交');

  mocks.queue.mockResolvedValue({ revision: 2, inputs: [{ commandId: 'cmd', turnId: 'admission', sessionId: 's',
    state: 'native-accepted', input: { text: 'more', delivery: 'steer', expectedTurnId: 't' } }] });
  if (order === 'before') await store.refreshQueue('s');
  connection.onMessage({ op: 'ack', clientCommandId: 'cmd', result: { ok: true, value: { turnId: 't', queued: false, confirmed: false } } });
  expect(mocks.deleteOutbox).toHaveBeenCalledWith('cmd');
  if (order === 'after') {
    expect(store.inputDeliveryLabel('s', 'cmd')).not.toBe('原生已接收');
    await store.refreshQueue('s');
  }
  expect(store.inputDeliveryLabel('s', 'cmd')).toBe('原生已接收');
  deletion.resolve(); await deletion.promise;
  expect(store.inputDeliveryLabel('s', 'cmd')).toBe('原生已接收');

  mocks.getEvents.mockResolvedValue([steer]); mocks.detail.mockResolvedValue({ id: 's', lastSeq: 1 });
  const fresh = new AppStore();
  await fresh.ensureSession('s');
  expect(fresh.inputDeliveryLabel('s', 'cmd')).toBe('原生已接收');
});

it('retains a queued ACK through stale reads until a newer authoritative queue snapshot', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  await store.refreshQueue('s');
  const old = deferred<unknown>();
  mocks.queue.mockReturnValueOnce(old.promise);
  const reading = store.refreshQueue('s');
  await store.sendStructuredMessage('s', 'one', parts('one'), 'queue', undefined, 'cmd');
  connection.onMessage({ op: 'ack', clientCommandId: 'cmd', result: { ok: true, value: { queued: true, turnId: 't' } } });
  expect(store.getPending('s')[0]?.status).toBe('queued');
  await store.refreshQueue('s');
  expect(store.getPending('s')[0]?.status).toBe('queued');
  old.resolve({ revision: 1, inputs: [] }); await reading;
  expect(store.getPending('s')[0]?.status).toBe('queued');
  mocks.queue.mockResolvedValue({ revision: 2, inputs: [] }); await store.refreshQueue('s');
  expect(store.getPending('s')).toEqual([]);
});

it('bootstraps only once and deduplicates pending rows by command ID', async () => {
  const documentListener = vi.fn(), windowListener = vi.fn();
  vi.stubGlobal('document', { addEventListener: documentListener });
  vi.stubGlobal('window', { addEventListener: windowListener });
  const row = { clientCommandId: 'cmd', command: { op: 'send', sessionId: 's', clientCommandId: 'cmd', text: 'once' }, createdAt: 1, status: 'pending' };
  mocks.getOutbox.mockResolvedValue([row, row]);
  const store = new AppStore();
  await Promise.all([store.restoreOutbox(), store.restoreOutbox()]);
  await Promise.all([store.init(), store.init()]); await store.init();
  expect(mocks.getOutbox).toHaveBeenCalledOnce();
  expect(store.getPending('s')).toHaveLength(1);
  expect(documentListener).toHaveBeenCalledOnce(); expect(windowListener).toHaveBeenCalledOnce();
  expect(mocks.start).toHaveBeenCalledOnce();
});

it('coalesces creation requests by command ID and rejects a conflicting session payload', async () => {
  const store = new AppStore();
  const pending = deferred<unknown>(); mocks.command.mockReturnValueOnce(pending.promise);
  const input = { workspaceId: 'w', agent: 'codex' };
  const first = store.createSession(input, 'id');
  const duplicate = store.createSession(input, 'id');
  await expect(store.createSession({ ...input, agent: 'dsh' }, 'id')).rejects.toThrow('内容已变化');
  expect(mocks.command).toHaveBeenCalledOnce();
  pending.resolve({ ok: true, value: { sessionId: 'new' } });
  expect(await Promise.all([first, duplicate])).toEqual(['new', 'new']);
  expect(store.getSessionCreationCommand('new')).toBe('id');
});

it('guards an offline outbox row before dispatch and revalidates uncertainty while waiting for the write', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  const record = { clientCommandId: 'cmd', command: { op: 'send', sessionId: 's', clientCommandId: 'cmd', text: 'draft' },
    createdAt: 1, status: 'pending' };
  mocks.getOutbox.mockResolvedValue([record]);
  await store.restoreOutbox();
  const saving = deferred<void>();
  mocks.putOutbox.mockReturnValueOnce(saving.promise);
  connection.onState('online', 0); connection.onOpen?.(); connection.onOpen?.();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.putOutbox).toHaveBeenCalledOnce();
  expect(mocks.putOutbox.mock.calls[0]![0]).toMatchObject({ dispatchAttempted: true });
  mocks.queue.mockResolvedValueOnce({ revision: 5, inputs: [{ commandId: 'cmd', turnId: 't', sessionId: 's', state: 'uncertain', input: { text: 'draft' } }] });
  await store.refreshQueue('s');
  saving.resolve(); await saving.promise;
  connection.onOpen?.();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(store.getPending('s')).toMatchObject([{ clientCommandId: 'cmd', status: 'uncertain' }]);
  expect(mocks.putOutbox.mock.calls.at(-1)![0]).toMatchObject({ status: 'uncertain' });
});

it('a transport exception after admission fences replay and preserves the original message', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  connection.onState('online', 0);
  mocks.send.mockImplementationOnce(() => { throw new Error('closed'); });
  await store.sendStructuredMessage('s', 'one', parts('one'), 'send', undefined, 'cmd');
  connection.onState('reconnecting', 1); connection.onState('online', 0); connection.onOpen?.();
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(store.getPending('s')).toMatchObject([{ clientCommandId: 'cmd', status: 'uncertain', text: 'one' }]);
  expect(mocks.putOutbox.mock.calls.at(-1)![0]).toMatchObject({ status: 'uncertain' });
});

it('a rollback clears the terminal index and accepts a new item with the old turn identity', async () => {
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  mocks.getEvents.mockResolvedValue([{ ...event(1), kind: 'turn.completed', data: { status: 'completed', durationMs: 1, answerItemKeys: [] } }]);
  mocks.detail.mockResolvedValue({ id: 's', lastSeq: 0 });
  await store.ensureSession('s');
  connection.onMessage({ op: 'update', sessionId: 's', turnId: 't', itemKey: 'new', data: { started: true, kind: 'reasoning', data: { text: 'new' } } });
  expect(store.getHot('s')).toMatchObject([{ itemKey: 'new', turnId: 't' }]);
});

it('retains the history and recovery row for an inactive unresolved command', async () => {
  const store = new AppStore();
  mocks.detail.mockImplementation(async (id: string) => ({ id, status: 'idle', lastSeq: 1 }));
  mocks.getEvents.mockImplementation(async (sessionId: string) => [{ ...event(1), sessionId, turnId: null }]);
  store.setCurrentSession('s');
  await store.ensureSession('s');
  await store.sendStructuredMessage('s', 'one', parts('one'), 'send', undefined, 'cmd');
  mocks.options.at(-1)!.onMessage({ op: 'ack', clientCommandId: 'cmd', result: { ok: false, code: 'uncertain', error: 'unknown' } });
  for (let i = 0; i < 15; i++) {
    const id = 'other-' + i;
    store.setCurrentSession(id);
    await store.ensureSession(id);
  }
  expect(store.getEvents('other-0')).toEqual([]);
  expect(store.getEvents('s')).toHaveLength(1);
  expect(store.getPending('s')).toMatchObject([{ clientCommandId: 'cmd', status: 'uncertain' }]);
});

it('rapidly reopening the same session never shares a cancelled read or lets it clear a replacement', async () => {
  const store = new AppStore();
  let finishOld!: (rows: StoredEvent[]) => void; let finishNew!: (rows: StoredEvent[]) => void;
  mocks.getEvents.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
  mocks.events.mockResolvedValue({ events: [event(6), event(7)], hasMore: true });
  store.setCurrentSession('s'); const old = store.ensureSession('s');
  store.setCurrentSession(null); store.setCurrentSession('s'); const current = store.ensureSession('s');
  expect(old).not.toBe(current);
  finishOld([event(1)]); await old;
  expect(store.ensureSession('s')).toBe(current);
  finishNew([]); await current;
  expect(store.getEvents('s')).toEqual([event(6), event(7)]);
  expect(mocks.subscribe).toHaveBeenCalledTimes(1); expect(mocks.subscribe).toHaveBeenCalledWith('s', 7);
});
