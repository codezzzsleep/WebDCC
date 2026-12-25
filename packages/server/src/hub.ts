import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type {
  DshQuestionWaitRequest,
  FeedPatch,
  ServerMessage,
  StoredEvent,
  SubscribeItem,
} from '@webdcc/protocol';
import { isAuthenticated, requestAuthority } from './auth.js';
import { isClientMessage } from '@webdcc/protocol';
import type { CommandDispatcher, DispatchResult } from './dispatcher.js';
import type { SessionManager } from './manager.js';
import type { Store } from './store.js';

interface Frame {
  readonly serialized: string;
  readonly bytes: number;
}

interface QueuedFeed {
  readonly feedSeq: number;
  readonly frame: Frame;
}

// A batch can be shared only by recipients that saw the same first chunk.
interface DeltaBatch {
  itemKey: string;
  field: 'text' | 'output';
  turnId?: string | null;
  chunks: string[];
  bytes: number;
  frame?: Frame;
}

interface Stream {
  /** null is the global feed, undefined is the out-of-band control stream. */
  sessionId: string | null | undefined;
  generation: number;
  phase: 'replaying' | 'live';
  lastSeq: number;
  replay?: Generator<Frame, void>;
  next?: Frame;
  pending: Frame[];
}

interface ClientState {
  socket: WebSocket;
  subs: Map<string, Stream>;
  feed?: Stream;
  control: Stream;
  nextGeneration: number;
  pendingDeltas: Map<string, { generation: number; batch: DeltaBatch }>;
  ready: Set<Stream>;
  immediate?: NodeJS.Immediate;
  pressureTimer?: NodeJS.Timeout;
  replayTimer?: NodeJS.Timeout;
  pressureSince?: number;
  queuedBytes: number;
  queuedCount: number;
  replayBarrier: boolean;
  replayOutbox: QueuedFeed[];
  commandQueueCount: number;
  commandQueueBytes: number;
  closed: boolean;
  /** WebSocket message handlers are concurrent; serialize commands per client so a
   * model/access change is applied before the following send command. */
  commandQueue: Promise<void>;
  lastPong: number;
  authorized: boolean;
  questionWaits: Map<string, { sessionId: string; questionId: string; requestId: string; controller: AbortController; timingOut?: boolean }>;
}

const PING_INTERVAL_MS = 15_000;
const DEAD_AFTER_MS = 35_000;
const DELTA_FLUSH_MS = 50;
const SLICE_FRAMES = 64;
const SLICE_BYTES = 256 * 1024;
const SLICE_MS = 4;
const REPLAY_BATCH = 100;
const REPLAY_BACKPRESSURE_POLL_MS = 10;
const MAX_SUBSCRIPTIONS = 64;
const MAX_COMMAND_QUEUE_COUNT = 256;
const MAX_COMMAND_QUEUE_BYTES = 16 * 1024 * 1024;
const OUTBOUND_HIGH_WATER = 4 * 1024 * 1024;
const OUTBOUND_LOW_WATER = 1024 * 1024;
const OUTBOUND_STALLED_MS = 15_000;
// Only post-boundary broadcasts consume this backlog. History stays in SQLite.
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
const MAX_QUEUED_FRAMES = 16_384;
const performanceChannel = channel('webdcc.performance.v1');

/** 心跳和回放水位可注入，便于在短窗口中验证回放期间的服务行为。 */
export interface HubTiming {
  pingIntervalMs?: number;
  deadAfterMs?: number;
  replayHighWaterBytes?: number;
}

interface ReplayMetrics {
  replays: number;
  entries: number;
  maxBatchMs: number;
  lastDurationMs: number;
}

function encode(message: ServerMessage): Frame {
  const serialized = JSON.stringify(message);
  return { serialized, bytes: Buffer.byteLength(serialized) };
}

function safeCloseReason(reason: string): string {
  // Buffer.write stops at a complete UTF-8 code point.
  const bytes = Buffer.alloc(123);
  return bytes.toString('utf8', 0, bytes.write(reason));
}

export class LiveHub {
  private readonly feedEpoch = randomUUID();
  private readonly clients = new Set<ClientState>();
  private readonly subscribers = new Map<string, Set<ClientState>>();
  private readonly pendingDeltaClients = new Set<ClientState>();
  private pingTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly pingIntervalMs: number;
  private readonly deadAfterMs: number;
  private readonly replayHighWaterBytes: number;
  private readonly replayMetrics: ReplayMetrics = { replays: 0, entries: 0, maxBatchMs: 0, lastDurationMs: 0 };

  constructor(
    private readonly store: Store,
    private readonly manager: SessionManager,
    private readonly dispatcher: CommandDispatcher,
    private readonly token: string,
    private readonly fallbackAuthority = '127.0.0.1:0',
    timing: HubTiming = {},
  ) {
    this.pingIntervalMs = timing.pingIntervalMs ?? PING_INTERVAL_MS;
    this.deadAfterMs = timing.deadAfterMs ?? DEAD_AFTER_MS;
    this.replayHighWaterBytes = timing.replayHighWaterBytes ?? 1 << 20;
  }

  attach(app: FastifyInstance): void {
    app.get('/api/ws', { websocket: true }, (socket, request) => {
      const authorized = isAuthenticated(this.token, request.headers.cookie, requestAuthority(request.headers, this.fallbackAuthority));
      const client: ClientState = {
        socket,
        subs: new Map(),
        control: { sessionId: undefined, generation: 0, phase: 'live', lastSeq: 0, pending: [] },
        nextGeneration: 0,
        pendingDeltas: new Map(),
        ready: new Set(),
        queuedBytes: 0,
        queuedCount: 0,
        replayBarrier: false,
        replayOutbox: [],
        commandQueueCount: 0,
        commandQueueBytes: 0,
        closed: false,
        commandQueue: Promise.resolve(),
        lastPong: Date.now(),
        authorized,
        questionWaits: new Map(),
      };
      this.clients.add(client);
      if (!authorized) {
        this.closeClient(client, 1008, 'unauthorized');
        return;
      }
      socket.on('message', (raw: Buffer) => {
        void this.onMessage(client, raw.toString()).catch(() => this.closeClient(client, 1011, 'message processing failed'));
      });
      socket.on('close', () => this.cleanupClient(client));
      socket.on('error', () => this.closeClient(client, 1011, 'WebSocket transport error'));
    });

    this.pingTimer = setInterval(() => this.heartbeat(), this.pingIntervalMs);
    this.pingTimer.unref?.();
    this.flushTimer = setInterval(() => this.flushDeltas(), DELTA_FLUSH_MS);
    this.flushTimer.unref?.();
    app.addHook('onClose', async () => {
      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      if (this.flushTimer !== null) clearInterval(this.flushTimer);
      for (const client of [...this.clients]) this.closeClient(client, 1001, 'server closing');
    });
  }

  private active(client: ClientState, stream: Stream): boolean {
    if (client.closed || client.socket.readyState !== 1) return false;
    const current = stream.sessionId === undefined ? client.control :
      stream.sessionId === null ? client.feed : client.subs.get(stream.sessionId);
    return current?.generation === stream.generation;
  }

  private send(client: ClientState, message: ServerMessage): void {
    this.deliver(client, client.control, encode(message));
  }

  private deliver(client: ClientState, stream: Stream, frame: Frame): void {
    if (!this.active(client, stream)) return;
    if (stream.phase === 'live' && !stream.pending.length && !this.underPressure(client)) {
      this.write(client, stream, frame);
      return;
    }
    // Keep the whole stream or disconnect for a cursor-based retry. Never evict
    // individual events. A single oversized frame is allowed its own slot.
    if (client.queuedCount >= MAX_QUEUED_FRAMES ||
        (client.queuedCount > 0 && client.queuedBytes + frame.bytes > MAX_QUEUED_BYTES)) {
      this.reportPressure(client, 1013);
      this.closeClient(client, 1013, 'WebSocket backlog full');
      return;
    }
    stream.pending.push(frame);
    client.queuedBytes += frame.bytes;
    client.queuedCount++;
    client.ready.add(stream);
    this.schedule(client);
  }

  private write(client: ClientState, stream: Stream, frame: Frame): void {
    if (!this.active(client, stream)) return;
    try {
      client.socket.send(frame.serialized, error => {
        if (error) this.closeClient(client, 1011, 'WebSocket send failed');
      });
    } catch {
      this.closeClient(client, 1011, 'WebSocket send failed');
      return;
    }
    if (!client.closed) this.underPressure(client);
  }

  private reportPressure(client: ClientState, closeCode: number): void {
    performanceChannel.publish({ kind: 'ws-pressure', bytes: client.socket.bufferedAmount,
      durationMs: client.pressureSince === undefined ? 0 : Math.max(0, Date.now() - client.pressureSince),
      queuedBytes: client.queuedBytes, queuedFrames: client.queuedCount, closeCode });
  }

  private underPressure(client: ClientState): boolean {
    if (client.pressureSince !== undefined) return true;
    if (client.socket.bufferedAmount < OUTBOUND_HIGH_WATER) return false;
    client.pressureSince = Date.now();
    this.reportPressure(client, 0);
    const poll = (): void => {
      if (client.closed || client.pressureSince === undefined) return;
      if (client.socket.bufferedAmount <= OUTBOUND_LOW_WATER) {
        this.reportPressure(client, 0);
        client.pressureSince = undefined;
        client.pressureTimer = undefined;
        this.schedule(client);
      } else if (Date.now() - client.pressureSince >= OUTBOUND_STALLED_MS) {
        this.reportPressure(client, 1013);
        this.closeClient(client, 1013, 'WebSocket client too slow');
      } else {
        client.pressureTimer = setTimeout(poll, 25);
        client.pressureTimer.unref();
      }
    };
    poll();
    return true;
  }

  private schedule(client: ClientState): void {
    if (client.closed || !client.ready.size || client.immediate || client.replayTimer || client.pressureSince !== undefined) return;
    client.immediate = setImmediate(() => {
      client.immediate = undefined;
      try {
        this.drain(client);
      } catch {
        this.closeClient(client, 1011, 'WebSocket replay failed');
      }
    });
  }

  private hasReplayStreams(client: ClientState): boolean {
    return client.feed?.phase === 'replaying' || [...client.subs.values()].some(stream => stream.phase === 'replaying');
  }

  private isReplaying(client: ClientState): boolean {
    return client.replayBarrier || this.hasReplayStreams(client);
  }

  private beginReplay(client: ClientState, clearOutbox: boolean): void {
    client.replayBarrier = true;
    if (!clearOutbox) return;
    for (const queued of client.replayOutbox) {
      client.queuedBytes -= queued.frame.bytes;
      client.queuedCount--;
    }
    client.replayOutbox.length = 0;
  }

  private queueReplayFeed(client: ClientState, feedSeq: number, frame: Frame): void {
    const feed = client.feed;
    const lastQueued = client.replayOutbox.at(-1)?.feedSeq ?? feed?.lastSeq ?? 0;
    if (feedSeq <= lastQueued) return;
    if (client.queuedCount >= MAX_QUEUED_FRAMES ||
        (client.queuedCount > 0 && client.queuedBytes + frame.bytes > MAX_QUEUED_BYTES)) {
      this.reportPressure(client, 1013);
      this.closeClient(client, 1013, 'WebSocket backlog full');
      return;
    }
    client.replayOutbox.push({ feedSeq, frame });
    client.queuedBytes += frame.bytes;
    client.queuedCount++;
  }

  private finishReplay(client: ClientState): void {
    if (!client.replayBarrier || this.hasReplayStreams(client)) return;
    client.replayBarrier = false;
    client.lastPong = Date.now();
    const queued = client.replayOutbox.splice(0, client.replayOutbox.length);
    const feed = client.feed;
    const target = feed && this.active(client, feed) ? feed : client.control;
    for (const item of queued) {
      client.queuedBytes -= item.frame.bytes;
      client.queuedCount--;
      if (feed && item.feedSeq <= feed.lastSeq) continue;
      if (feed) feed.lastSeq = item.feedSeq;
      // Re-enter the normal delivery path so a newly saturated socket keeps
      // the remaining feed frames in its bounded per-stream queue instead of
      // dropping them after the replay barrier is lifted.
      this.deliver(client, target, item.frame);
      if (client.closed) break;
    }
  }

  /** Yield while the public WebSocket buffer is above the replay water mark.
   * `ws` does not expose a stable drain event, so polling keeps this bounded
   * path independent from private transport internals and resumes promptly. */
  private pauseReplay(client: ClientState): void {
    if (client.closed || client.replayTimer) return;
    const poll = (): void => {
      client.replayTimer = undefined;
      if (client.closed || client.socket.readyState !== 1) return;
      if (this.hasReplayStreams(client) && client.socket.bufferedAmount > this.replayHighWaterBytes) {
        client.replayTimer = setTimeout(poll, REPLAY_BACKPRESSURE_POLL_MS);
        client.replayTimer.unref?.();
        return;
      }
      this.schedule(client);
    };
    client.replayTimer = setTimeout(poll, REPLAY_BACKPRESSURE_POLL_MS);
    client.replayTimer.unref?.();
  }

  // A single cooperative budget per connection, even for multi-session hello.
  // The iterator is advanced only while writable. Control frames bypass history.
  private drain(client: ClientState): void {
    const wasReplaying = this.isReplaying(client);
    const started = performance.now();
    let frames = 0;
    let bytes = 0;
    let replaying = false;
    while (client.ready.size && !client.closed && !this.underPressure(client)) {
      const stream = client.ready.has(client.control) ? client.control : client.ready.values().next().value!;
      if (!this.active(client, stream)) {
        this.cancelStream(client, stream);
        continue;
      }
      if (stream.phase === 'replaying' && client.socket.bufferedAmount > this.replayHighWaterBytes) {
        this.pauseReplay(client);
        break;
      }
      replaying ||= stream.phase === 'replaying';
      if (stream.replay && !stream.next) {
        const step = stream.replay.next();
        if (step.done) stream.replay = undefined;
        else stream.next = step.value;
      }
      // Seal the final delta batch before lifting this generation's barrier.
      if (stream.phase === 'replaying' && !stream.next && !stream.pending.length && typeof stream.sessionId === 'string') {
        this.flushDelta(client, stream.sessionId);
      }
      const frame = stream.next ?? stream.pending[0];
      if (!frame) {
        client.ready.delete(stream);
        stream.phase = 'live';
        continue;
      }
      // A frame larger than the slice (even larger than high water) gets a
      // slice to itself. Pressure is measured on actual writes, never estimates.
      if (frames && bytes + frame.bytes > SLICE_BYTES) break;
      if (stream.next) stream.next = undefined;
      else {
        stream.pending.shift();
        client.queuedBytes -= frame.bytes;
        client.queuedCount--;
      }
      this.write(client, stream, frame);
      frames++;
      bytes += frame.bytes;
      if (frames >= SLICE_FRAMES || bytes >= SLICE_BYTES || performance.now() - started >= SLICE_MS) break;
    }
    if (replaying) performanceChannel.publish({ kind: 'ws-replay', durationMs: performance.now() - started, bytes, frames });
    this.finishReplay(client);
    if (wasReplaying && !this.isReplaying(client)) client.lastPong = Date.now();
    this.schedule(client);
  }

  private cancelStream(client: ClientState, stream: Stream): void {
    client.ready.delete(stream);
    if (!client.ready.size && client.immediate) {
      clearImmediate(client.immediate);
      client.immediate = undefined;
    }
    stream.replay = undefined;
    stream.next = undefined;
    for (const frame of stream.pending) client.queuedBytes -= frame.bytes;
    client.queuedCount -= stream.pending.length;
    stream.pending.length = 0;
  }

  private removeSubscription(client: ClientState, sessionId: string, finish = true): void {
    const stream = client.subs.get(sessionId);
    if (stream) this.cancelStream(client, stream);
    client.subs.delete(sessionId);
    client.pendingDeltas.delete(sessionId);
    if (!client.pendingDeltas.size) this.pendingDeltaClients.delete(client);
    const members = this.subscribers.get(sessionId);
    members?.delete(client);
    if (!members?.size) this.subscribers.delete(sessionId);
    if (finish) this.finishReplay(client);
  }

  private closeClient(client: ClientState, code: number, reason: string): void {
    if (client.closed) return;
    this.cleanupClient(client);
    if (client.socket.readyState === 1) client.socket.close(code, safeCloseReason(reason));
  }

  private cleanupClient(client: ClientState): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    if (client.pressureTimer) clearTimeout(client.pressureTimer);
    if (client.replayTimer) clearTimeout(client.replayTimer);
    if (client.feed) this.cancelStream(client, client.feed);
    this.cancelStream(client, client.control);
    for (const sessionId of client.subs.keys()) this.removeSubscription(client, sessionId);
    for (const queued of client.replayOutbox) {
      client.queuedBytes -= queued.frame.bytes;
      client.queuedCount--;
    }
    client.replayOutbox.length = 0;
    client.replayBarrier = false;
    this.releaseQuestionWaits(client);
  }

  private async onMessage(client: ClientState, raw: string): Promise<void> {
    if (client.closed) return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      this.closeClient(client, 1008, 'invalid JSON');
      return;
    }
    if (!isClientMessage(message)) {
      this.closeClient(client, 1008, 'invalid message');
      return;
    }
    switch (message.op) {
      case 'hello': {
        this.beginReplay(client, true);
        if (client.feed) this.cancelStream(client, client.feed);
        const throughSeq = this.store.maxFeedSeq();
        // A cursor is resumable only when it belongs to this hub epoch and is
        // within the retained feed range. An ahead cursor otherwise leaves a
        // restored client silently idle after a database replacement or
        // compaction.
        const resumable = message.feedEpoch === this.feedEpoch
          && Number.isFinite(message.feedAfter) && message.feedAfter >= 0
          && message.feedAfter <= throughSeq;
        const reset = !resumable;
        client.feed = this.startReplay(client, null, throughSeq,
          this.replayFeed(resumable ? message.feedAfter : 0, throughSeq, reset));
        this.subscribe(client, message.subscribe);
        this.finishReplay(client);
        break;
      }
      case 'subscribe': {
        this.beginReplay(client, !client.replayBarrier);
        this.subscribe(client, message.subscribe);
        this.finishReplay(client);
        break;
      }
      case 'unsubscribe': {
        for (const sessionId of message.sessionIds) {
          this.removeSubscription(client, sessionId);
          this.releaseQuestionWaits(client, sessionId);
        }
        break;
      }
      case 'dsh-question-wait': {
        await this.questionWait(client, message);
        break;
      }
      case 'pong': {
        client.lastPong = Date.now();
        break;
      }
      case 'command': {
        const bytes = Buffer.byteLength(raw);
        if (client.commandQueueCount >= MAX_COMMAND_QUEUE_COUNT || client.commandQueueBytes + bytes > MAX_COMMAND_QUEUE_BYTES) {
          this.closeClient(client, 1008, 'command queue limit exceeded');
          return;
        }
        const command = message.command;
        client.commandQueueCount++;
        client.commandQueueBytes += bytes;
        client.commandQueue = client.commandQueue.then(async () => {
          const result = await this.dispatcher.dispatch(command);
          this.send(client, { op: 'ack', clientCommandId: command.clientCommandId, result: toAckResult(result) });
        }).catch(() => this.closeClient(client, 1011, 'command processing failed')).finally(() => {
          client.commandQueueCount--;
          client.commandQueueBytes -= bytes;
        });
        break;
      }
      default:
        break;
    }
  }

  private releaseQuestionWaits(client: ClientState, sessionId?: string): void {
    for (const [id, wait] of [...client.questionWaits]) if (sessionId === undefined || wait.sessionId === sessionId) {
      client.questionWaits.delete(id); wait.controller.abort();
    }
  }

  private async questionWait(client: ClientState, message: DshQuestionWaitRequest): Promise<void> {
    const response = (result: Extract<ServerMessage, { op: 'dsh-question-wait' }>['result']): void => this.send(client, {
      op: 'dsh-question-wait', requestId: message.requestId, sessionId: message.sessionId, questionId: message.questionId, result,
    });
    try {
      if (!client.authorized || !client.subs.has(message.sessionId)) throw new Error('请先订阅此问题的会话');
      if (message.action === 'claim') {
        if ([...client.questionWaits.values()].some(wait => wait.sessionId === message.sessionId && wait.questionId === message.questionId)) throw new Error('此浏览器已在核对该问题的等待');
        const claimId = randomUUID(); const controller = new AbortController();
        const wait = { sessionId: message.sessionId, questionId: message.questionId, requestId: message.requestId, controller };
        client.questionWaits.set(claimId, wait);
        try {
          const opening = await this.manager.claimDshQuestionWait(message.sessionId, message.questionId, controller.signal);
          if (opening === undefined || controller.signal.aborted || !client.subs.has(message.sessionId)) throw new Error('原生前台等待已结束，请核对问题状态');
          response({ kind: 'claim', claimId, callId: opening.callId, remainingMs: opening.remainingMs });
          void opening.closed.then(() => {
            if (client.questionWaits.get(claimId) !== wait) return;
            client.questionWaits.delete(claimId); controller.abort();
            response({ kind: 'ended', claimId });
          });
        } catch (error) { client.questionWaits.delete(claimId); controller.abort(); throw error; }
      } else {
        const wait = client.questionWaits.get(message.claimId);
        if (wait?.sessionId !== message.sessionId || wait.questionId !== message.questionId || wait.controller.signal.aborted) throw new Error('前台等待不属于当前浏览器连接');
        if (message.action === 'timeout') {
          if (wait.timingOut) throw new Error('本次前台超时已提交，等待原生状态');
          wait.timingOut = true;
          try { await this.manager.timeoutDshQuestion(message.sessionId, message.questionId, wait.controller.signal); }
          catch (error) { client.questionWaits.delete(message.claimId); wait.controller.abort(); throw error; }
          response({ kind: 'submitted', claimId: message.claimId });
        } else {
          client.questionWaits.delete(message.claimId); wait.controller.abort();
          response({ kind: 'submitted', claimId: message.claimId });
        }
      }
    } catch (error) { response({ kind: 'error', error: error instanceof Error ? error.message : String(error) }); }
  }

  private startReplay(client: ClientState, sessionId: string | null, throughSeq: number, replay: Generator<Frame, void>): Stream {
    const stream: Stream = { sessionId, generation: ++client.nextGeneration, phase: 'replaying',
      lastSeq: throughSeq, replay, pending: [] };
    client.ready.add(stream);
    this.schedule(client);
    return stream;
  }

  private *replayFeed(cursor: number, throughSeq: number, reset: boolean): Generator<Frame, void> {
    const started = Date.now();
    let entriesSent = 0;
    let maxBatchMs = 0;
    try {
      if (reset) yield encode({ op: 'feed-reset', epoch: this.feedEpoch });
      while (cursor < throughSeq) {
        const batchStarted = Date.now();
        // Keep database work bounded. The stream scheduler yields between
        // batches, allowing pings and HTTP requests to run during a replay.
        const entries = this.store.feedSince(cursor, REPLAY_BATCH);
        maxBatchMs = Math.max(maxBatchMs, Date.now() - batchStarted);
        if (!entries.length) return; // Compaction can leave holes, including the tail.
        for (const entry of entries) {
          if (entry.feedSeq > throughSeq) return;
          if (entry.feedSeq <= cursor) throw new Error('non-advancing feed cursor');
          cursor = entry.feedSeq;
          entriesSent++;
          yield encode({ op: 'feed', feedSeq: cursor, sessionId: entry.sessionId, patch: entry.patch });
        }
      }
    } finally {
      this.replayMetrics.replays += 1;
      this.replayMetrics.entries += entriesSent;
      this.replayMetrics.maxBatchMs = Math.max(this.replayMetrics.maxBatchMs, maxBatchMs);
      this.replayMetrics.lastDurationMs = Date.now() - started;
    }
  }

  private subscribe(client: ClientState, items: SubscribeItem[]): void {
    // Bind every requested session before yielding, including those behind a
    // long feed replay. An unsubscribe can cancel even an unstarted job.
    for (const [sessionId, afterSeq] of new Map(items.map(item => [item.sessionId, item.afterSeq]))) {
      const session = this.store.getSession(sessionId);
      if (!session) {
        this.removeSubscription(client, sessionId, false);
        this.releaseQuestionWaits(client, sessionId);
        continue;
      }
      if (!client.subs.has(sessionId) && client.subs.size >= MAX_SUBSCRIPTIONS) {
        this.closeClient(client, 1008, 'subscription limit exceeded');
        return;
      }
      const throughSeq = session.lastSeq;
      const hot = this.manager.hotSnapshot(sessionId);
      // The manager returns references to mutable hot items. Serialize now,
      // before any setImmediate, so later deltas cannot apply twice.
      const snapshot = encode({ op: 'snapshot', sessionId, throughSeq, items: hot.items,
        recovery: hot.recovery, completed: hot.completed, completedRecovery: hot.completedRecovery });
      this.removeSubscription(client, sessionId, false);
      const stream = this.startReplay(client, sessionId, throughSeq,
        this.replaySession(sessionId, afterSeq, throughSeq, snapshot));
      client.subs.set(sessionId, stream);
      let members = this.subscribers.get(sessionId);
      if (!members) this.subscribers.set(sessionId, members = new Set());
      members.add(client);
    }
  }

  private *replaySession(sessionId: string, afterSeq: number, throughSeq: number, snapshot: Frame): Generator<Frame, void> {
    let cursor = Math.min(afterSeq, throughSeq);
    while (cursor < throughSeq) {
      const events = this.store.listEvents(sessionId, { after: cursor, before: throughSeq + 1, limit: SLICE_FRAMES });
      if (!events.length) throw new Error('incomplete session replay');
      for (const event of events) {
        if (event.seq !== cursor + 1 || event.seq > throughSeq) throw new Error('non-contiguous session replay');
        cursor = event.seq;
        yield encode({ op: 'event', event, history: afterSeq === 0 ? true : undefined });
      }
    }
    yield snapshot;
  }

  // ---------- 广播 ----------

  broadcastFeed(sessionId: string, patch: FeedPatch, feedSeq: number): void {
    if (!this.clients.size) return;
    const frame = encode({ op: 'feed', feedSeq, sessionId, patch });
    for (const client of this.clients) {
      // During the complete hello/subscribe boundary, only feed broadcasts
      // are held back. Control responses and session replay retain their own
      // stream ordering and are never placed in this outbox.
      if (client.replayBarrier && client.feed) {
        this.queueReplayFeed(client, feedSeq, frame);
        continue;
      }
      const stream = client.feed;
      if (!stream || feedSeq <= stream.lastSeq) continue;
      stream.lastSeq = feedSeq;
      this.deliver(client, stream, frame);
    }
  }

  broadcastEvent(event: StoredEvent): void {
    const members = this.subscribers.get(event.sessionId);
    if (!members) return;
    const frame = encode({ op: 'event', event });
    for (const client of members) {
      const stream = client.subs.get(event.sessionId);
      if (!stream || event.seq <= stream.lastSeq) continue;
      if (event.seq !== stream.lastSeq + 1) {
        this.closeClient(client, 1011, 'session event sequence gap');
        continue;
      }
      stream.lastSeq = event.seq;
      this.flushDelta(client, event.sessionId);
      this.deliver(client, stream, frame);
    }
  }

  broadcastUpdate(sessionId: string, itemKey: string, data: unknown, turnId?: string | null): void {
    const members = this.subscribers.get(sessionId);
    if (!members) return;
    const frame = encode({ op: 'update', sessionId, itemKey, data, turnId });
    for (const client of members) {
      const stream = client.subs.get(sessionId);
      if (!stream) continue;
      this.flushDelta(client, sessionId);
      this.deliver(client, stream, frame);
    }
  }

  /** Only adjacent chunks may coalesce. Interleaved items retain wire order. */
  broadcastDelta(sessionId: string, itemKey: string, field: 'text' | 'output', append: string, turnId?: string | null): void {
    const members = this.subscribers.get(sessionId);
    if (!members) return;
    const bytes = Buffer.byteLength(append);
    const batches = new Set<DeltaBatch>();
    let fresh: DeltaBatch | undefined;
    for (const client of members) {
      const stream = client.subs.get(sessionId);
      if (!stream || !this.active(client, stream)) continue;
      const pending = client.pendingDeltas.get(sessionId);
      let batch = pending?.batch;
      if (batch && (batch.frame || pending?.generation !== stream.generation || batch.itemKey !== itemKey ||
          batch.turnId !== turnId || batch.field !== field || batch.bytes + bytes > SLICE_BYTES || batch.chunks.length >= 1024)) {
        this.flushDelta(client, sessionId);
        batch = undefined;
      }
      if (!batch) {
        if (!this.active(client, stream)) continue;
        batch = fresh ??= { itemKey, field, turnId, chunks: [], bytes: 0 };
        client.pendingDeltas.set(sessionId, { generation: stream.generation, batch });
        this.pendingDeltaClients.add(client);
      }
      batches.add(batch);
    }
    for (const batch of batches) {
      batch.chunks.push(append);
      batch.bytes += bytes;
    }
  }

  private flushDeltas(): void {
    for (const client of this.pendingDeltaClients) {
      for (const sessionId of client.pendingDeltas.keys()) this.flushDelta(client, sessionId);
    }
  }

  private flushDelta(client: ClientState, sessionId: string): void {
    const pending = client.pendingDeltas.get(sessionId);
    if (!pending) return;
    client.pendingDeltas.delete(sessionId);
    if (!client.pendingDeltas.size) this.pendingDeltaClients.delete(client);
    const stream = client.subs.get(sessionId);
    if (!stream || stream.generation !== pending.generation || !this.active(client, stream)) return;
    const batch = pending.batch;
    batch.frame ??= encode({ op: 'delta', sessionId, itemKey: batch.itemKey, field: batch.field,
      turnId: batch.turnId, append: batch.chunks.join('') });
    this.deliver(client, stream, batch.frame);
  }

  private heartbeat(): void {
    const now = Date.now();
    for (const client of this.clients) {
      // A browser may be busy applying a large replay and cannot answer pings
      // until its main thread yields. Keep sending pings, but defer timeout
      // enforcement until the replay boundary has completed.
      if (!this.isReplaying(client) && now - client.lastPong > this.deadAfterMs) {
        this.closeClient(client, 1001, 'heartbeat timeout');
        continue;
      }
      this.send(client, { op: 'ping' });
    }
  }

  get connectionCount(): number {
    return this.clients.size;
  }

  /** 回放观测，供服务端健康测试确认批量回放确实让出了事件循环。 */
  get replay(): Readonly<ReplayMetrics> {
    return this.replayMetrics;
  }

  get replayingClients(): number {
    let count = 0;
    for (const client of this.clients) if (this.isReplaying(client)) count++;
    return count;
  }

  /** 供测试用：主动断开所有连接（模拟网络切换） */
  dropAllConnections(): void {
    for (const client of this.clients) {
      this.cleanupClient(client);
      client.socket.terminate();
    }
  }
}

function toAckResult(result: DispatchResult): { ok: true; value?: unknown } | { ok: false; error: string; code?: string; admitted?: false } {
  return result.ok
    ? { ok: true, ...(result.value === undefined ? {} : { value: result.value }) }
    : { ok: false, error: result.error ?? 'unknown error', ...(result.code === undefined ? {} : { code: result.code }),
      ...(result.admitted === false ? { admitted: false } : {}) };
}
