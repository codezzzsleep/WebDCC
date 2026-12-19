import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import type {
  AckMessage,
  ClientMessage,
  Command,
  DeltaMessage,
  EventMessage,
  FeedMessage,
  FeedPatch,
  ServerMessage,
  SnapshotMessage,
  StoredEvent,
  DshQuestionWaitRequest,
  UpdateMessage,
} from '@webdcc/protocol';
import { isAuthenticated, requestAuthority } from './auth.js';
import { isClientMessage } from '@webdcc/protocol';
import type { CommandDispatcher, DispatchResult } from './dispatcher.js';
import type { SessionManager } from './manager.js';
import type { Store } from './store.js';

interface PendingDelta {
  sessionId: string;
  itemKey: string;
  field: 'text' | 'output';
  chunks: string[];
  turnId?: string | null;
}

interface ClientState {
  id: string;
  socket: WebSocket;
  subs: Map<string, { afterSeq: number }>;
  pendingDeltas: Map<string, PendingDelta>;
  /** WebSocket message handlers are concurrent; serialize commands per client so a
   * model/access change is applied before the following send command. */
  commandQueue: Promise<void>;
  lastPong: number;
  /** 正在回放 feed / 历史事件：期间不按 pong 超时判死（#797） */
  replaying: boolean;
  /** 回放期间暂存的广播，回放结束后按序补发（#797） */
  outbox: ServerMessage[];
  /** 回放已送达的水位：补发时丢弃已被回放覆盖的消息（#797） */
  replayedFeedSeq: number;
  replayedEventSeq: Map<string, number>;
  replayStartedAt: number;
  replayEntries: number;
  replayMaxBatchMs: number;
  authorized: boolean;
  questionWaits: Map<string, { sessionId: string; questionId: string; requestId: string; controller: AbortController; timingOut?: boolean }>;
}

const PING_INTERVAL_MS = 15_000;
const DEAD_AFTER_MS = 35_000;
const DELTA_FLUSH_MS = 50;
const BACKFILL_LIMIT = 500;
/** 回放批大小：整段回放必须分批让出事件循环，否则心跳与 HTTP 会被饿死（#797） */
const REPLAY_BATCH = 100;
/** 套接字缓冲高水位：超过后等待 drain，避免一次性堆积整段回放（#797） */
const REPLAY_HIGH_WATER_BYTES = 1 << 20;

/** 心跳时序可注入，便于用极短窗口验证回放期间不被判死（#797） */
export interface HubTiming {
  pingIntervalMs?: number;
  deadAfterMs?: number;
}

interface ReplayMetrics {
  replays: number;
  entries: number;
  maxBatchMs: number;
  lastDurationMs: number;
}

export class LiveHub {
  private readonly feedEpoch = randomUUID();
  private readonly clients = new Set<ClientState>();
  private pingTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly pingIntervalMs: number;
  private readonly deadAfterMs: number;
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
  }

  attach(app: FastifyInstance): void {
    app.get('/api/ws', { websocket: true }, (socket, request) => {
      const authorized = isAuthenticated(this.token, request.headers.cookie, requestAuthority(request.headers, this.fallbackAuthority));
      const client: ClientState = {
        id: '',
        socket,
        subs: new Map(),
        pendingDeltas: new Map(),
        commandQueue: Promise.resolve(),
        lastPong: Date.now(),
        replaying: false,
        outbox: [],
        replayedFeedSeq: 0,
        replayedEventSeq: new Map(),
        replayStartedAt: 0,
        replayEntries: 0,
        replayMaxBatchMs: 0,
        authorized,
        questionWaits: new Map(),
      };
      this.clients.add(client);
      if (!authorized) {
        socket.close(1008, 'unauthorized');
        this.clients.delete(client);
        return;
      }
      socket.on('message', (raw: Buffer) => {
        void this.onMessage(client, raw.toString()).catch(() => socket.close(1011, 'message processing failed'));
      });
      socket.on('close', () => {
        this.releaseQuestionWaits(client);
        this.clients.delete(client);
      });
      socket.on('error', () => {
        this.releaseQuestionWaits(client);
        this.clients.delete(client);
      });
      client.lastPong = Date.now();
    });

    this.pingTimer = setInterval(() => this.heartbeat(), this.pingIntervalMs);
    this.pingTimer.unref?.();
    this.flushTimer = setInterval(() => this.flushDeltas(), DELTA_FLUSH_MS);
    this.flushTimer.unref?.();
    app.addHook('onClose', async () => {
      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      if (this.flushTimer !== null) clearInterval(this.flushTimer);
      for (const client of this.clients) { this.releaseQuestionWaits(client); client.socket.close(1001, 'server closing'); }
      this.clients.clear();
    });
  }

  private send(client: ClientState, message: ServerMessage): void {
    if (client.socket.readyState !== 1) return;
    client.socket.send(JSON.stringify(message));
  }

  private async onMessage(client: ClientState, raw: string): Promise<void> {
    let message: ClientMessage;
    try {
      const value: unknown = JSON.parse(raw);
      if (!isClientMessage(value)) { client.socket.close(1008, 'invalid message'); return; }
      message = value;
    } catch {
      return;
    }
    switch (message.op) {
      case 'hello': {
        client.id = message.clientId;
        // 同一连接的 hello / subscribe 与命令串行执行，避免并发回放互相打断（#797）
        const run = async (): Promise<void> => {
          // 游标越过服务端最新序号（feed 被清理或库被替换）时必须重置，
          // 否则客户端会静默停留在旧状态（#797）
          const resumable = message.feedEpoch === this.feedEpoch
            && Number.isFinite(message.feedAfter) && message.feedAfter >= 0
            && message.feedAfter <= this.store.maxFeedSeq();
          if (!resumable) this.send(client, { op: 'feed-reset', epoch: this.feedEpoch });
          this.beginReplay(client);
          try {
            await this.replayFeed(client, resumable ? message.feedAfter : 0);
            for (const item of message.subscribe) await this.subscribe(client, item.sessionId, item.afterSeq);
          } finally {
            this.endReplay(client);
          }
        };
        const queued = client.commandQueue.then(run, run);
        client.commandQueue = queued.catch(() => undefined);
        await queued;
        break;
      }
      case 'subscribe': {
        const run = async (): Promise<void> => {
          this.beginReplay(client);
          try {
            for (const item of message.subscribe) await this.subscribe(client, item.sessionId, item.afterSeq);
          } finally {
            this.endReplay(client);
          }
        };
        const queued = client.commandQueue.then(run, run);
        client.commandQueue = queued.catch(() => undefined);
        await queued;
        break;
      }
      case 'unsubscribe': {
        for (const sessionId of message.sessionIds) { client.subs.delete(sessionId); this.releaseQuestionWaits(client, sessionId); }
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
        const command = message.command as Command;
        const run = async (): Promise<void> => {
          const result = await this.dispatcher.dispatch(command);
          this.send(client, {
            op: 'ack',
            clientCommandId: command.clientCommandId,
            result: toAckResult(result),
          });
        };
        const queued = client.commandQueue.then(run, run);
        client.commandQueue = queued.catch(() => undefined);
        await queued;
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

  private toAckResultSafe = (result: DispatchResult): { ok: true; value?: unknown } | { ok: false; error: string; code?: string } =>
    toAckResult(result);

  private async replayFeed(client: ClientState, after: number): Promise<void> {
    let cursor = after;
    client.replayedFeedSeq = after;
    for (;;) {
      if (!this.clients.has(client) || client.socket.readyState !== 1) return;
      const batchStartedAt = Date.now();
      const batch = this.store.feedSince(cursor, REPLAY_BATCH);
      if (batch.length === 0) break;
      for (const entry of batch) {
        const message: FeedMessage = { op: 'feed', feedSeq: entry.feedSeq, sessionId: entry.sessionId, patch: entry.patch };
        this.send(client, message);
        cursor = entry.feedSeq;
      }
      client.replayedFeedSeq = cursor;
      client.replayEntries += batch.length;
      client.replayMaxBatchMs = Math.max(client.replayMaxBatchMs, Date.now() - batchStartedAt);
      if (batch.length < REPLAY_BATCH) break;
      await this.paceReplay(client);
    }
  }

  private async subscribe(client: ClientState, sessionId: string, afterSeq: number): Promise<void> {
    client.subs.set(sessionId, { afterSeq });
    const session = this.store.getSession(sessionId);
    if (session === undefined) return;
    const historicalThrough = afterSeq === 0 ? session.lastSeq : 0;
    let cursor = Math.max(0, Math.min(afterSeq, session.lastSeq));
    client.replayedEventSeq.set(sessionId, cursor);
    for (;;) {
      if (!this.clients.has(client) || client.socket.readyState !== 1) return;
      const batchStartedAt = Date.now();
      const events = this.store.listEvents(sessionId, { after: cursor, limit: BACKFILL_LIMIT });
      if (events.length === 0) break;
      for (const event of events) {
        const message: EventMessage = { op: 'event', event, ...(event.seq <= historicalThrough ? { history: true } : {}) };
        this.send(client, message);
        cursor = event.seq;
      }
      client.replayedEventSeq.set(sessionId, cursor);
      client.replayEntries += events.length;
      client.replayMaxBatchMs = Math.max(client.replayMaxBatchMs, Date.now() - batchStartedAt);
      if (events.length < BACKFILL_LIMIT) break;
      await this.paceReplay(client);
    }
    const hot = this.manager.hotSnapshot(sessionId);
    const snapshot: SnapshotMessage = { op: 'snapshot', sessionId, items: hot.items, throughSeq: cursor,
      ...(hot.recovery === undefined ? {} : { recovery: hot.recovery }),
      ...(hot.completed === undefined ? {} : { completed: hot.completed }),
      ...(hot.completedRecovery === undefined ? {} : { completedRecovery: hot.completedRecovery }) };
    this.flushClientDeltas(client, pending => pending.sessionId === sessionId);
    this.send(client, snapshot);
  }

  /** 回放开始：广播改为入队，避免与回放交错造成重复或乱序（#797） */
  private beginReplay(client: ClientState): void {
    client.replaying = true;
    client.outbox.length = 0;
    client.replayedFeedSeq = 0;
    client.replayedEventSeq.clear();
    client.replayStartedAt = Date.now();
    client.replayEntries = 0;
    client.replayMaxBatchMs = 0;
  }

  /** 回放结束：按水位去重后补发排队广播，并刷新心跳窗口（#797） */
  private endReplay(client: ClientState): void {
    client.replaying = false;
    // 回放期间可能长时间收不到 pong；给一个完整心跳窗口，避免回放一结束就被判死
    client.lastPong = Date.now();
    this.replayMetrics.replays += 1;
    this.replayMetrics.entries += client.replayEntries;
    this.replayMetrics.maxBatchMs = Math.max(this.replayMetrics.maxBatchMs, client.replayMaxBatchMs);
    this.replayMetrics.lastDurationMs = Date.now() - client.replayStartedAt;
    const queued = client.outbox.splice(0, client.outbox.length);
    for (const message of queued) {
      if (message.op === 'feed' && message.feedSeq <= client.replayedFeedSeq) continue;
      if (message.op === 'event' && message.event.seq <= (client.replayedEventSeq.get(message.event.sessionId) ?? 0)) continue;
      this.send(client, message);
    }
  }

  /** 广播出口：回放期间先入队（#797） */
  private deliver(client: ClientState, message: ServerMessage): void {
    if (client.replaying) { client.outbox.push(message); return; }
    this.send(client, message);
  }

  /** 分批让出事件循环，并在套接字缓冲过高时等待 drain（#797） */
  private async paceReplay(client: ClientState): Promise<void> {
    await new Promise<void>(resolve => { setImmediate(resolve); });
    while (client.socket.readyState === 1 && client.socket.bufferedAmount > REPLAY_HIGH_WATER_BYTES) {
      await new Promise<void>(resolve => {
        const done = (): void => {
          client.socket.off('drain', done);
          client.socket.off('close', done);
          client.socket.off('error', done);
          resolve();
        };
        client.socket.once('drain', done);
        client.socket.once('close', done);
        client.socket.once('error', done);
      });
    }
  }

  // ---------- 广播 ----------

  broadcastFeed(sessionId: string, patch: FeedPatch, feedSeq: number): void {
    const message: FeedMessage = { op: 'feed', feedSeq, sessionId, patch };
    for (const client of this.clients) this.deliver(client, message);
  }

  broadcastEvent(event: StoredEvent): void {
    const message: EventMessage = { op: 'event', event };
    for (const client of this.clients) {
      if (client.subs.has(event.sessionId)) {
        this.flushClientDeltas(client, pending => pending.sessionId === event.sessionId && pending.turnId === event.turnId &&
          (pending.itemKey === event.itemKey || event.kind === 'turn.completed'));
        this.deliver(client, message);
      }
    }
  }

  broadcastUpdate(sessionId: string, itemKey: string, data: unknown, turnId?: string | null): void {
    const message: UpdateMessage = { op: 'update', sessionId, itemKey, data, ...(turnId === undefined ? {} : { turnId }) };
    for (const client of this.clients) {
      if (client.subs.has(sessionId)) {
        this.flushClientDeltas(client, pending => pending.sessionId === sessionId && pending.itemKey === itemKey &&
          (turnId === undefined || pending.turnId === turnId));
        this.deliver(client, message);
      }
    }
  }

  /** 流式增量按 itemKey 每 50 ms 合并一次（SPEC 7.2） */
  broadcastDelta(sessionId: string, itemKey: string, field: 'text' | 'output', append: string, turnId?: string | null): void {
    for (const client of this.clients) {
      if (!client.subs.has(sessionId)) continue;
      const key = JSON.stringify([sessionId, turnId ?? null, itemKey, field]);
      const existing = client.pendingDeltas.get(key);
      if (existing === undefined) {
        client.pendingDeltas.set(key, { sessionId, itemKey, field, chunks: [append], ...(turnId === undefined ? {} : { turnId }) });
      } else {
        existing.chunks.push(append);
      }
    }
  }

  private flushDeltas(): void {
    for (const client of this.clients) {
      this.flushClientDeltas(client, () => true);
    }
  }

  private flushClientDeltas(client: ClientState, matches: (pending: PendingDelta) => boolean): void {
    for (const [key, pending] of client.pendingDeltas) {
      if (!matches(pending)) continue;
      const message: DeltaMessage = {
        op: 'delta',
        sessionId: pending.sessionId,
        itemKey: pending.itemKey,
        field: pending.field,
        append: pending.chunks.join(''),
        ...(pending.turnId === undefined ? {} : { turnId: pending.turnId }),
      };
      this.deliver(client, message);
      client.pendingDeltas.delete(key);
    }
  }

  private heartbeat(): void {
    const now = Date.now();
    for (const client of this.clients) {
      if (!client.replaying && now - client.lastPong > this.deadAfterMs) {
        client.socket.close(1001, 'heartbeat timeout');
        this.clients.delete(client);
        continue;
      }
      this.send(client, { op: 'ping' });
    }
  }

  get connectionCount(): number {
    return this.clients.size;
  }

  /** 回放观测（#797）：确认分批让出后单批阻塞时长 */
  get replay(): Readonly<ReplayMetrics> {
    return this.replayMetrics;
  }

  get replayingClients(): number {
    let count = 0;
    for (const client of this.clients) if (client.replaying) count += 1;
    return count;
  }

  /** 供测试用：主动断开所有连接（模拟网络切换） */
  dropAllConnections(): void {
    for (const client of this.clients) {
      client.socket.terminate();
      this.clients.delete(client);
    }
  }
}

function toAckResult(result: DispatchResult): AckMessage['result'] {
  return result.ok
    ? { ok: true, ...(result.value === undefined ? {} : { value: result.value }) }
    : { ok: false, error: result.error ?? 'unknown error', ...(result.code === undefined ? {} : { code: result.code }),
      ...(result.admitted === false ? { admitted: false } : {}) };
}
