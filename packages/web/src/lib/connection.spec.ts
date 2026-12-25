import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SyncConnection } from './connection.js';

class ControlledSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: ControlledSocket[] = [];
  readyState = ControlledSocket.CONNECTING;
  closeCalls = 0;
  sent: unknown[] = [];
  private listeners = new Map<string, EventListener[]>();
  constructor(readonly url: string) { ControlledSocket.instances.push(this); }
  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? []; listeners.push(listener); this.listeners.set(type, listeners);
  }
  send(value: string): void { this.sent.push(JSON.parse(value) as unknown); }
  close(): void { this.closeCalls++; this.readyState = ControlledSocket.CLOSING; }
  emit(type: string, value?: unknown): void {
    if (type === 'message') return this.frame(JSON.stringify(value));
    this.dispatch(new Event(type));
  }
  frame(data: string): void { this.dispatch(new MessageEvent('message', { data })); }
  private dispatch(event: Event): void {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
  }
  open(): void { this.readyState = ControlledSocket.OPEN; this.emit('open'); }
  finishClose(): void { this.readyState = ControlledSocket.CLOSED; this.emit('close'); }
}

const connections: SyncConnection[] = [];
let Connection: typeof SyncConnection;
beforeEach(async () => {
  // Each test starts a new page, including its in-memory client identity.
  vi.resetModules();
  Connection = (await import('./connection.js')).SyncConnection;
  vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0.5); ControlledSocket.instances = [];
  vi.stubGlobal('WebSocket', ControlledSocket);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { protocol: 'https:', host: 'test.invalid' } }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
});
afterEach(() => {
  for (const connection of connections.splice(0)) connection.stop();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function fixture(getFeedAfter = () => 10) {
  const onMessage = vi.fn(); const onState = vi.fn(); const onOpen = vi.fn();
  const connection = new Connection({ getSubscriptions: () => [{ sessionId: 's', afterSeq: 5 }], getFeedAfter, onMessage, onState, onOpen });
  connections.push(connection); connection.start();
  return { connection, old: ControlledSocket.instances[0]!, onMessage, onState, onOpen };
}
function replaceAfterNetworkWake(): void {
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
}

it('coalesces wake events while connecting and preserves an online socket', () => {
  const { old } = fixture(); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('online'));
  expect(old.closeCalls).toBe(0); expect(ControlledSocket.instances).toHaveLength(1);
  old.open(); window.dispatchEvent(new Event('focus'));
  const current = old;
  expect(ControlledSocket.instances).toHaveLength(1); expect(current.closeCalls).toBe(0);
});

it('stops reconnecting while offline and reconnects once on the online event', async () => {
  const { old, onState } = fixture(); window.dispatchEvent(new Event('offline')); old.finishClose();
  await vi.advanceTimersByTimeAsync(30000);
  expect(ControlledSocket.instances).toHaveLength(1); expect(onState).toHaveBeenLastCalledWith('offline', 0);
  window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('online'));
  expect(ControlledSocket.instances).toHaveLength(2);
});

it('start is idempotent and stop removes browser lifecycle listeners', () => {
  const { connection } = fixture(); connection.start();
  expect(ControlledSocket.instances).toHaveLength(1);
  connection.stop(); window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus'));
  expect(ControlledSocket.instances).toHaveLength(1);
});

it('replaces a connection attempt that remained stuck across a wake event', () => {
  const { old } = fixture(); vi.advanceTimersByTime(10_000);
  window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('focus'));
  expect(old.closeCalls).toBe(1); expect(ControlledSocket.instances).toHaveLength(2);
});

it('an obsolete open cannot mark a still-connecting replacement online or replay its outbox', () => {
  const { old, onState, onOpen } = fixture(); replaceAfterNetworkWake();
  old.emit('open');
  expect(onOpen).not.toHaveBeenCalled(); expect(onState).not.toHaveBeenCalledWith('online', 0);
  const current = ControlledSocket.instances[1]!; current.open();
  expect(onOpen).toHaveBeenCalledOnce();
  expect(current.sent).toEqual([{ op: 'hello', clientId: expect.any(String), feedAfter: 10, subscribe: [{ sessionId: 's', afterSeq: 5 }] }]);
});

it('old messages cannot update current projection while the current connection still forwards its original frame', () => {
  const { old, onMessage } = fixture(); replaceAfterNetworkWake(); const current = ControlledSocket.instances[1]!; current.open();
  old.emit('message', { op: 'feed', feedSeq: 9, sessionId: 's', patch: { title: 'obsolete' } });
  expect(onMessage).not.toHaveBeenCalled();
  const frame = { op: 'feed', feedSeq: 11, sessionId: 's', patch: { title: 'current' } };
  current.emit('message', frame); expect(onMessage).toHaveBeenCalledOnce(); expect(onMessage).toHaveBeenCalledWith(frame);
});

it('an old close or error does not replace an online current connection or alter its state', async () => {
  const { old, onState } = fixture(); replaceAfterNetworkWake(); const current = ControlledSocket.instances[1]!; current.open();
  old.finishClose(); old.emit('error'); await vi.advanceTimersByTimeAsync(1000);
  expect(ControlledSocket.instances).toHaveLength(2); expect(current.closeCalls).toBe(0);
  expect(onState).toHaveBeenLastCalledWith('online', 0);
});

it('stop fences already queued open and message callbacks and leaves no reconnect', async () => {
  const { connection, old, onMessage, onOpen, onState } = fixture(); connection.stop();
  old.emit('open'); old.emit('message', { op: 'snapshot', sessionId: 's', items: [], throughSeq: 5 }); old.finishClose();
  await vi.advanceTimersByTimeAsync(10000);
  expect(onMessage).not.toHaveBeenCalled(); expect(onOpen).not.toHaveBeenCalled();
  expect(onState).not.toHaveBeenCalledWith('online', 0); expect(ControlledSocket.instances).toHaveLength(1);
});

it('the current socket close schedules one backoff and preserves client/subscription identity', async () => {
  const { old, onOpen } = fixture(); old.open(); old.close(); old.finishClose();
  await vi.advanceTimersByTimeAsync(499); expect(ControlledSocket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1); expect(ControlledSocket.instances).toHaveLength(2);
  const current = ControlledSocket.instances[1]!; current.open();
  expect(current.sent).toEqual(old.sent); expect(onOpen).toHaveBeenCalledTimes(2);
});

it('backs off exponentially until a successful hello resets the next delay to 500 ms', () => {
  const { onState } = fixture();
  for (const delay of [500, 1000, 2000, 4000, 8000, 15000, 15000]) {
    const count = ControlledSocket.instances.length;
    ControlledSocket.instances.at(-1)!.finishClose();
    vi.advanceTimersByTime(delay - 1);
    expect(ControlledSocket.instances).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(ControlledSocket.instances).toHaveLength(count + 1);
  }
  const recovered = ControlledSocket.instances.at(-1)!;
  recovered.open();
  expect(onState).toHaveBeenLastCalledWith('online', 0);
  recovered.finishClose();
  expect(onState).toHaveBeenLastCalledWith('reconnecting', 1);
  const count = ControlledSocket.instances.length;
  vi.advanceTimersByTime(499);
  expect(ControlledSocket.instances).toHaveLength(count);
  vi.advanceTimersByTime(1);
  expect(ControlledSocket.instances).toHaveLength(count + 1);
});

it('applies jitter to the first retry and caps the actual wait at 15 seconds', () => {
  const { old } = fixture();
  vi.mocked(Math.random).mockReturnValueOnce(0).mockReturnValue(0.99999);
  old.finishClose();
  vi.advanceTimersByTime(399);
  expect(ControlledSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(ControlledSocket.instances).toHaveLength(2);
  for (let i = 0; i < 4; i++) {
    ControlledSocket.instances.at(-1)!.finishClose();
    vi.advanceTimersToNextTimer();
  }
  ControlledSocket.instances.at(-1)!.finishClose();
  vi.advanceTimersByTime(15_000);
  expect(ControlledSocket.instances).toHaveLength(7);
});

it.each(['getItem', 'setItem'] as const)('keeps one page identity when sessionStorage.%s throws', method => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const denied = vi.spyOn(sessionStorage, method).mockImplementation(() => { throw new Error('private detail'); });
  const { old, onOpen, connection } = fixture();
  old.open();
  expect(denied).toHaveBeenCalledOnce();
  expect(old.sent).toMatchObject([{ op: 'hello', clientId: expect.any(String) }]);
  expect(connection.state).toBe('online');
  expect(vi.getTimerCount()).toBe(1);
  old.finishClose();
  vi.advanceTimersByTime(500);
  const next = ControlledSocket.instances[1]!;
  next.open();
  expect(next.sent).toEqual(old.sent);
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledOnce();
  expect(String(warn.mock.calls)).not.toContain('private detail');
});

it('reuses a stored tab identity without writing it again', () => {
  sessionStorage.setItem('wdcc-client-id', 'existing-tab');
  const write = vi.spyOn(sessionStorage, 'setItem');
  const { old } = fixture();
  old.open();
  expect(old.sent).toMatchObject([{ op: 'hello', clientId: 'existing-tab' }]);
  expect(write).not.toHaveBeenCalled();
});

it('fences failed hello setup and send without going online, replaying or resetting backoff', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const getFeedAfter = vi.fn(() => 10).mockImplementationOnce(() => { throw new Error('private detail'); });
  const { old, connection, onState, onOpen, onMessage } = fixture(getFeedAfter);
  old.open();
  expect(old.closeCalls).toBe(1);
  expect(connection.state).toBe('reconnecting');
  expect(vi.getTimerCount()).toBe(1);
  old.emit('message', { op: 'feed' });
  old.finishClose();
  expect(onMessage).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  const retry = ControlledSocket.instances[1]!;
  vi.spyOn(retry, 'send').mockImplementationOnce(() => { throw new Error('private detail'); });
  retry.open();
  expect(retry.closeCalls).toBe(1);
  expect(onState).not.toHaveBeenCalledWith('online', 0);
  expect(onOpen).not.toHaveBeenCalled();
  expect(onState).toHaveBeenLastCalledWith('reconnecting', 2);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(String(warn.mock.calls)).not.toContain('private detail');
  vi.advanceTimersByTime(999);
  expect(ControlledSocket.instances).toHaveLength(2);
  vi.advanceTimersByTime(1);
  ControlledSocket.instances[2]!.open();
  expect(onOpen).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(1);
  connection.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('retires timed-out and errored sockets without waiting for a close event or scheduling twice', () => {
  const { old, onState, onOpen } = fixture();
  vi.advanceTimersByTime(20_000);
  expect(old.closeCalls).toBe(1);
  expect(onState).toHaveBeenLastCalledWith('reconnecting', 1);
  vi.advanceTimersByTime(500);
  const retry = ControlledSocket.instances[1]!;
  retry.emit('error');
  expect(retry.closeCalls).toBe(1);
  old.emit('open');
  old.finishClose();
  retry.finishClose();
  expect(onOpen).not.toHaveBeenCalled();
  expect(onState).toHaveBeenLastCalledWith('reconnecting', 2);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1_000);
  expect(ControlledSocket.instances).toHaveLength(3);
});

it('sends hello before notifying online and honors a synchronous stop without replay or timers', () => {
  const { old, onState, onOpen, connection } = fixture();
  onState.mockImplementationOnce(() => {
    expect(old.sent).toMatchObject([{ op: 'hello' }]);
    connection.stop();
  });
  old.open();
  expect(onState).toHaveBeenLastCalledWith('online', 0);
  expect(onOpen).not.toHaveBeenCalled();
  expect(old.closeCalls).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports malformed JSON without its contents and resumes only on a fresh socket', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { old, onMessage, onState } = fixture();
  old.open();
  old.frame('private broken frame');
  expect(onState).toHaveBeenLastCalledWith('reconnecting', 1);
  expect(old.closeCalls).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(500);
  const current = ControlledSocket.instances[1]!;
  current.open();
  old.frame('private late frame');
  old.finishClose();
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/JSON/));
  expect(String(warn.mock.calls)).not.toContain('private');
  expect(onMessage).not.toHaveBeenCalled();
  current.emit('message', { op: 'ping' });
  expect(current.sent).toEqual([...old.sent, { op: 'pong' }]);
  expect(onState).toHaveBeenLastCalledWith('online', 0);
});

it('coalesces duplicate wake events during retries, including after replacing a stalled retry', () => {
  const { old, connection } = fixture();
  old.finishClose();
  const wake = () => {
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('wdcc:reconnect-now'));
  };
  wake();
  expect(ControlledSocket.instances).toHaveLength(2);
  const retry = ControlledSocket.instances[1]!;
  vi.advanceTimersByTime(9_999);
  wake();
  expect(retry.closeCalls).toBe(0);
  vi.advanceTimersByTime(1);
  wake();
  expect(retry.closeCalls).toBe(1);
  expect(ControlledSocket.instances).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(1);
  connection.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('reconnectNow cancels a pending backoff and reconnects immediately', async () => {
  const { connection, old } = fixture(); old.open(); old.close(); old.finishClose();
  window.dispatchEvent(new Event('wdcc:reconnect-now'));
  expect(ControlledSocket.instances).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(ControlledSocket.instances).toHaveLength(2);
  expect(ControlledSocket.instances[1]!.closeCalls).toBe(0);
  connection.stop();
});

it('reconnectNow respects stop and removes its window listener', () => {
  const { connection } = fixture(); connection.stop();
  connection.reconnectNow();
  window.dispatchEvent(new Event('wdcc:reconnect-now'));
  expect(ControlledSocket.instances).toHaveLength(1);
});

it('obsolete messages cannot disguise the active peer exceeding its heartbeat timeout', async () => {
  const { old } = fixture(); replaceAfterNetworkWake(); const current = ControlledSocket.instances[1]!; current.open();
  await vi.advanceTimersByTimeAsync(30000);
  old.emit('message', { op: 'ping' });
  await vi.advanceTimersByTimeAsync(10000);
  expect(current.closeCalls).toBe(1);
});
