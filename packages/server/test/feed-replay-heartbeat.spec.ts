import { once } from 'node:events';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage } from '@webdcc/protocol';
import { createTestApp, seedWorkspaceAndSession, TEST_TOKEN, type TestApp } from './helpers.js';

interface Probe {
  socket: WebSocket;
  frames: ServerMessage[];
  closed: { code: number; reason: string } | undefined;
  send: (message: unknown) => void;
  close: () => Promise<void>;
}

async function listen(ctx: TestApp): Promise<string> {
  const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  return address.replace('http:', 'ws:');
}

async function connect(ctx: TestApp, base: string): Promise<Probe> {
  const socket = new WebSocket(`${base}/api/ws`, { headers: { cookie: ctx.cookie } });
  const frames: ServerMessage[] = [];
  const probe: Probe = {
    socket,
    frames,
    closed: undefined,
    send: message => socket.send(JSON.stringify(message)),
    async close() {
      if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) return;
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    },
  };
  socket.on('message', raw => frames.push(JSON.parse(raw.toString()) as ServerMessage));
  socket.on('close', (code, reason) => { probe.closed = { code, reason: reason.toString() }; });
  await once(socket, 'open');
  return probe;
}

/** 模拟冷缓存：每次同步读盘都阻塞固定时长，放大回放窗口 */
function slowFeedSince(ctx: TestApp, ms: number): () => void {
  const original = ctx.store.feedSince.bind(ctx.store);
  ctx.store.feedSince = (after: number, limit = 500) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* busy wait */ }
    return original(after, limit);
  };
  return () => { ctx.store.feedSince = original; };
}

function seedFeed(ctx: TestApp, sessionId: string, rows: number): number {
  for (let index = 0; index < rows; index += 1) ctx.store.appendFeed(sessionId, { title: `row-${index}` });
  return ctx.store.maxFeedSeq();
}

function pauseClientReads(socket: WebSocket): () => void {
  const transport = (socket as WebSocket & { _socket?: { pause: () => void; resume: () => void } })._socket;
  if (transport === undefined) throw new Error('WebSocket transport is not ready');
  transport.pause();
  return () => transport.resume();
}

const feedFrames = (probe: Probe): ServerMessage[] => probe.frames.filter(frame => frame.op === 'feed');

it('keeps a client that cannot answer pings alive through a full feed replay (#797)', async () => {
  const ctx = await createTestApp({}, TEST_TOKEN, {}, { hubTiming: { pingIntervalMs: 20, deadAfterMs: 150 } });
  const restore = slowFeedSince(ctx, 20);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const expected = seedFeed(ctx, sessionId, 3000);
    const probe = await connect(ctx, await listen(ctx));
    // 浏览器主线程忙于回放：故意不回 pong，模拟真实故障现场
    probe.send({ op: 'hello', clientId: 'busy-browser', feedAfter: 0, feedEpoch: 'stale-epoch', subscribe: [] });
    await expect.poll(() => feedFrames(probe).length, { timeout: 20_000 }).toBe(expected);
    expect(probe.frames[0]).toMatchObject({ op: 'feed-reset' });
    expect(probe.frames.some(frame => frame.op === 'ping')).toBe(true);
    expect(probe.closed).toBeUndefined();
    expect(probe.socket.readyState).toBe(WebSocket.OPEN);
    expect(ctx.hub.replayingClients).toBe(0);
    await probe.close();
  } finally {
    restore();
    await ctx.close();
  }
});

it('yields to the event loop during a full replay so HTTP stays responsive (#797)', async () => {
  const ctx = await createTestApp();
  const restore = slowFeedSince(ctx, 20);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const expected = seedFeed(ctx, sessionId, 3000);
    const probe = await connect(ctx, await listen(ctx));
    probe.send({ op: 'hello', clientId: 'yielding', feedAfter: 0, feedEpoch: 'stale-epoch', subscribe: [] });
    const pending = ctx.app.inject({ method: 'GET', url: '/api/meta', headers: { cookie: ctx.cookie } });
    await expect.poll(() => ctx.hub.replayingClients, { timeout: 5000 }).toBe(1);
    const response = await pending;
    expect(response.statusCode).toBe(200);
    // 回放仍在进行时 HTTP 已经返回，说明事件循环被让出
    expect(ctx.hub.replayingClients).toBe(1);
    await expect.poll(() => feedFrames(probe).length, { timeout: 20_000 }).toBe(expected);
    expect(ctx.hub.replayingClients).toBe(0);
    expect(ctx.hub.replay.entries).toBeGreaterThanOrEqual(expected);
    await probe.close();
  } finally {
    restore();
    await ctx.close();
  }
});

it('forces a reset when the client cursor is ahead of the newest feed sequence (#797)', async () => {
  const ctx = await createTestApp({}, TEST_TOKEN, {}, { hubTiming: { pingIntervalMs: 20, deadAfterMs: 1000 } });
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    seedFeed(ctx, sessionId, 3);
    const base = await listen(ctx);
    const first = await connect(ctx, base);
    first.send({ op: 'hello', clientId: 'learn-epoch', feedAfter: 0, feedEpoch: 'stale-epoch', subscribe: [] });
    await expect.poll(() => first.frames.some(frame => frame.op === 'feed-reset'), { timeout: 5000 }).toBe(true);
    const reset = first.frames.find(frame => frame.op === 'feed-reset');
    if (reset?.op !== 'feed-reset') throw new Error('缺少 feed-reset');
    await first.close();

    const ahead = await connect(ctx, base);
    await expect.poll(() => ahead.frames.some(frame => frame.op === 'ping'), { timeout: 5000 }).toBe(true);
    ahead.send({ op: 'hello', clientId: 'ahead', feedAfter: ctx.store.maxFeedSeq() + 1000, feedEpoch: reset.epoch, subscribe: [] });
    await expect.poll(() => ahead.frames.some(frame => frame.op === 'feed-reset'), { timeout: 5000 }).toBe(true);
    expect(ahead.frames[0]).toMatchObject({ op: 'ping' });
    await ahead.close();

    const current = await connect(ctx, base);
    current.send({ op: 'hello', clientId: 'current', feedAfter: ctx.store.maxFeedSeq(), feedEpoch: reset.epoch, subscribe: [] });
    await expect.poll(() => current.frames.some(frame => frame.op === 'ping'), { timeout: 5000 }).toBe(true);
    expect(current.frames.some(frame => frame.op === 'feed-reset')).toBe(false);
    await current.close();
  } finally {
    await ctx.close();
  }
});

it('does not wait forever for a WebSocket drain event after a slow client resumes (#797)', async () => {
  const ctx = await createTestApp({}, TEST_TOKEN, {}, { hubTiming: { replayHighWaterBytes: 1 } });
  const restore = slowFeedSince(ctx, 10);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const expected = seedFeed(ctx, sessionId, 3_000);
    // Pause the client transport so the server's public bufferedAmount crosses
    // the replay high-water mark before the client starts reading again.
    const probe = await connect(ctx, await listen(ctx));
    probe.send({ op: 'hello', clientId: 'slow-browser', feedAfter: 0, feedEpoch: 'stale-epoch', subscribe: [] });
    await expect.poll(() => ctx.hub.replayingClients, { timeout: 5000 }).toBe(1);
    const resume = pauseClientReads(probe.socket);
    await new Promise(resolve => setTimeout(resolve, 100));
    resume();
    await expect.poll(() => feedFrames(probe).length, { timeout: 20_000 }).toBe(expected);
    expect(ctx.hub.replayingClients).toBe(0);
    await probe.close();
  } finally {
    restore();
    await ctx.close();
  }
});
