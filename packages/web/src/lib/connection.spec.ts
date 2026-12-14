import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SyncConnection } from './connection.js';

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
    const event = type === 'message' ? new MessageEvent(type, { data: JSON.stringify(value) }) : new Event(type);
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  open(): void { this.readyState = ControlledSocket.OPEN; this.emit('open'); }
  finishClose(): void { this.readyState = ControlledSocket.CLOSED; this.emit('close'); }
}

const connections: SyncConnection[] = [];
beforeEach(() => {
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
function fixture() {
  const onMessage = vi.fn(); const onState = vi.fn(); const onOpen = vi.fn();
  const connection = new SyncConnection({ getSubscriptions: () => [{ sessionId: 's', afterSeq: 5 }], getFeedAfter: () => 10, onMessage, onState, onOpen });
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
  await vi.advanceTimersByTimeAsync(999); expect(ControlledSocket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1); expect(ControlledSocket.instances).toHaveLength(2);
  const current = ControlledSocket.instances[1]!; current.open();
  expect(current.sent).toEqual(old.sent); expect(onOpen).toHaveBeenCalledTimes(2);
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
