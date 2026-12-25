import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage, StoredEvent } from '@webdcc/protocol';
import { createTestApp, seedWorkspaceAndSession, type TestApp } from './helpers.js';
import * as processIdentity from '../src/process-identity.js';
import { CommandDispatcher } from '../src/dispatcher.js';
import { ProviderRegistry } from '../src/providers.js';

// These fake-adapter tests need neither Linux procfs nor provider directory fsync.
if (process.platform === 'win32') {
  vi.spyOn(processIdentity, 'captureProcess').mockImplementation(pid => pid === process.pid
    ? { pid, bootId: 'test-boot', machineId: 'test-machine', startTicks: '1', profilePath: null } : undefined);
  vi.spyOn(ProviderRegistry.prototype, 'init').mockResolvedValue(undefined);
}

let ctx: TestApp;
let port: number;

beforeAll(async () => {
  ctx = await createTestApp({ itemsPerTurn: 10_000, delayMs: 0 });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const address = ctx.app.server.address();
  if (address === null || typeof address === 'string') throw new Error('没有监听地址');
  port = address.port;
});

afterAll(async () => {
  await ctx.close();
});

interface Session {
  socket: WebSocket;
  peer: WebSocket;
  send: (message: unknown) => void;
  close: () => Promise<void>;
}

async function connect(): Promise<Session> {
  const previous = new Set(ctx.app.websocketServer.clients);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { headers: { cookie: ctx.cookie } });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const peer = [...ctx.app.websocketServer.clients].find(client => !previous.has(client));
  if (!peer) throw new Error('Missing server WebSocket');
  return {
    socket,
    peer,
    send: (message) => socket.send(JSON.stringify(message)),
    close: () =>
      new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) return resolve();
        socket.once('close', () => resolve());
        socket.close();
      }),
  };
}

it('resets a stale feed epoch before replaying lower sequence records, and resumes a current epoch', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  const first = await connect(); const frames: ServerMessage[] = [];
  first.socket.on('message', raw => frames.push(JSON.parse(raw.toString()) as ServerMessage));
  first.send({ op: 'hello', clientId: 'restored', feedAfter: 1_000_000, feedEpoch: 'old-server', subscribe: [] });
  await expect.poll(() => frames.some(frame => frame.op === 'feed' && frame.sessionId === sessionId)).toBe(true);
  expect(frames[0]).toMatchObject({ op: 'feed-reset' });
  const reset = frames[0]; if (reset?.op !== 'feed-reset') throw new Error('Missing epoch');
  await first.close();
  const second = await connect(); const resumed: ServerMessage[] = [];
  second.socket.on('message', raw => resumed.push(JSON.parse(raw.toString()) as ServerMessage));
  second.send({ op: 'hello', clientId: 'resumed', feedAfter: 0, feedEpoch: reset.epoch, subscribe: [] });
  await expect.poll(() => resumed.some(frame => frame.op === 'feed' && frame.sessionId === sessionId)).toBe(true);
  expect(resumed.some(frame => frame.op === 'feed-reset')).toBe(false);
  await second.close();
});

function notice(sessionId: string, itemKey: string, text = itemKey): StoredEvent {
  return ctx.store.appendEvent({ sessionId, itemKey, turnId: null, kind: 'notice', data: { level: 'info', text } });
}

function collect(session: Session): ServerMessage[] {
  const frames: ServerMessage[] = [];
  session.socket.on('message', raw => frames.push(JSON.parse(raw.toString()) as ServerMessage));
  return frames;
}

const diagnostics = channel('webdcc.performance.v1');
type Measurement = { kind: string; frames: number; bytes: number; closeCode: number };

it('yields during history, freezes the snapshot and drains concurrent broadcasts in order', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  const big = '界'.repeat(1_400_000);
  for (let i = 1; i <= 135; i++) notice(sessionId, String(i), i === 65 ? big : String(i));
  const throughSeq = ctx.store.lastSeq(sessionId);
  const client = await connect();
  const frames = collect(client);
  const item = { itemKey: 'hot', kind: 'assistant.message' as const, data: { text: 'before' } };
  const snapshot = vi.spyOn(ctx.manager, 'hotSnapshot').mockReturnValueOnce({ items: [item] });
  const slices: Measurement[] = [];
  const hooks = ctx.manager['hooks'];
  const onSlice = (value: unknown) => {
    const slice = value as Measurement;
    if (slice.kind !== 'ws-replay') return;
    slices.push(slice);
    if (slices.length === 1) setImmediate(() => {
      item.data.text = 'after';
      hooks.onDelta(sessionId, 'hot', 'text', 'post-boundary', null);
      hooks.onUpdate(sessionId, 'hot', { text: 'after' }, null);
      hooks.onEvent(notice(sessionId, 'live-1'));
      hooks.onEvent(notice(sessionId, 'live-2'));
    });
  };
  diagnostics.subscribe(onSlice);
  try {
    client.send({ op: 'subscribe', subscribe: [{ sessionId, afterSeq: 0 }] });
    await expect.poll(() => frames.length, { timeout: 5000 }).toBe(throughSeq + 5);
    const history = frames.slice(0, throughSeq);
    expect(history.every((frame, i) => frame.op === 'event' && frame.history && frame.event.seq === i + 1)).toBe(true);
    expect(history.some(frame => frame.op === 'event' && (frame.event.data as { text: string }).text === big)).toBe(true);
    expect(frames.slice(throughSeq)).toMatchObject([
      { op: 'snapshot', throughSeq, items: [{ data: { text: 'before' } }] },
      { op: 'delta', append: 'post-boundary' },
      { op: 'update', data: { text: 'after' } },
      { op: 'event', event: { seq: throughSeq + 1, itemKey: 'live-1' } },
      { op: 'event', event: { seq: throughSeq + 2, itemKey: 'live-2' } },
    ]);
    expect(slices.every(slice => slice.frames <= 64 && (slice.bytes <= 256 * 1024 || slice.frames === 1))).toBe(true);
    expect(slices.some(slice => slice.bytes > 4 * 1024 * 1024)).toBe(true);
    for (const { kind: _kind, ...metrics } of slices) expect(Object.values(metrics).every(Number.isFinite)).toBe(true);
  } finally {
    diagnostics.unsubscribe(onSlice);
    snapshot.mockRestore();
    await client.close();
  }
});

it('isolates a stalled peer, resumes below low water and closes a persistent stall with 1013', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  notice(sessionId, 'history');
  const slow = await connect();
  const healthy = await connect();
  const delayed = collect(slow);
  const fast = collect(healthy);
  let buffered = 4 * 1024 * 1024;
  Object.defineProperty(slow.peer, 'bufferedAmount', { get: () => buffered });
  const pressure: Measurement[] = [];
  const observe = (value: unknown) => {
    if ((value as Measurement).kind === 'ws-pressure') pressure.push(value as Measurement);
  };
  diagnostics.subscribe(observe);
  try {
    const request = { op: 'subscribe', subscribe: [{ sessionId, afterSeq: 0 }] };
    slow.send(request);
    healthy.send(request);
    await expect.poll(() => pressure.length > 0 && fast.some(frame => frame.op === 'snapshot')).toBe(true);
    buffered = 2 * 1024 * 1024;
    ctx.manager['hooks'].onEvent(notice(sessionId, 'concurrent'));
    await expect.poll(() => fast.at(-1)).toMatchObject({ op: 'event', event: { itemKey: 'concurrent' } });
    expect(delayed).toHaveLength(0);
    buffered = 0;
    await expect.poll(() => delayed).toEqual(fast);
    buffered = 5 * 1024 * 1024;
    const closed = once(slow.socket, 'close');
    ctx.manager['hooks'].onEvent(notice(sessionId, 'during-stall'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
    try {
      const [code, reason] = await closed;
      expect(code).toBe(1013);
      expect(reason.length).toBeLessThanOrEqual(123);
    } finally { clock.mockRestore(); }
    expect(pressure.at(-1)?.closeCode).toBe(1013);
    for (const { kind: _kind, ...metrics } of pressure) expect(Object.values(metrics).every(Number.isFinite)).toBe(true);
    ctx.manager['hooks'].onEvent(notice(sessionId, 'still-live'));
    await expect.poll(() => fast.at(-1)).toMatchObject({ op: 'event', event: { itemKey: 'still-live' } });
    expect(fast.filter(frame => frame.op === 'event').map(frame => frame.event.seq)).toEqual(ctx.store.allEvents(sessionId).map(event => event.seq));
  } finally {
    diagnostics.unsubscribe(observe);
    await Promise.all([slow.close(), healthy.close()]);
  }
});

it('refuses a session replay gap without sending a false snapshot', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  notice(sessionId, 'missing');
  const second = notice(sessionId, 'later');
  const client = await connect();
  const frames = collect(client);
  const read = vi.spyOn(ctx.store, 'listEvents').mockReturnValueOnce([second]);
  try {
    const closed = once(client.socket, 'close');
    client.send({ op: 'subscribe', subscribe: [{ sessionId, afterSeq: 0 }] });
    expect((await closed)[0]).toBe(1011);
    expect(frames).toHaveLength(0);
  } finally { read.mockRestore(); await client.close(); }
});

it('counts only existing, unique active subscriptions across messages', async () => {
  const { workspaceId, sessionId } = await seedWorkspaceAndSession(ctx);
  const ids = [sessionId, ...Array.from({ length: 64 }, () => ctx.store.createSession({ workspaceId, agent: 'codex' }).id)];
  const client = await connect();
  const frames = collect(client);
  const subscribe = (list: string[]) => client.send({ op: 'subscribe', subscribe: list.map(id => ({ sessionId: id, afterSeq: 0 })) });
  try {
    subscribe(['missing']);
    subscribe(ids.slice(0, 32));
    subscribe(ids.slice(32, 64));
    await expect.poll(() => frames.length).toBe(64);
    client.send({ op: 'unsubscribe', sessionIds: [sessionId] });
    subscribe([ids[64]!, ids[64]!]);
    await expect.poll(() => frames.length).toBe(65);
    const closed = once(client.socket, 'close');
    subscribe([sessionId]);
    const [code, reason] = await closed;
    expect(code).toBe(1008);
    expect(reason.length).toBeLessThanOrEqual(123);
  } finally { await client.close(); }
});

it('keeps sparse feed history ahead of new feed patches and cancels an unstarted hello subscription', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  notice(sessionId, 'not-replayed');
  const start = ctx.store.maxFeedSeq();
  const entries = Array.from({ length: 70 }, (_, i) => {
    const patch = { title: String(i) };
    return { sessionId, patch, feedSeq: ctx.store.appendFeed(sessionId, patch) };
  });
  const client = await connect();
  const frames = collect(client);
  // Emulate compacted rows without depending on the store's retention policy.
  const sparse = entries.filter((_, i) => i !== 2 && i !== 39);
  const feed = vi.spyOn(ctx.store, 'feedSince').mockImplementation((cursor, limit) =>
    sparse.filter(row => row.feedSeq > cursor).slice(0, limit));
  const events = vi.spyOn(ctx.store, 'listEvents');
  try {
    const receive = (message: unknown) => client.peer.emit('message', Buffer.from(JSON.stringify(message)));
    receive({ op: 'hello', clientId: 'feed', feedAfter: start, subscribe: [{ sessionId, afterSeq: 0 }] });
    receive({ op: 'unsubscribe', sessionIds: [sessionId] });
    const patch = { title: 'live' };
    const feedSeq = ctx.store.appendFeed(sessionId, patch);
    ctx.manager['hooks'].onFeed(sessionId, patch, feedSeq);
    await expect.poll(() => frames.at(-1)).toMatchObject({ op: 'feed', feedSeq });
    expect(frames[0]?.op).toBe('feed-reset');
    expect(frames.slice(1)).toEqual([...sparse, { sessionId, patch, feedSeq }].map(row => ({ op: 'feed', ...row })));
    expect(events).not.toHaveBeenCalled();
  } finally { feed.mockRestore(); events.mockRestore(); await client.close(); }
});

it('serializes admitted commands and rejects too many outstanding commands', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  const client = await connect();
  const frames = collect(client);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const dispatch = vi.spyOn(CommandDispatcher.prototype, 'dispatch').mockImplementation(async () => {
    await gate;
    return { ok: true };
  });
  const submit = (id: number) => client.peer.emit('message', Buffer.from(JSON.stringify({
    op: 'command', command: { op: 'rename', sessionId, title: 'test', clientCommandId: String(id) },
  })));
  try {
    submit(1);
    submit(2);
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalledTimes(1);
    release();
    await expect.poll(() => frames.length).toBe(2);
    expect(frames).toMatchObject([{ op: 'ack', clientCommandId: '1' }, { op: 'ack', clientCommandId: '2' }]);
    const closed = once(client.socket, 'close');
    for (let i = 0; i < 257; i++) submit(i + 3);
    expect((await closed)[0]).toBe(1008);
    expect(dispatch).toHaveBeenCalledTimes(258);
  } finally { release(); dispatch.mockRestore(); await client.close(); }
});

it('stops reading the old generation at the first yield when resubscribed', async () => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  for (let i = 0; i < 130; i++) notice(sessionId, String(i));
  const throughSeq = ctx.store.lastSeq(sessionId);
  const client = await connect();
  const frames = collect(client);
  const read = vi.spyOn(ctx.store, 'listEvents');
  let firstSlice = 0;
  const cancel = (value: unknown) => {
    const slice = value as Measurement;
    if (slice.kind !== 'ws-replay' || firstSlice) return;
    firstSlice = slice.frames;
    setImmediate(() => {
      client.peer.emit('message', Buffer.from(JSON.stringify({ op: 'unsubscribe', sessionIds: [sessionId] })));
      client.peer.emit('message', Buffer.from(JSON.stringify({ op: 'subscribe', subscribe: [{ sessionId, afterSeq: throughSeq }] })));
    });
  };
  diagnostics.subscribe(cancel);
  try {
    client.send({ op: 'subscribe', subscribe: [{ sessionId, afterSeq: 0 }] });
    await expect.poll(() => frames.at(-1)).toMatchObject({ op: 'snapshot', throughSeq });
    expect(firstSlice).toBeGreaterThan(0);
    expect(firstSlice).toBeLessThanOrEqual(64);
    expect(frames).toHaveLength(firstSlice + 1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    diagnostics.unsubscribe(cancel);
    read.mockRestore();
    await client.close();
  }
});

it.each(['throw', 'callback'])('isolates a send failure reported by %s', async mode => {
  const { sessionId } = await seedWorkspaceAndSession(ctx);
  const client = await connect();
  const frames = collect(client);
  try {
    client.send({ op: 'subscribe', subscribe: [{ sessionId, afterSeq: 0 }] });
    await expect.poll(() => frames.at(-1)?.op).toBe('snapshot');
    const closed = once(client.socket, 'close');
    const send = vi.spyOn(client.peer, 'send').mockImplementation((...args: unknown[]) => {
      if (mode === 'throw') throw new Error('send failure');
      const callback = args.at(-1);
      if (typeof callback === 'function') setImmediate(() => callback(new Error('send failure')));
    });
    ctx.manager['hooks'].onEvent(notice(sessionId, 'send-failed'));
    expect((await closed)[0]).toBe(1011);
    ctx.manager['hooks'].onEvent(notice(sessionId, 'after-close'));
    expect(send).toHaveBeenCalledTimes(1);
  } finally { await client.close(); }
});

describe('A10 事件完整性（10,000 帧 + 20 次断线重连）', () => {
  it('客户端最终事件序列与数据库一致', async () => {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const received = new Map<number, StoredEvent>();
    let duplicated = 0;
    let reconnects = 0;
    let turnDone = false;

    const onMessage = (message: ServerMessage): void => {
      if (message.op === 'event') {
        if (received.has(message.event.seq)) duplicated += 1;
        received.set(message.event.seq, message.event);
        if (message.event.kind === 'turn.completed') turnDone = true;
      }
      if (message.op === 'ping') return;
    };

    const lastSeq = (): number => Math.max(0, ...received.keys());
    let session = await connect();
    session.socket.on('message', (raw: Buffer) => onMessage(JSON.parse(raw.toString()) as ServerMessage));
    session.send({ op: 'hello', clientId: 'test-client', feedAfter: 0, subscribe: [{ sessionId, afterSeq: 0 }] });

    // 开始一轮大体量输出
    await ctx.manager.send(sessionId, { text: '产生一万帧' });

    // 每收到 500 条事件就断线重连一次，共 20 次
    const started = Date.now();
    while (reconnects < 20 && Date.now() - started < 60_000) {
      const target = (reconnects + 1) * 500;
      const waitStart = Date.now();
      while (received.size < target && Date.now() - waitStart < 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await session.close();
      reconnects += 1;
      session = await connect();
      session.socket.on('message', (raw: Buffer) => onMessage(JSON.parse(raw.toString()) as ServerMessage));
      session.send({ op: 'hello', clientId: 'test-client', feedAfter: 0, subscribe: [{ sessionId, afterSeq: lastSeq() }] });
    }

    // 等这一轮彻底结束
    const doneStart = Date.now();
    while (!turnDone && Date.now() - doneStart < 30_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await session.close();

    const final = await connect();
    final.socket.on('message', (raw: Buffer) => onMessage(JSON.parse(raw.toString()) as ServerMessage));
    final.send({ op: 'hello', clientId: 'test-client', feedAfter: 0, subscribe: [{ sessionId, afterSeq: lastSeq() }] });
    const sessionRow = ctx.store.getSession(sessionId);
    const finalWait = Date.now();
    while (received.size < (sessionRow?.lastSeq ?? 0) && Date.now() - finalWait < 20_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await final.close();

    const dbEvents = ctx.store.allEvents(sessionId);
    expect(turnDone).toBe(true);
    expect(reconnects).toBe(20);
    expect(duplicated).toBe(0);
    expect(received.size).toBe(dbEvents.length);

    // seq 连续、无空洞
    const seqs = [...received.keys()].sort((a, b) => a - b);
    seqs.forEach((seq, index) => expect(seq).toBe(index + 1));

    // 逐条与数据库一致
    for (const dbEvent of dbEvents) {
      const clientEvent = received.get(dbEvent.seq);
      expect(clientEvent, `seq ${dbEvent.seq}`).toBeDefined();
      expect(clientEvent?.kind).toBe(dbEvent.kind);
      expect(clientEvent?.itemKey).toBe(dbEvent.itemKey);
    }

    // 10,000 条 bulk 事件都在
    const bulk = dbEvents.filter((event) => event.itemKey.startsWith('bulk-'));
    expect(bulk.length).toBe(10_000);
  }, 120_000);

  it('侧边栏日志可以补差', async () => {
    const workspaces = ctx.store.listWorkspaces();
    expect(workspaces.length).toBeGreaterThan(0);
    const entries = ctx.store.feedSince(0, 1000);
    expect(entries.length).toBeGreaterThan(0);
    const cursor = entries[0]?.feedSeq ?? 0;
    const later = ctx.store.feedSince(cursor, 1000);
    expect(later.every((entry) => entry.feedSeq > cursor)).toBe(true);
  });
});
