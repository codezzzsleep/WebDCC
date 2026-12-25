/** 全局状态：会话、事件、进行中条目、草稿、发件箱（SPEC 7.4、7.5） */
import type { Command, EventData, EventKind, OpenItem, ServerMessage, SessionDto, StoredEvent, TurnView, QueuedInput, PermissionState, InputContent, InputIntent, SlashControlRequest, NativeActionResponse, QueueSnapshot } from '@webdcc/protocol';
import type { DshApprovalRecoveryView, DshQuestionRecoveryView } from '@webdcc/protocol';
import type { HotObservation, HotRecovery } from '@webdcc/protocol';
import type { CompletedRecovery, RecoveredCompletion } from '@webdcc/protocol';
import { isInputContent, isQueueInputReorderable, isValidEventData, publicInputContent, reduceTurn, ulid } from '@webdcc/protocol';
import { api } from './api.js';
import { completeRecentEventPage } from './recent-event-history.js';
import { FeedCheckpoint } from './feed-checkpoint.js';
import { cache, type CachedCommand, type CachedSession } from './db.js';
import { SyncConnection, type ConnectionState } from './connection.js';
import { InputPreparationStore } from './input-preparation-store.js';
import { UploadController } from './upload-controller.js';
import { SyncedInputDraftStore } from './synced-input-draft-store.js';
import { DshQuestionWaits } from './dsh-question-waits.js';
import type { PreparedPart } from './composer-input-controller.js';
import { CachedEventCoverage } from './event-coverage.js';
import { boundStreamingItem, appendStreamingItem, type StreamTruncation } from '@webdcc/protocol';
import { OlderEventHistory, type OlderHistoryState } from './older-event-history.js';

export interface SessionMeta {
  id: string;
  workspaceId: string;
  agent: string;
  title?: string;
  nativeId?: string;
  conversation?: SessionDto['conversation'];
  historyProjection?: SessionDto['historyProjection'];
  status: 'idle' | 'running' | 'waiting' | 'error';
  updatedAt: string;
  lastUsedAt?: string;
  pinned?: boolean;
  archived?: boolean;
  providerId?: string | null;
  model?: string;
  reasoningEffort?: string;
  accessMode?: string;
  permissions?: PermissionState;
  createdAt?: string;
  lastSeq?: number;
  /** 接续会话的上一棒 */
  parentId?: string;
  handoffKind?: SessionDto['handoffKind'];
}

export interface HotItem {
  truncated?: StreamTruncation;
  itemKey: string;
  kind: EventKind;
  data: unknown;
  turnId?: string | null;
  observation?: HotObservation;
}

const hotKey = (turnId: string | null | undefined, itemKey: string): string => JSON.stringify([turnId ?? null, itemKey]);
function hotEntry(map: Map<string, HotItem>, itemKey: string, turnId: string | null | undefined): HotItem | undefined {
  if (turnId !== undefined) return map.get(hotKey(turnId, itemKey));
  // Legacy frames can update legacy items only. Their missing identity must
  // not be inferred from whichever scoped item is currently visible.
  const legacy = map.get(hotKey(undefined, itemKey));
  return legacy?.turnId === undefined ? legacy : undefined;
}

export interface PendingMessage {
  clientCommandId: string;
  text: string;
  at: string;
  status: 'pending' | 'queued' | 'sent' | 'failed' | 'uncertain';
  turnId?: string;
  images?: string[];
  contentParts?: InputContent;
  error?: string;
}

export interface TurnModel extends TurnView {
  events: StoredEvent[];
  hot: HotItem[];
  /** Legacy event handles used by non-timeline panels during migration. */
  legacyUser?: StoredEvent;
  started?: StoredEvent;
  completed?: StoredEvent;
  pending?: PendingMessage;
}

export interface InteractionSubmission {
  commandId: string;
  status: 'pending' | 'collected' | 'queued' | 'sent' | 'failed' | 'uncertain';
  error?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

type TurnGroup = Pick<TurnModel, 'turnId' | 'events' | 'legacyUser' | 'started' | 'completed'>;
type OutboxEntry = {
  command: Command; status: PendingMessage['status']; durable: boolean; createdAt: number;
  error?: string; guarded?: boolean;
};
// Stored in the existing schemaless outbox value. A reload between dispatch
// and terminal ACK persistence must not interpret the row as unsent.
type OutboxRecord = CachedCommand & { dispatchAttempted?: true };

function restoreOutboxEntry(record: OutboxRecord): OutboxEntry {
  const command = record.command as Command;
  const entry: OutboxEntry = { command, status: record.status, durable: true, createdAt: record.createdAt,
    guarded: record.dispatchAttempted, error: record.error };
  if (record.status !== 'pending') return entry;

  if (record.sensitive) {
    // Only a redacted receipt survives reload. The user must supply a fresh answer.
    entry.status = 'failed';
  } else if (command.op === 'interrupt') {
    // The server deduplicates the original ID and checks both createdAt and
    // expectedTurnId. A bound Stop can safely replay, never targeting a new turn.
    if (!command.expectedTurnId) {
      entry.status = 'failed';
      entry.error = '之前的停止请求缺少轮次信息，请对当前轮次重新操作';
    }
  } else if (entry.guarded) {
    entry.status = 'uncertain';
    entry.error = '上次命令的执行结果尚未确认，请先核对';
  }
  return entry;
}

const MAX_RETRY_EVENTS = 512;
const MAX_INACTIVE_SESSIONS = 8;
const GAP_DELAY_MS = 1500;
const MAX_GAP_REPAIRS = 3;

export class AppStore {
  private sessionCreationCommands = new Map<string, string>();
  private creating = new Map<string, { payload: string; result: Promise<string> }>();
  private slashControlRequests = new Map<string, { request: SlashControlRequest; response: NativeActionResponse }>();
  requestSlashControl(sessionId: string, request: SlashControlRequest, response: NativeActionResponse): void { this.slashControlRequests.set(sessionId, { request, response }); this.notify(); }
  getSlashControlRequest(sessionId: string) { return this.slashControlRequests.get(sessionId); }
  clearSlashControlRequest(sessionId: string): void { this.slashControlRequests.delete(sessionId); this.notify(); }
  getSessionCreationCommand(sessionId: string): string | undefined { return this.sessionCreationCommands.get(sessionId); }
  private nativeCommandRequests = new Map<string, { line: string; id: string }>();
  requestNativeCommand(sessionId: string, line: string): void {
    this.nativeCommandRequests.set(sessionId, { line, id: ulid() }); this.notify();
  }
  getNativeCommandRequest(sessionId: string): { line: string; id: string } | undefined { return this.nativeCommandRequests.get(sessionId); }
  private sessions = new Map<string, SessionMeta>();
  private sortedSessions?: SessionMeta[];
  private inactiveSessions = new Set<string>();
  private initialization?: Promise<void>;
  private restoration?: Promise<void>;
  /** Feed 补丁先于详情到达时会造出身份未知的会话，详情回来后必须以服务端为准。 */
  private unhydratedFeedSessions = new Set<string>();
  private events = new Map<string, Map<number, StoredEvent>>();
  private eventIndexes = new Map<string, { max: number; items: Set<string>; terminal: Set<string | null> }>();
  private hot = new Map<string, Map<string, HotItem>>();
  private hotRecoveries = new Map<string, HotRecovery>();
  private completedProjections = new Map<string, RecoveredCompletion[]>();
  private completedRecoveries = new Map<string, CompletedRecovery>();
  private pending = new Map<string, PendingMessage[]>();
  private durableQueue = new Map<string, QueuedInput[]>();
  private uncertainTurns = new Map<string, Set<string>>();
  private queueReads = 0;
  private queuedAcks = new Map<string, { read: number; revision: number }>();
  private queueRevisions = new Map<string, number>();
  private queueOrderRevisions = new Map<string, string>();
  private queueOrderMutations = new Set<string>();
  private drafts = new Map<string, { text: string; fileIds: string[] }>();
  private outbox = new Map<string, OutboxEntry>();
  private admissions = new Map<string, { payload: string; saved: Promise<boolean> }>();
  private ackWrites = new Map<string, Promise<void>>();
  private ackFailures = new Set<string>();
  private dispatchWrites = new Set<string>();
  private interruptRequests = new Map<string, { commandId?: string; error?: string }>();
  private interactionSubmissions = new Map<string, InteractionSubmission>();
  private dispatchedInteractions = new Set<string>();
  private sessionHydrations = new Map<string, Promise<void>>();
  private sessionHydrationControllers = new Map<string, AbortController>();
  private sessionServerEnds = new Map<string, number>();
  private sessionSnapshotEnds = new Map<string, number>();
  private sessionStreamEnds = new Map<string, number>();
  private subscriptionGenerations = new Map<string, number>();
  private gapRepairs = new Map<string, { cursor: number; attempts: number; timer?: ReturnType<typeof setTimeout> }>();
  private sessionRollbacks = new Set<string>();
  private eventWrites: Promise<void> = Promise.resolve();
  private pendingEventWrites = new Set<Promise<void>>();
  private historyGeneration = new Map<string, number>();
  private inputHistoryErrors = new Map<string, string>();
  private connectionEpoch = 0;
  private interactionAuthorities = new Map<string, { found: boolean; throughSeq: number }>();
  private interactionLookups = new Map<string, Promise<void>>();
  private interactionLookupAttempts = new Map<string, string>();
  private pendingApprovalLookups = new Map<string, Promise<void>>();
  private pendingApprovalErrors = new Map<string, string>();
  private interactionRefreshSessions = new Set<string>();
  private interactionRefreshScheduled = false;
  private listeners = new Set<() => void>();
  private derived = new Map<string, { version: string; turns: TurnModel[] }>();
  private projectionEpoch = 0;
  private projectionVersions = new Map<string, number>();
  private completedTurnViews = new Map<string, Map<string, TurnModel>>();
  private eventVersions = new Map<string, number>();
  private orderedEvents = new Map<string, { events: StoredEvent[]; appended: StoredEvent[] }>();
  private conversationEvents = new Map<string, { version: number; session: SessionMeta | undefined; events: StoredEvent[] }>();
  private sentCommandIds = new Map<string, { version: number; ids: Set<string | undefined> }>();
  private groupedTurns = new Map<string, { source: StoredEvent[]; turns: Map<string, TurnGroup>; order: string[]; orphans: StoredEvent[] }>();
  /** 每个会话的订阅游标：新浏览器打开大会话时从服务端最新 seq 开始，不整段重拉 */
  private readonly coverage = new CachedEventCoverage();
  private readonly olderHistory = new OlderEventHistory({
    before: sessionId => this.historyBoundary(sessionId),
    cached: (sessionId, before, limit) => cache.getEventsBefore(sessionId, before, limit),
    fetch: (sessionId, before, limit) => api.events(sessionId, { before, limit }),
    persist: events => this.persistEvents(events),
    publish: (sessionId, events) => {
      const map = this.events.get(sessionId) ?? new Map<number, StoredEvent>();
      for (const event of events) if (!map.has(event.seq)) map.set(event.seq, event);
      this.events.set(sessionId, map); this.eventSetChanged(sessionId); this.coverage.record(events);
      this.replayInteractionOutbox(sessionId); this.refreshInteractionAuthorities(sessionId); this.notify(sessionId);
    },
    changed: () => this.notify(),
  });
  private readonly interests = new Set<string>();
  private readonly subscribed = new Set<string>();
  private readonly sensitiveCommands = new Set<string>();
  private version = 0;
  private draftTimers = new Map<string, NodeJS.Timeout>();
  private readonly preparationStore = new InputPreparationStore<PreparedPart>();
  private readonly preparedDraftWrites = new Map<string, Promise<void>>();
  private readonly syncedLegacyDrafts = new SyncedInputDraftStore(this.preparationStore, new UploadController({ store: this.preparationStore }));
  private readonly draftRecovery = new Map<string, (input: Extract<Command, { op: 'send' }>) => boolean>();
  private readonly draftAppenders = new Map<string, (text: string) => Promise<void>>();
  private readonly draftRecalls = new Map<string, (recall: () => Promise<void>) => Promise<void>>();

  readonly connection: SyncConnection;
  readonly dshQuestionWaits: DshQuestionWaits;
  /** 非当前查看的会话完成/等待审批时的未读数（A13） */
  unread = new Map<string, number>();
  currentSessionId: string | null = null;
  private visibleSessionIds = new Set<string>();
  feedSeq = 0;
  private feedEpoch?: string;
  private feedResetEpoch?: string;
  private feedWrites: Promise<void> = Promise.resolve();
  private feedCheckpoint = this.newFeedCheckpoint();
  private newFeedCheckpoint(epoch?: string): FeedCheckpoint<CachedSession> {
    return new FeedCheckpoint<CachedSession>((sessions, sequence) => this.feedWrite(async () => {
      if (this.feedEpoch !== epoch) return Promise.resolve();
      if (epoch !== undefined) await this.persistFeedReset(epoch);
      return epoch === undefined ? cache.putFeedCheckpoint(sessions, sequence) : cache.putFeedCheckpoint(sessions, sequence, epoch);
    }));
  }
  private async persistFeedReset(epoch: string): Promise<void> {
    if (this.feedResetEpoch !== epoch) return;
    await cache.resetFeed(epoch);
    if (this.feedResetEpoch === epoch) this.feedResetEpoch = undefined;
  }
  private feedWrite(write: () => Promise<void>): Promise<void> {
    const next = this.feedWrites.catch(() => undefined).then(write);
    this.feedWrites = next; return next;
  }
  /** 窄屏抽屉侧边栏（F9） */
  drawerOpen = false;
  connectionState: ConnectionState = 'connecting';
  connectionAttempt = 0;
  lastReconnectAt = 0;

  constructor() {
    this.connection = new SyncConnection({
      getSubscriptions: () => this.subscriptions(),
      getFeedAfter: () => this.feedCheckpoint.cursor(),
      getFeedEpoch: () => this.feedEpoch,
      onMessage: (message) => this.handleMessage(message),
      onState: (state, attempt) => {
        if (state !== this.connectionState || state !== 'online') {
          this.connectionEpoch++;
          this.sessionSnapshotEnds.clear();
          this.sessionStreamEnds.clear();
          this.interactionAuthorities.clear();
          this.interactionLookupAttempts.clear();
          this.interactionLookups.clear();
          this.pendingApprovalLookups.clear();
          for (const id of this.gapRepairs.keys()) this.clearGapRepair(id);
          this.dispatchedInteractions.clear();
        }
        this.connectionState = state;
        if (state !== 'online') {
          this.dshQuestionWaits.disconnect();
          // Hot items exist only for the current live stream. Keeping them
          // after transport loss leaves turns looking active indefinitely.
          this.hot.clear();
        }
        this.connectionAttempt = attempt;
        if (state === 'online') this.lastReconnectAt = Date.now();
        this.notify();
      },
      onOpen: () => {
        this.replayOutbox();
        // A saved feed cursor can cover a queue notification whose HTTP read failed.
        for (const sessionId of this.visibleSessionIds) {
          void this.refreshQueue(sessionId);
          void this.discoverPendingApprovals(sessionId);
        }
      },
    });
    this.dshQuestionWaits = new DshQuestionWaits(message => this.connection.sendDshQuestionWait(message), () => this.notify());
  }

  init(): Promise<void> {
    return this.initialization ??= this.initialize().catch(error => {
      this.initialization = undefined;
      throw error;
    });
  }

  private async initialize(): Promise<void> {
    performance.mark('wdcc:init-start');
    const snapshot = await cache.getFeedCheckpoint().catch(() => ({ sessions: [] as CachedSession[], feedSeq: undefined, checkpoint: undefined }));
    const cached = snapshot.sessions;
    const sequence = snapshot.feedSeq;
    const checkpoint = snapshot.checkpoint as { formatVersion?: unknown; feedSeq?: unknown; epoch?: unknown } | undefined;
    // Older checkpoints include navigation timestamps. Replay the feed to load message times.
    const currentFormat = checkpoint?.formatVersion === 3;
    for (const session of cached) this.setSession(session.id, currentFormat ? session as SessionMeta : { ...session as SessionMeta, lastUsedAt: undefined });
    if (currentFormat && typeof checkpoint.epoch === 'string') {
      this.feedEpoch = checkpoint.epoch; this.feedCheckpoint = this.newFeedCheckpoint(this.feedEpoch);
    }
    if (currentFormat && checkpoint.feedSeq === sequence && (sequence === 0 || cached.length > 0)) this.feedCheckpoint.restore(sequence);
    this.feedSeq = Math.max(this.feedSeq, this.feedCheckpoint.cursor());
    this.notify();
    this.connection.start();
    const readVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      this.clearVisibleUnread();
    };
    document.addEventListener('visibilitychange', readVisible);
    window.addEventListener('focus', readVisible);
    performance.mark('wdcc:init-end');
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getVersion(): number {
    return this.version;
  }

  getSessionProjectionVersion(sessionId: string): string {
    return `${this.projectionEpoch}:${this.projectionVersions.get(sessionId) ?? 0}`;
  }

  private notifyScheduled = false;

  /** 同一 tick 内合并重渲染（5000 条事件时这是关键） */
  private cacheQueue: StoredEvent[] = [];
  private eventWrite(write: () => Promise<void>, reset = false): Promise<void> {
    const ready = reset ? Promise.allSettled([...this.pendingEventWrites]).then(() => undefined) : this.eventWrites.catch(() => undefined);
    const result = ready.then(write);
    if (reset) this.eventWrites = result;
    this.pendingEventWrites.add(result);
    void result.finally(() => this.pendingEventWrites.delete(result)).catch(() => undefined);
    return result;
  }
  private persistEvents(events: StoredEvent[], coverage?: { sessionId: string; from: number; to: number }): Promise<void> {
    const generations = new Map(events.map(event => [event.sessionId, this.historyGeneration.get(event.sessionId)]));
    return this.eventWrite(async () => {
      const current = events.filter(event => generations.get(event.sessionId) === this.historyGeneration.get(event.sessionId));
      if (current.length > 0) {
        if (coverage !== undefined && current.length === events.length) await cache.putEvents(current, coverage);
        else await cache.putEvents(current);
      }
    });
  }

  private async resetSessionHistory(sessionId: string): Promise<void> {
    this.sessionRollbacks.add(sessionId);
    this.historyGeneration.set(sessionId, (this.historyGeneration.get(sessionId) ?? 0) + 1);
    this.olderHistory.reset(sessionId);
    this.unsubscribeSession(sessionId);
    this.clearQueueSnapshot(sessionId);
    this.resetQueuedAckRevisions(sessionId);
    this.cacheQueue = this.cacheQueue.filter(event => event.sessionId !== sessionId);
    await this.eventWrite(() => cache.resetSessionEvents(sessionId), true);
    this.releaseHistory(sessionId);
    this.sessionRollbacks.delete(sessionId);
    void this.refreshQueue(sessionId);
  }

  private releaseHistory(sessionId: string): void {
    this.events.delete(sessionId); this.eventIndexes.delete(sessionId); this.coverage.reset(sessionId);
    this.eventVersions.delete(sessionId); this.orderedEvents.delete(sessionId); this.sentCommandIds.delete(sessionId);
    this.conversationEvents.delete(`${sessionId}:current`); this.conversationEvents.delete(`${sessionId}:history`);
    this.orphans.delete(sessionId); this.sessionServerEnds.delete(sessionId);
    this.hot.delete(sessionId); this.hotRecoveries.delete(sessionId); this.completedProjections.delete(sessionId); this.completedRecoveries.delete(sessionId);
    for (const map of [this.groupedTurns, this.completedTurnViews, this.derived]) {
      for (const key of map.keys()) if (key.startsWith(`${sessionId}:`)) map.delete(key);
    }
    this.inputHistoryErrors.delete(sessionId);
    this.cacheDegraded.delete(sessionId);
  }

  private pruneInactiveSessions(): void {
    if (this.inactiveSessions.size <= MAX_INACTIVE_SESSIONS) return;
    const pinned = new Set<string>();
    for (const { command } of this.outbox.values()) if ('sessionId' in command) pinned.add(command.sessionId);
    for (const id of this.inactiveSessions) {
      if (this.inactiveSessions.size <= MAX_INACTIVE_SESSIONS) break;
      const status = this.sessions.get(id)?.status;
      if (this.visibleSessionIds.has(id) || this.interests.has(id) || this.subscribed.has(id) || this.sessionHydrations.has(id) ||
        this.sessionRollbacks.has(id) || status === 'running' || status === 'waiting' || this.hot.get(id)?.size || pinned.has(id) ||
        this.pending.get(id)?.length || this.durableQueue.get(id)?.some(row => row.state !== 'completed' && row.state !== 'native-accepted') ||
        this.queueOrderMutations.has(id) || this.olderHistory.state(id).phase === 'loading' || this.cacheDegraded.has(id) ||
        this.cacheQueue.some(event => event.sessionId === id) || this.writingSessions.has(id)) continue;
      this.inactiveSessions.delete(id);
      this.historyGeneration.set(id, (this.historyGeneration.get(id) ?? 0) + 1);
      this.olderHistory.reset(id);
      this.releaseHistory(id);
      this.clearQueueSnapshot(id);
      this.notify(id);
    }
  }

  private cacheFlushTimer: NodeJS.Timeout | null = null;
  private cacheRetryAt = 0;
  private cacheFailures = 0;
  private cacheDegraded = new Set<string>();
  private writingSessions = new Map<string, number>();
  private liveWrites = 0;

  private queueCache(event: StoredEvent): void {
    if (this.cacheFailures && this.cacheQueue.length >= MAX_RETRY_EVENTS) {
      // Already projected in memory. The missing durable range must be replayed.
      this.cacheDegraded.add(event.sessionId);
    } else this.cacheQueue.push(event);
    this.scheduleCacheFlush();
  }

  private scheduleCacheFlush(): void {
    if (this.cacheFlushTimer !== null || this.liveWrites >= 2 || !this.cacheQueue.length) return;
    this.cacheFlushTimer = setTimeout(() => {
      this.cacheFlushTimer = null;
      if (Date.now() < this.cacheRetryAt) { this.scheduleCacheFlush(); return; }
      void this.flushLiveEvents();
    }, Math.max(100, this.cacheRetryAt - Date.now()));
  }

  private async flushLiveEvents(): Promise<void> {
    const batch = this.cacheQueue;
    this.cacheQueue = [];
    if (!batch.length) return;
    this.liveWrites++;
    const generations = new Map(batch.map(event => [event.sessionId, this.historyGeneration.get(event.sessionId)]));
    for (const id of generations.keys()) this.writingSessions.set(id, (this.writingSessions.get(id) ?? 0) + 1);
    const current = (event: StoredEvent) => generations.get(event.sessionId) === this.historyGeneration.get(event.sessionId);
    let committed = false;
    try {
      await this.persistEvents(batch);
      committed = true;
    } catch {
      this.cacheRetryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(this.cacheFailures++, 5));
      // Keep only a bounded prefix, preferring newer replacements of the same seq.
      const retry = new Map<string, StoredEvent>();
      for (const source of [batch, this.cacheQueue]) {
        for (const event of source) {
          if (source === batch && !current(event)) continue;
          this.cacheDegraded.add(event.sessionId);
          const key = JSON.stringify([event.sessionId, event.seq]);
          if (retry.size < MAX_RETRY_EVENTS || retry.has(key)) retry.set(key, event);
        }
      }
      this.cacheQueue = [...retry.values()];
    } finally {
      this.liveWrites--;
      for (const id of generations.keys()) {
        const remaining = this.writingSessions.get(id)! - 1;
        if (remaining) this.writingSessions.set(id, remaining); else this.writingSessions.delete(id);
      }
    }
    if (committed) {
      this.coverage.record(batch.filter(current));
      if (this.cacheFailures && Date.now() >= this.cacheRetryAt) {
        this.cacheFailures = 0; this.cacheRetryAt = 0;
        for (const id of this.cacheDegraded) this.checkGap(id);
      }
      this.scheduleCacheFlush();
    }
    for (const [id, generation] of generations) {
      if (generation !== this.historyGeneration.get(id)) continue;
      if (committed) {
        if (this.coverage.cursor(id) >= this.maxSeq(id)) this.cacheDegraded.delete(id);
        this.replayInteractionOutbox(id);
        this.refreshInteractionAuthorities(id);
      }
      this.checkGap(id);
      this.notify(id);
    }
    this.pruneInactiveSessions();
  }

  private notify(sessionId?: string): void {
    if (sessionId === undefined) this.projectionEpoch++;
    else this.projectionVersions.set(sessionId, (this.projectionVersions.get(sessionId) ?? 0) + 1);
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    // Native goals can complete/start turns faster than the browser paints.
    // Project all frames immediately, but notify React once per paint so
    // command input and pause controls remain responsive during that stream.
    const flush = (): void => {
      this.notifyScheduled = false;
      this.version += 1;
      for (const listener of this.listeners) listener();
    };
    // requestAnimationFrame is paused in background tabs, which leaves
    // document.title stuck on the running indicator until the user switches
    // back. Fall back to setTimeout when the document is hidden.
    if (typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
      requestAnimationFrame(flush);
    } else if (typeof setTimeout === 'function') {
      setTimeout(flush, 0);
    } else {
      queueMicrotask(flush);
    }
  }

  private subscriptions(): { sessionId: string; afterSeq: number }[] {
    return [...this.subscribed].map((sessionId) => ({
      sessionId,
      afterSeq: this.coverage.cursor(sessionId),
    }));
  }

  maxSeq(sessionId: string): number {
    return this.eventIndexes.get(sessionId)?.max ?? 0;
  }

  private contiguousSeq(sessionId: string, after: number): number {
    const events = this.events.get(sessionId);
    while (events?.has(after + 1)) after++;
    return after;
  }

  private invalidateAuthority(id: string): void {
    this.subscriptionGenerations.set(id, (this.subscriptionGenerations.get(id) ?? 0) + 1);
    this.sessionSnapshotEnds.delete(id);
    this.sessionStreamEnds.delete(id);
    this.pendingApprovalLookups.delete(id);
    this.pendingApprovalErrors.delete(id);
    for (const map of [this.interactionAuthorities, this.interactionLookupAttempts, this.interactionLookups]) {
      for (const key of map.keys()) if (JSON.parse(key)[0] === id) map.delete(key);
    }
  }

  private unsubscribeSession(id: string): void {
    this.subscribed.delete(id);
    this.clearGapRepair(id);
    this.invalidateAuthority(id);
    this.hot.delete(id);
    this.hotRecoveries.delete(id);
    this.completedProjections.delete(id);
    this.completedRecoveries.delete(id);
    this.connection.unsubscribe(id);
    this.dshQuestionWaits.disconnect(id);
  }

  private clearGapRepair(id: string): void {
    clearTimeout(this.gapRepairs.get(id)?.timer);
    this.gapRepairs.delete(id);
  }

  private checkGap(id: string): void {
    if (this.connectionState !== 'online' || !this.subscribed.has(id) || this.sessionRollbacks.has(id)) return;
    const cursor = this.coverage.cursor(id);
    const end = Math.max(this.sessionStreamEnds.get(id) ?? 0, this.sessionServerEnds.get(id) ?? 0, this.maxSeq(id));
    if (cursor >= end) { this.clearGapRepair(id); return; }
    let repair = this.gapRepairs.get(id);
    if (repair?.cursor !== cursor) {
      this.clearGapRepair(id);
      repair = { cursor, attempts: 0 };
      this.gapRepairs.set(id, repair);
    }
    if (repair.timer !== undefined || repair.attempts >= MAX_GAP_REPAIRS) return;
    repair.timer = setTimeout(() => {
      repair.timer = undefined;
      if (this.gapRepairs.get(id) !== repair || !this.subscribed.has(id)) return;
      if (this.sessionHydrations.has(id) || this.writingSessions.has(id)) return;
      if (this.coverage.cursor(id) !== cursor) { this.checkGap(id); return; }
      // A slow commit is not a transport gap. While storage is unavailable
      // also avoid requesting the same uncacheable history over and over.
      const target = Math.max(end, this.sessionStreamEnds.get(id) ?? 0, this.sessionServerEnds.get(id) ?? 0, this.maxSeq(id));
      if (this.cacheFailures || (!this.cacheDegraded.has(id) && this.contiguousSeq(id, cursor) >= target)) return;
      repair.attempts++;
      this.sessionServerEnds.set(id, target);
      this.invalidateAuthority(id);
      this.connection.unsubscribe(id);
      this.connection.subscribe(id, cursor);
      this.notify(id);
      this.checkGap(id);
    }, GAP_DELAY_MS * 2 ** repair.attempts);
  }

  // ---------- 服务端消息 ----------

  private handleMessage(message: ServerMessage): void {
    if (message.op === 'snapshot' || message.op === 'event' || message.op === 'update' || message.op === 'delta') {
      const id = message.op === 'event' ? message.event.sessionId : message.sessionId;
      // Frames already in transit after unsubscribe must not repopulate a
      // released view or influence the next subscription's high-water mark.
      if (this.sessionRollbacks.has(id) || (this.subscriptionGenerations.has(id) && !this.subscribed.has(id))) return;
    }
    switch (message.op) {
      case 'feed-reset': {
        if (typeof message.epoch !== 'string' || !message.epoch || message.epoch === this.feedEpoch) break;
        this.feedEpoch = message.epoch; this.feedSeq = 0;
        this.feedResetEpoch = message.epoch;
        this.feedCheckpoint = this.newFeedCheckpoint(message.epoch);
        const clearedVisible = [...this.visibleSessionIds].filter(id => this.sessions.has(id));
        this.sessions.clear(); this.sortedSessions = undefined;
        this.durableQueue.clear(); this.queueRevisions.clear(); this.queueOrderRevisions.clear(); this.uncertainTurns.clear();
        for (const ack of this.queuedAcks.values()) ack.revision = 0;
        this.pendingApprovalLookups.clear(); this.pendingApprovalErrors.clear();
        this.interactionLookups.clear(); this.interactionLookupAttempts.clear(); this.interactionAuthorities.clear();
        for (const id of this.visibleSessionIds) {
          void this.refreshQueue(id);
          void this.discoverPendingApprovals(id);
        }
        const reset = this.feedWrite(() => this.persistFeedReset(message.epoch)).catch(() => undefined);
        // Sparse replay can omit metadata that REST had already loaded.
        // Restore that metadata independently of recent history and its cursor.
        for (const id of clearedVisible) {
          const loading = this.sessionHydrations.get(id)?.catch(() => undefined);
          void Promise.all([reset, loading]).then(async () => {
            if (this.feedEpoch !== message.epoch || !this.visibleSessionIds.has(id)) return;
            const before = this.sessions.get(id);
            const detail = await api.session(id);
            if (this.feedEpoch !== message.epoch || !this.visibleSessionIds.has(id)) return;
            const next = this.applySessionDetail(id, before, detail as SessionMeta);
            void cache.putSession(next as CachedSession).catch(() => undefined);
            this.notify(id);
          }).catch(() => undefined);
        }
        this.notify(); break;
      }
      case 'dsh-question-wait': {
        this.dshQuestionWaits.message(message);
        break;
      }
      case 'feed': {
        if (message.feedSeq <= this.feedSeq) {
          this.feedCheckpoint.retry();
          break;
        }
        // The global feed is a list of small metadata updates. Queue snapshots
        // include full input bodies and belong only to explicitly opened views.
        if (message.patch.queueRevision !== undefined && this.visibleSessionIds.has(message.sessionId)) void this.refreshQueue(message.sessionId);
        this.feedSeq = Math.max(this.feedSeq, message.feedSeq);
        const existing = this.sessions.get(message.sessionId);
        if (existing === undefined) this.unhydratedFeedSessions.add(message.sessionId);
        const patch = message.patch as Record<string, unknown>;
        const incomingConversation = patch['conversation'] as SessionDto['conversation'];
        if (incomingConversation !== undefined && incomingConversation.resetSeq < (existing?.conversation?.resetSeq ?? 0)) break;
        if (incomingConversation !== undefined && incomingConversation.uuid !== existing?.conversation?.uuid) {
          this.hot.delete(message.sessionId);
          this.hotRecoveries.delete(message.sessionId);
          this.completedProjections.delete(message.sessionId); this.completedRecoveries.delete(message.sessionId);
          this.conversationHistory.delete(message.sessionId);
          for (const key of this.derived.keys()) if (key.startsWith(`${message.sessionId}:`)) this.derived.delete(key);
        }
        const next: SessionMeta = {
          ...(existing ?? {
            id: message.sessionId,
            workspaceId: String(patch['workspaceId'] ?? ''),
            agent: String(patch['agent'] ?? 'dsh'),
            status: 'idle',
            updatedAt: nowIso(),
          }),
          // F5：新会话的 agent 必须来自 patch，不能写死成 dsh
          ...(patch['agent'] === undefined ? {} : { agent: String(patch['agent']) }),
          ...(patch['workspaceId'] === undefined ? {} : { workspaceId: String(patch['workspaceId']) }),
          ...(patch['createdAt'] === undefined ? {} : { createdAt: String(patch['createdAt']) }),
          ...(typeof patch['lastInputAt'] === 'string' && patch['lastInputAt'] > (existing?.lastUsedAt ?? '') ? { lastUsedAt: patch['lastInputAt'] } : {}),
          ...(patch['title'] === undefined ? {} : { title: patch['title'] === null ? undefined : String(patch['title']) }),
          ...(typeof patch['nativeId'] === 'string' ? { nativeId: patch['nativeId'] } : {}),
          ...(incomingConversation === undefined ? {} : { conversation: incomingConversation }),
          ...(message.patch.historyProjection === undefined || message.patch.historyProjection.revision < (existing?.historyProjection?.revision ?? 0) ? {} : { historyProjection: message.patch.historyProjection }),
          ...(patch['status'] === undefined ? {} : { status: patch['status'] as SessionMeta['status'] }),
          ...(patch['archived'] === undefined ? {} : { archived: Boolean(patch['archived']) }),
          ...(patch['pinned'] === undefined ? {} : { pinned: Boolean(patch['pinned']) }),
          ...(patch['model'] === undefined ? {} : { model: String(patch['model']) }),
          ...(patch['reasoningEffort'] === undefined ? {} : { reasoningEffort: patch['reasoningEffort'] === null ? undefined : String(patch['reasoningEffort']) }),
          ...(patch['accessMode'] === undefined ? {} : { accessMode: String(patch['accessMode']) }),
          ...(patch['permissions'] === undefined ? {} : { permissions: patch['permissions'] as PermissionState }),
          ...(patch['providerId'] === undefined ? {} : { providerId: patch['providerId'] === null ? null : String(patch['providerId']) }),
          ...(typeof patch['parentId'] === 'string' ? { parentId: patch['parentId'] } : {}),
          ...(patch['handoffKind'] === 'manual' || patch['handoffKind'] === 'watchdog' || patch['handoffKind'] === 'native-fork' ? { handoffKind: patch['handoffKind'] } : {}),
          updatedAt: nowIso(),
        };
        this.setSession(message.sessionId, next);
        this.feedCheckpoint.record(next as CachedSession, message.feedSeq);
        if (this.interests.has(message.sessionId) && (existing?.status === 'running' || existing?.status === 'waiting') &&
          (next.status === 'idle' || next.status === 'error')) {
          // The small completion feed can arrive while the history stream is
          // still catching up. Read the bounded latest page rather than wait
          // for every older process record before showing the real result.
          void Promise.resolve(this.sessionHydrations.get(message.sessionId)).catch(() => undefined).then(() => {
            const current = this.sessions.get(message.sessionId);
            if (this.interests.has(message.sessionId) && (current?.status === 'idle' || current?.status === 'error')) return this.ensureSession(message.sessionId);
          }).catch(() => undefined);
        }
        if (patch['created'] === true && this.subscribed.has(message.sessionId)) this.connection.subscribe(message.sessionId, this.coverage.cursor(message.sessionId));
        if (existing !== undefined && !this.subscribed.has(message.sessionId) &&
          (next.status === 'waiting' && existing.status !== 'waiting' || next.status === 'idle' && (existing.status === 'running' || existing.status === 'waiting'))) this.bumpUnread(message.sessionId, next.title ?? '会话');
        this.notify(message.sessionId);
        break;
      }
      case 'event': {
        const beforeStream = this.sessionStreamEnds.get(message.event.sessionId) ?? 0;
        const requiredEnd = this.sessionServerEnds.get(message.event.sessionId) ?? 0;
        if (this.subscribed.has(message.event.sessionId)) this.sessionStreamEnds.set(message.event.sessionId, Math.max(beforeStream, message.event.seq));
        this.applyEvent(message.event, message.history === true);
        if (beforeStream < requiredEnd && message.event.seq >= requiredEnd) this.refreshInteractionAuthorities(message.event.sessionId);
        break;
      }
      case 'snapshot': {
        if (this.subscribed.has(message.sessionId) && Number.isSafeInteger(message.throughSeq) && message.throughSeq! >= 0 && message.throughSeq! < this.maxSeq(message.sessionId)) {
          void Promise.resolve(this.sessionHydrations.get(message.sessionId)).catch(() => undefined)
            .then(() => this.interests.has(message.sessionId) ? this.ensureSession(message.sessionId) : undefined).catch(() => undefined);
        }
        const map = new Map<string, HotItem>();
        for (const item of message.items) {
          const bounded = { ...item }; boundStreamingItem(bounded);
          map.set(hotKey(item.turnId, item.itemKey), bounded);
        }
        this.hot.set(message.sessionId, map);
        if (message.recovery === undefined) this.hotRecoveries.delete(message.sessionId); else this.hotRecoveries.set(message.sessionId, message.recovery);
        this.completedProjections.set(message.sessionId, message.completed ?? []);
        if (message.completedRecovery === undefined) this.completedRecoveries.delete(message.sessionId); else this.completedRecoveries.set(message.sessionId, message.completedRecovery);
        if (this.subscribed.has(message.sessionId) && Number.isSafeInteger(message.throughSeq) && message.throughSeq! >= 0) {
          this.sessionSnapshotEnds.set(message.sessionId, message.throughSeq!);
          this.sessionStreamEnds.set(message.sessionId, Math.max(this.sessionStreamEnds.get(message.sessionId) ?? 0, message.throughSeq!));
        }
        else this.sessionSnapshotEnds.delete(message.sessionId);
        this.checkGap(message.sessionId);
        this.replayInteractionOutbox(message.sessionId);
        this.refreshInteractionAuthorities(message.sessionId);
        this.notify(message.sessionId);
        break;
      }
      case 'delta': {
        const map = this.hot.get(message.sessionId) ?? new Map<string, HotItem>();
        const item = hotEntry(map, message.itemKey, message.turnId);
        // A delta without a preceding item.start/update violates the adapter
        // contract. Ignore it; manufacturing a live item makes refresh differ
        // from streaming state and hides the real translator bug.
        if (item === undefined || item.observation?.state === 'lost') break;
        appendStreamingItem(item, message.field, message.append);
        this.hot.set(message.sessionId, map);
        this.notify(message.sessionId);
        break;
      }
      case 'update': {
        const map = this.hot.get(message.sessionId) ?? new Map<string, HotItem>();
        let item = hotEntry(map, message.itemKey, message.turnId);
        const payload = message.data as { started?: boolean; kind?: string; data?: unknown; truncated?: StreamTruncation };
        if (item?.observation?.state === 'lost') {
          if (payload.started !== true) break;
          map.delete(hotKey(message.turnId, message.itemKey)); item = undefined;
        }
        if (item !== undefined) {
          item.data = payload.data ?? message.data;
          item.truncated = payload.truncated;
          boundStreamingItem(item);
        } else if (payload.started === true) {
          const index = this.eventIndexes.get(message.sessionId);
          if (index?.terminal.has(message.turnId ?? null) || index?.items.has(hotKey(message.turnId, message.itemKey))) break;
          // 流式期间新开始的条目：客户端先建热条目，后续 delta 才有地方增长
          const started = {
            itemKey: message.itemKey,
            kind: (payload.kind ?? 'tool.call') as HotItem['kind'],
            data: payload.data ?? {},
            truncated: payload.truncated,
            ...(message.turnId === undefined ? {} : { turnId: message.turnId }),
          };
          boundStreamingItem(started);
          map.set(hotKey(message.turnId, message.itemKey), started);
        }
        this.hot.set(message.sessionId, map);
        this.notify(message.sessionId);
        break;
      }
      case 'ack': {
        this.finishCommand(message.clientCommandId, message.result);
        break;
      }
    }
  }

  private finishCommand(clientCommandId: string, result: Extract<ServerMessage, { op: 'ack' }>['result']): void {
    this.dispatchedInteractions.delete(clientCommandId);
    const entry = this.outbox.get(clientCommandId);
    const value = result.ok && result.value !== null && typeof result.value === 'object'
      ? result.value as { queued?: unknown; submitted?: unknown; turnId?: string } : undefined;
    const queued = value?.queued === true;
    const uncertain = !result.ok && result.code === 'uncertain' && result.admitted !== false;
    if (entry !== undefined) {
      const { command } = entry;
      entry.status = result.ok ? 'sent' : uncertain ? 'uncertain' : 'failed';
      entry.error = result.ok ? undefined : result.error;
      if (command.op === 'answer' || command.op === 'approve') {
        const id = command.op === 'answer' ? command.questionId : command.approvalId;
        const key = JSON.stringify([command.sessionId, command.op, id]);
        if (this.interactionSubmissions.get(key)?.commandId === clientCommandId) {
          const status = value?.submitted === false ? 'collected' : queued ? 'queued' : entry.status;
          this.interactionSubmissions.set(key, { commandId: clientCommandId, status, ...(result.ok ? {} : { error: result.error }) });
        }
      }
      if (command.op === 'interrupt' && this.interruptRequests.get(command.sessionId)?.commandId === command.clientCommandId) {
        this.interruptRequests.set(command.sessionId, { commandId: command.clientCommandId, ...(result.ok ? {} : { error: result.error }) });
      }
      this.persistOutcome(entry);
    }
    for (const [sessionId, list] of this.pending) {
      const match = list.find(item => item.clientCommandId === clientCommandId);
      if (match === undefined) continue;
      match.status = result.ok ? queued ? 'queued' : 'sent' : uncertain ? 'uncertain' : 'failed';
      match.error = result.ok ? undefined : result.error;
      if (result.ok && value?.turnId !== undefined) match.turnId = value.turnId;
      if (queued) this.queuedAcks.set(match.clientCommandId, { read: this.queueReads, revision: this.queueRevisions.get(sessionId) ?? 0 });
      this.pending.set(sessionId, list);
    }
    this.notify(entry !== undefined && 'sessionId' in entry.command ? entry.command.sessionId : undefined);
  }

  private sendAdmitted(command: Command): void {
    try { this.connection.sendCommand(command); }
    catch {
      this.finishCommand(command.clientCommandId, { ok: false, code: 'uncertain', error: '连接中断，命令送达状态未确认，请先核对' });
    }
  }

  private noteQueueUncertainty(sessionId: string, row: QueuedInput): void {
    const entry = this.outbox.get(row.commandId);
    if (entry?.command.op === 'send' && entry.command.sessionId === sessionId) {
      this.finishCommand(row.commandId, { ok: false, code: 'uncertain', error: row.preparationError ?? '原生接收状态未确认，请先核对' });
    }
  }

  private resetQueuedAckRevisions(sessionId: string): void {
    for (const item of this.pending.get(sessionId) ?? []) {
      const ack = this.queuedAcks.get(item.clientCommandId);
      if (ack) ack.revision = 0;
    }
  }

  setCurrentSession(sessionId: string | null, dockSessionId?: string): void {
    this.currentSessionId = sessionId;
    this.visibleSessionIds = new Set([sessionId, dockSessionId].filter((id): id is string => typeof id === 'string'));
    for (const id of this.interests) if (!this.visibleSessionIds.has(id)) {
      this.interests.delete(id); this.unsubscribeSession(id);
      this.inactiveSessions.add(id);
      this.sessionHydrationControllers.get(id)?.abort(new DOMException('Session is no longer active', 'AbortError'));
      this.notify(id);
    }
    this.pruneInactiveSessions();
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    this.clearVisibleUnread();
  }

  private clearVisibleUnread(): void {
    if (![...this.visibleSessionIds].some(id => this.unread.has(id))) return;
    this.unread = new Map(this.unread);
    for (const id of this.visibleSessionIds) this.unread.delete(id);
    this.notify();
  }

  private bumpUnread(sessionId: string, title: string): void {
    if (this.visibleSessionIds.has(sessionId) && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) return;
    this.unread = new Map(this.unread).set(sessionId, (this.unread.get(sessionId) ?? 0) + 1);
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification('WebDCC', { body: `${title} 有新的进展` });
      }
    } catch {
      // 通知不可用时静默
    }
    this.notify();
  }

  setDrawer(open: boolean): void {
    if (this.drawerOpen === open) return;
    this.drawerOpen = open;
    this.notify();
  }

  unreadTotal(): number {
    let total = 0;
    for (const count of this.unread.values()) total += count;
    return total;
  }

  appendDraft(sessionId: string, text: string): void {
    const current = this.getDraft(sessionId);
    const pending = this.preparedDraftWrites.get(sessionId) ?? Promise.resolve();
    const write = pending.catch(() => undefined).then(async () => {
      const previous = await this.preparationStore.getDraft(sessionId);
      const priorText = previous?.text ?? current.text;
      const nextText = priorText === '' ? text : `${priorText}\n${text}`;
      const contentParts = previous?.contentParts ?? { version: 1 as const, parts: current.fileIds.map(fileId => ({ type: 'image', fileId })) };
      await this.preparationStore.putDraft({ sessionId, revision: (previous?.revision ?? 0) + 1, text: nextText, contentParts, updatedAt: Date.now() }, previous?.revision ?? 0);
      const fileIds = contentParts.parts.flatMap(part => part.fileId === undefined ? [] : [part.fileId]);
      this.drafts.set(sessionId, { text: nextText, fileIds });
      await cache.putDraft({ sessionId, text: nextText, fileIds });
    });
    this.preparedDraftWrites.set(sessionId, write); void write.catch(() => undefined);
  }

  bindDraftAppender(sessionId: string, append: (text: string) => Promise<void>): () => void {
    this.draftAppenders.set(sessionId, append);
    return () => { if (this.draftAppenders.get(sessionId) === append) this.draftAppenders.delete(sessionId); };
  }

  async handoffDraft(sessionId: string, text: string): Promise<void> {
    const append = this.draftAppenders.get(sessionId);
    if (append !== undefined) return append(text);
    this.appendDraft(sessionId, text);
    await this.flushDraft(sessionId);
  }

  applyEvent(event: StoredEvent, historical = false): void {
    const map = this.events.get(event.sessionId) ?? new Map<number, StoredEvent>();
    const seen = map.has(event.seq);
    map.set(event.seq, event);
    this.events.set(event.sessionId, map); this.eventSetChanged(event.sessionId, seen ? undefined : event);
    if (event.kind === 'notice') {
      const reset = (event.data as EventData['notice']).contextReset;
      const session = this.sessions.get(event.sessionId);
      if (reset !== undefined && event.seq > (session?.conversation?.resetSeq ?? 0)) {
        this.hot.delete(event.sessionId);
        this.hotRecoveries.delete(event.sessionId);
        this.completedProjections.delete(event.sessionId); this.completedRecoveries.delete(event.sessionId);
        for (const key of this.derived.keys()) if (key.startsWith(`${event.sessionId}:`)) this.derived.delete(key);
        this.setSession(event.sessionId, { ...session, id: event.sessionId, workspaceId: session?.workspaceId ?? '',
          agent: session?.agent ?? 'claude-code', status: session?.status ?? 'idle', updatedAt: event.at, title: undefined,
          conversation: { ...reset, resetSeq: event.seq, ...(session?.nativeId === undefined ? {} : { previousNativeId: session.nativeId }) } });
        this.conversationHistory.delete(event.sessionId);
      }
    }
    if (event.kind === 'question') {
      const data = event.data as EventData['question'];
      const latest = this.latestInteractionEvent(event.sessionId, 'answer', data.questionId);
      if (latest?.seq === event.seq && data.dshQuestion !== undefined) {
        if (data.status === 'answered' || data.status === 'skipped') this.dshQuestionWaits.finish(event.sessionId, data.dshQuestion);
        else this.dshQuestionWaits.ensure(event.sessionId, data.questionId, data.dshQuestion, false);
      }
      if (latest?.seq === event.seq && data.submission !== undefined) {
        const key = JSON.stringify([event.sessionId, 'answer', data.questionId]);
        const previous = this.interactionSubmissions.get(key);
        if (previous !== undefined) this.interactionSubmissions.set(key, { commandId: previous.commandId, status: data.submission, ...(data.submissionError === undefined ? {} : { error: data.submissionError }) });
      }
    }
    const hot = this.hot.get(event.sessionId);
    const recovered = this.completedProjections.get(event.sessionId);
    if (recovered !== undefined) this.completedProjections.set(event.sessionId, recovered.filter(item =>
      !item.origins.some(origin => origin.id === event.nativeEnvelopeId)));
    if (hot !== undefined) {
      hot.delete(hotKey(event.turnId, event.itemKey));
      if (event.kind === 'turn.completed') for (const [key, item] of hot) if (item.turnId === event.turnId) hot.delete(key);
    }
    if (!seen && !historical && (event.kind === 'turn.completed' || event.kind === 'approval.request')) {
      this.bumpUnread(event.sessionId, this.sessions.get(event.sessionId)?.title ?? '会话');
    }
    if (event.kind === 'user.message') {
      const clientCommandId = (event.data as { clientCommandId?: string }).clientCommandId;
      if (clientCommandId !== undefined) {
        this.queuedAcks.delete(clientCommandId);
        const list = this.pending.get(event.sessionId) ?? [];
        this.pending.set(event.sessionId, list.filter((item) => item.clientCommandId !== clientCommandId));
      }
    }
    this.queueCache(event);
    this.checkGap(event.sessionId);
    this.replayInteractionOutbox(event.sessionId);
    if (event.kind === 'question' || event.kind === 'approval.request' || event.kind === 'approval.resolved') this.refreshInteractionAuthorities(event.sessionId);
    this.notify(event.sessionId);
  }

  // ---------- 会话加载 ----------

  trace: Record<string, number> = {};

  getSessionSync(sessionId: string): { phase: 'loading' | 'replaying' | 'ready'; throughSeq?: number; cursor: number } {
    const snapshot = this.sessionSnapshotEnds.get(sessionId);
    const target = snapshot === undefined ? this.sessionServerEnds.get(sessionId) : Math.max(snapshot, this.maxSeq(sessionId), this.sessionServerEnds.get(sessionId) ?? 0, this.sessionStreamEnds.get(sessionId) ?? 0);
    const cursor = this.coverage.cursor(sessionId);
    const ready = this.connectionState === 'online' && this.subscribed.has(sessionId) && !this.sessionHydrations.has(sessionId) && !this.sessionRollbacks.has(sessionId) &&
      snapshot !== undefined && cursor >= target! && (this.sessionStreamEnds.get(sessionId) ?? 0) >= target!;
    return { phase: ready ? 'ready' : this.sessionHydrations.has(sessionId) ? 'loading' : 'replaying', ...(target === undefined ? {} : { throughSeq: target }), cursor };
  }

  isSessionSynced(sessionId: string): boolean {
    return this.getSessionSync(sessionId).phase === 'ready';
  }

  /** Presentation waits for the observed history boundary, not the delayed
   * IndexedDB commit of each new live event. Interaction safety still uses
   * the stricter durable isSessionSynced check above. */
  isSessionHistoryLoading(sessionId: string): boolean {
    return this.connectionState !== 'online' || !this.subscribed.has(sessionId) || this.sessionHydrations.has(sessionId) ||
      this.sessionRollbacks.has(sessionId) || this.sessionSnapshotEnds.get(sessionId) === undefined ||
      (this.sessionStreamEnds.get(sessionId) ?? 0) < (this.sessionServerEnds.get(sessionId) ?? 0);
  }

  inputHistoryError(sessionId: string): string | undefined {
    return this.inputHistoryErrors.get(sessionId) ?? (this.cacheDegraded.has(sessionId) ? '本地记录缓存写入失败，正在等待补齐记录' : undefined);
  }

  isInteractionSynced(sessionId: string, op: 'answer' | 'approve', id: string): boolean {
    if (this.isViewingConversationHistory(sessionId)) return false;
    if (!this.isSessionSynced(sessionId)) return false;
    const event = this.latestInteractionEvent(sessionId, op, id);
    const throughSeq = this.getSessionSync(sessionId).throughSeq;
    // A verified recent window cannot prove the state of an older cached
    // request if its resolution may be hidden in the intervening gap.
    if (event === undefined || throughSeq === undefined) return false;
    const authority = this.interactionAuthorities.get(JSON.stringify([sessionId, op, id]));
    if (authority?.found === false && event.seq <= authority.throughSeq) return false;
    return this.contiguousSeq(sessionId, event.seq) >= throughSeq || authority?.found === true &&
      (this.sessionStreamEnds.get(sessionId) ?? 0) >= authority.throughSeq && this.contiguousSeq(sessionId, authority.throughSeq) >= throughSeq;
  }

  ensureSession(sessionId: string): Promise<void> {
    this.interests.add(sessionId);
    this.inactiveSessions.delete(sessionId);
    const existing = this.sessionHydrations.get(sessionId);
    // A rapid reopen (including StrictMode remount) may precede the previous
    // aborted request's finally. Only share a request that can still subscribe.
    if (existing !== undefined && !this.sessionHydrationControllers.get(sessionId)?.signal.aborted) return existing;
    for (const key of this.interactionLookupAttempts.keys()) if ((JSON.parse(key) as string[])[0] === sessionId) this.interactionLookupAttempts.delete(key);
    const controller = new AbortController();
    this.sessionHydrationControllers.set(sessionId, controller);
    const loading = this.hydrateSession(sessionId, false, controller.signal).finally(() => {
      if (this.sessionHydrationControllers.get(sessionId) !== controller || this.sessionHydrations.get(sessionId) !== loading) return;
      this.sessionHydrationControllers.delete(sessionId);
      this.sessionHydrations.delete(sessionId);
      if (!controller.signal.aborted && this.interests.has(sessionId)) {
        this.checkGap(sessionId);
        this.replayInteractionOutbox(sessionId);
        this.refreshInteractionAuthorities(sessionId);
        void this.discoverPendingApprovals(sessionId);
        this.notify(sessionId);
      }
      this.pruneInactiveSessions();
    });
    this.sessionHydrations.set(sessionId, loading);
    this.notify(sessionId);
    return loading;
  }

  private applySessionDetail(sessionId: string, before: SessionMeta | undefined, detail: SessionMeta): SessionMeta {
    const live = this.sessions.get(sessionId);
    const merged = live !== before && live !== undefined ? { ...detail, ...live } : detail;
    // 未读过详情的会话只能由 feed 补丁猜出 agent/workspaceId，不能盖过服务端详情。
    const next = this.unhydratedFeedSessions.has(sessionId) ? { ...merged, agent: detail.agent, workspaceId: detail.workspaceId } : merged;
    this.unhydratedFeedSessions.delete(sessionId);
    if ((detail.historyProjection?.revision ?? 0) > (next.historyProjection?.revision ?? 0)) next.historyProjection = detail.historyProjection;
    if ((detail.conversation?.resetSeq ?? 0) > (next.conversation?.resetSeq ?? 0)) {
      next.conversation = detail.conversation;
      next.title = detail.title;
    }
    this.setSession(sessionId, next);
    return next;
  }

  private async hydrateSession(sessionId: string, strictRead = false, signal?: AbortSignal): Promise<void> {
    const cancelled = (): boolean => signal?.aborted === true || (!strictRead && !this.interests.has(sessionId));
    if (cancelled()) return;
    void this.refreshQueue(sessionId);
    const t0 = performance.now();
    this.trace['ensureStart'] = t0;
    if (this.events.has(sessionId) === false) {
      const cached = await cache.getEvents(sessionId, 500).catch(() => []);
      if (cancelled()) return;
      this.coverage.record(cached);
      // 等缓存的这段时间里，实时通道可能已经送来了新事件（例如刚发出的 user.message）：
      // 只能合并，不能整张表替换，否则这些事件会丢掉，直到刷新才出现
      const map = this.events.get(sessionId) ?? new Map<number, StoredEvent>();
      for (const event of cached) if (!map.has(event.seq)) map.set(event.seq, event);
      this.events.set(sessionId, map); this.eventSetChanged(sessionId);
      const coverage = await cache.getMeta<{ from: number; to: number }>(`coveredWindow:${sessionId}`).catch(() => undefined);
      if (cancelled()) return;
      if (coverage !== undefined && Number.isSafeInteger(coverage.from) && Number.isSafeInteger(coverage.to) && coverage.from > 0 && coverage.to >= coverage.from &&
        this.contiguousSeq(sessionId, coverage.from - 1) >= coverage.to) this.coverage.useWindow(sessionId, coverage.from, coverage.to);
    }
    performance.mark('wdcc:ensure-start');
    let serverLastSeq: number | undefined;
    // Read the current end even with a partial cache. Joining from zero while
    // showing cached state otherwise replays every old goal/tool update first.
    const beforeDetail = this.sessions.get(sessionId);
    const beforeDetailEnd = Math.max(this.maxSeq(sessionId), this.sessionServerEnds.get(sessionId) ?? 0);
    try {
      const detail = await api.session(sessionId, signal);
      if (cancelled()) return;
      this.inputHistoryErrors.delete(sessionId);
      const next = this.applySessionDetail(sessionId, beforeDetail, detail as SessionMeta);
      serverLastSeq = detail.lastSeq;
      if (Number.isSafeInteger(serverLastSeq) && serverLastSeq! >= 0) {
        if (serverLastSeq! < beforeDetailEnd || this.sessionRollbacks.has(sessionId)) {
          await this.resetSessionHistory(sessionId);
          if (cancelled()) return;
          this.unhydratedFeedSessions.delete(sessionId);
          this.setSession(sessionId, detail as SessionMeta);
        }
        this.sessionServerEnds.set(sessionId, Math.max(serverLastSeq!, this.sessionServerEnds.get(sessionId) ?? 0));
      }
      void cache.putSession(next as CachedSession);
    } catch (error) {
      if (cancelled()) return;
      if (strictRead) throw error;
      if (this.sessionRollbacks.has(sessionId)) return;
      this.inputHistoryErrors.set(sessionId, `会话记录读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
    performance.mark('wdcc:detail-done');
    // 没有缓存时只取最近 200 条，并从服务端最新的 seq 开始订阅：不整段重拉（SPEC 7.5 / A5）
    if (serverLastSeq !== undefined && serverLastSeq > 0 && (serverLastSeq > this.maxSeq(sessionId) ||
      this.coverage.cursor(sessionId) < serverLastSeq)) {
      const page = await api.events(sessionId, { before: serverLastSeq + 1, limit: 200 }, signal).catch(error => {
        if (!signal?.aborted) this.inputHistoryErrors.set(sessionId, `会话记录读取失败：${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      if (cancelled()) return;
      const completeRecentPage = completeRecentEventPage(page, sessionId, serverLastSeq);
      if (strictRead && !completeRecentPage) throw new Error('源会话的最新记录未完整读取，请重试');
      let persisted = false;
      if (completeRecentPage) {
        const map = this.events.get(sessionId) ?? new Map<number, StoredEvent>();
        for (const event of page.events) map.set(event.seq, event);
        this.events.set(sessionId, map); this.eventSetChanged(sessionId);
        const generation = this.historyGeneration.get(sessionId);
        persisted = await this.persistEvents(page.events, { sessionId, from: page.events[0]!.seq, to: serverLastSeq }).then(() => true, () => false);
        if (cancelled() || generation !== this.historyGeneration.get(sessionId)) return;
        if (persisted) this.coverage.record(page.events);
        if (persisted) this.inputHistoryErrors.delete(sessionId);
        else this.cacheDegraded.add(sessionId);
      }
      if (completeRecentPage && persisted) this.coverage.useWindow(sessionId, page!.events[0]!.seq, serverLastSeq);
      performance.mark('wdcc:events-done');
    }
    const cursor = this.coverage.cursor(sessionId);
    if (cursor >= this.maxSeq(sessionId)) this.cacheDegraded.delete(sessionId);
    if (this.interests.has(sessionId)) { this.subscribed.add(sessionId); this.connection.subscribe(sessionId, cursor); }
    const recentTurn = this.getEvents(sessionId).findLast(event => event.turnId !== null)?.turnId;
    if (typeof recentTurn === 'string' && this.interests.has(sessionId)) {
      try {
        const inputs = await api.turnInputs(sessionId, recentTurn, signal);
        if (cancelled()) return;
        if (inputs.turnId !== recentTurn || !Array.isArray(inputs.events) || inputs.events.length > 21 || !Number.isSafeInteger(inputs.throughSeq) || inputs.throughSeq < 0 ||
          inputs.events.some(event => event === null || event.sessionId !== sessionId || event.turnId !== recentTurn || event.kind !== 'user.message' || !isValidEventData(event.kind, event.data) || typeof event.at !== 'string' ||
            !Number.isSafeInteger(event.seq) || event.seq < 1 || event.seq > inputs.throughSeq) || new Set(inputs.events.map(event => event.seq)).size !== inputs.events.length)
          throw new Error('补充输入记录身份不匹配');
        const map = this.events.get(sessionId) ?? new Map<number, StoredEvent>();
        for (const event of inputs.events) if (!map.has(event.seq)) map.set(event.seq, event);
        this.events.set(sessionId, map); this.eventSetChanged(sessionId);
        // Sparse input rows never certify the process records in between.
        await this.persistEvents(inputs.events);
        if (cancelled()) return;
        this.inputHistoryErrors.delete(sessionId);
      } catch (error) {
        if (cancelled()) return;
        this.inputHistoryErrors.set(sessionId, error instanceof Error ? `本轮输入记录未完整读取：${error.message}` : '本轮输入记录未完整读取');
      }
    }
    this.trace['ensureEnd'] = performance.now();
    this.notify(sessionId);
  }

  historyBoundary(sessionId: string): number | undefined {
    const map = this.events.get(sessionId);
    if (!map?.size) return undefined;
    let first = this.maxSeq(sessionId);
    while (first > 1 && map.has(first - 1)) first--;
    return first;
  }
  loadOlder(sessionId: string): Promise<boolean> { return this.olderHistory.load(sessionId); }
  getOlderHistoryState(sessionId: string): OlderHistoryState { return this.olderHistory.state(sessionId); }

  /** Read a reply without adding a subscription or replaying source outboxes. */
  async readLatestCompletedAnswer(sessionId: string): Promise<string> {
    this.inactiveSessions.delete(sessionId);
    try { return await this.readCompletedAnswer(sessionId); }
    finally {
      if (!this.interests.has(sessionId)) this.inactiveSessions.add(sessionId);
      this.pruneInactiveSessions();
    }
  }

  private async readCompletedAnswer(sessionId: string): Promise<string> {
    await this.hydrateSession(sessionId, true);
    for (let page = 0; page < 10; page++) {
      const events = this.getConversationEvents(sessionId);
      const final = this.getTurns(sessionId, false).findLast(turn => turn.state === 'completed' && turn.answer.length > 0);
      if (final !== undefined) {
        const end = events.findLast(event => event.turnId === final.turnId && event.kind === 'turn.completed');
        const keys = (end?.data as EventData['turn.completed'] | undefined)?.answerItemKeys;
        const start = events.find(event => event.turnId === final.turnId && event.kind === 'turn.started');
        const wholeTurn = start !== undefined && end !== undefined && this.contiguousSeq(sessionId, start.seq - 1) >= end.seq;
        if (keys !== undefined ? final.answer.length === keys.length : wholeTurn)
          return final.answer.map(answer => answer.text).join('\n');
      }
      if (!await this.loadOlder(sessionId)) break;
    }
    throw new Error('源会话的完整最终回答尚未读取，请打开源会话查看后重试');
  }

  // ---------- 选择器 ----------

  getSession(sessionId: string): SessionMeta | undefined {
    return this.sessions.get(sessionId);
  }

  /** 轮次之外的事件（turnId 为 null）：只进轨迹，不构成一轮 */
  private orphans = new Map<string, StoredEvent[]>();

  getOrphans(sessionId: string): StoredEvent[] {
    return this.orphans.get(sessionId) ?? [];
  }

  private setSession(id: string, session: SessionMeta): void {
    this.sessions.set(id, session);
    this.sortedSessions = undefined;
  }

  getSessions(): SessionMeta[] {
    return this.sortedSessions ??= [...this.sessions.values()].sort((a, b) => {
      if ((a.pinned === true) === (b.pinned === true)) return (b.lastUsedAt ?? b.createdAt ?? b.updatedAt).localeCompare(a.lastUsedAt ?? a.createdAt ?? a.updatedAt) || a.id.localeCompare(b.id);
      return a.pinned === true ? -1 : 1;
    });
  }

  /** Sparse navigation reads do not certify a complete replay window. */
  async ensureEventWindow(sessionId: string, seq: number): Promise<void> {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq >= Number.MAX_SAFE_INTEGER) throw new Error('消息序号无效');
    await this.ensureSession(sessionId);
    if (this.sessionRollbacks.has(sessionId)) throw new Error('会话正在同步，请稍后重试定位');
    const generation = this.historyGeneration.get(sessionId) ?? 0;
    const epoch = this.feedEpoch;
    const [before, after] = await Promise.all([api.events(sessionId, { before: seq + 1, limit: 100 }), api.events(sessionId, { after: seq, limit: 100 })]);
    if ((this.historyGeneration.get(sessionId) ?? 0) !== generation || this.feedEpoch !== epoch || this.sessionRollbacks.has(sessionId)) throw new Error('历史在定位期间已变化，请重试');
    const events = [...before.events, ...after.events];
    if (!events.every(event => event.sessionId === sessionId && Number.isSafeInteger(event.seq) && event.seq > 0) || !before.events.some(event => event.seq === seq)) throw new Error('未找到此消息，请核对链接或重新读取记录');
    for (const event of events) this.applyEvent(event, true);
  }

  private eventSetChanged(sessionId: string, inserted?: StoredEvent): void {
    this.eventVersions.set(sessionId, (this.eventVersions.get(sessionId) ?? 0) + 1);
    const index = this.eventIndexes.get(sessionId) ?? { max: 0, items: new Set<string>(), terminal: new Set<string | null>() };
    const monotonic = inserted !== undefined && inserted.seq > index.max;
    if (inserted === undefined) {
      index.items.clear(); index.terminal.clear(); index.max = 0;
    }
    for (const event of inserted ? [inserted] : this.events.get(sessionId)!.values()) {
      index.max = Math.max(index.max, event.seq);
      index.items.add(hotKey(event.turnId, event.itemKey));
      if (event.kind === 'turn.completed') index.terminal.add(event.turnId ?? null);
    }
    this.eventIndexes.set(sessionId, index);
    if (monotonic) {
      this.orderedEvents.get(sessionId)?.appended.push(inserted);
      const sent = this.sentCommandIds.get(sessionId);
      if (sent) {
        sent.version++;
        if (inserted.kind === 'user.message') sent.ids.add((inserted.data as EventData['user.message']).clientCommandId);
      }
    } else {
      this.orderedEvents.delete(sessionId); this.sentCommandIds.delete(sessionId);
      for (const key of this.groupedTurns.keys()) if (key.startsWith(`${sessionId}:`)) this.groupedTurns.delete(key);
    }
    this.conversationEvents.delete(`${sessionId}:current`); this.conversationEvents.delete(`${sessionId}:history`);
  }

  getEvents(sessionId: string): StoredEvent[] {
    const cached = this.orderedEvents.get(sessionId);
    if (cached !== undefined) {
      // Never extend an array already handed to a reader.
      if (cached.appended.length) {
        cached.events = cached.events.concat(cached.appended);
        cached.appended = [];
      }
      return cached.events;
    }
    const map = this.events.get(sessionId);
    const events = map === undefined ? [] : [...map.values()].sort((a, b) => a.seq - b.seq);
    this.orderedEvents.set(sessionId, { events, appended: [] });
    return events;
  }

  private conversationHistory = new Set<string>();
  isViewingConversationHistory(sessionId: string): boolean { return this.conversationHistory.has(sessionId); }
  viewConversationHistory(sessionId: string, history: boolean): void {
    if (history) this.conversationHistory.add(sessionId); else this.conversationHistory.delete(sessionId);
    this.notify(sessionId);
  }
  getConversationEvents(sessionId: string, history = false): StoredEvent[] {
    const events = this.getEvents(sessionId);
    const session = this.sessions.get(sessionId);
    const version = this.eventVersions.get(sessionId) ?? 0;
    const key = `${sessionId}:${history ? 'history' : 'current'}`;
    const cached = this.conversationEvents.get(key);
    if (cached?.version === version && cached.session === session) return cached.events;
    const publish = (projected: StoredEvent[]): StoredEvent[] => {
      this.conversationEvents.set(key, { version, session, events: projected }); return projected;
    };
    const boundary = session?.conversation;
    if (boundary === undefined) {
      const excluded = new Set(session?.historyProjection?.excludedTurnIds ?? []);
      if (!excluded.size) return publish(history ? [] : events);
      return publish(events.filter(event => history ? event.turnId !== null && excluded.has(event.turnId) : event.turnId === null || !excluded.has(event.turnId)));
    }
    const interactionKey = (event: StoredEvent): string | undefined => {
      if (event.kind === 'question') {
        const question = event.data as EventData['question'];
        return JSON.stringify(['question', question.questionId, question.groupId ?? null]);
      }
      if (event.kind === 'approval.request' || event.kind === 'approval.resolved') return JSON.stringify(['approval', (event.data as { approvalId: string }).approvalId]);
      return undefined;
    };
    const priorInteractions = new Set(events.filter(event => event.seq < boundary.resetSeq).map(interactionKey).filter(key => key !== undefined));
    return publish(events.filter(event => {
      const native = event.native as { session_id?: unknown } | undefined;
      const oldNative = typeof native?.session_id === 'string' && native.session_id === boundary.previousNativeId
        && session?.nativeId !== undefined && session.nativeId !== boundary.previousNativeId;
      const interaction = interactionKey(event);
      const priorRequest = interaction !== undefined && priorInteractions.has(interaction);
      return history ? event.seq < boundary.resetSeq || oldNative || priorRequest : event.seq > boundary.resetSeq && !oldNative && !priorRequest;
    }));
  }

  getPending(sessionId: string): PendingMessage[] {
    const eventVersion = this.eventVersions.get(sessionId) ?? 0;
    const cachedSent = this.sentCommandIds.get(sessionId);
    const sent = cachedSent?.version === eventVersion ? cachedSent.ids
      : new Set(this.getEvents(sessionId).filter(event => event.kind === 'user.message').map(event => (event.data as { clientCommandId?: string }).clientCommandId));
    if (cachedSent?.version !== eventVersion) this.sentCommandIds.set(sessionId, { version: eventVersion, ids: sent });
    const authoritative = this.durableQueue.get(sessionId);
    const pending = new Map((this.pending.get(sessionId) ?? []).filter(item => !sent.has(item.clientCommandId)).map(item => [item.clientCommandId, item]));
    for (const row of this.durableQueue.get(sessionId) ?? []) {
      if (sent.has(row.commandId) || !['queued', 'uncertain'].includes(row.state)) continue;
      pending.set(row.commandId, { clientCommandId: row.commandId, turnId: row.turnId, text: row.input.text,
        ...(row.input.contentParts === undefined ? {} : { contentParts: publicInputContent(row.input.contentParts) }),
        ...(row.input.images === undefined ? {} : { images: row.input.images.map(image => image.fileId) }),
        ...(row.preparationError === undefined ? {} : { error: row.preparationError }),
        at: row.createdAt, status: row.state === 'uncertain' ? 'uncertain' : 'queued' });
    }
    const ordered: PendingMessage[] = [];
    for (const row of authoritative ?? []) {
      const item = pending.get(row.commandId);
      if (item !== undefined) { ordered.push(item); pending.delete(row.commandId); }
    }
    return [...ordered, ...pending.values()];
  }

  private readFence(sessionId: string, subscription = false): () => boolean {
    const generation = this.historyGeneration.get(sessionId);
    const feed = this.feedEpoch;
    const epoch = this.connectionEpoch;
    const subscribed = this.subscriptionGenerations.get(sessionId);
    return () => generation === this.historyGeneration.get(sessionId) && feed === this.feedEpoch &&
      !this.sessionRollbacks.has(sessionId) && (!subscription || (epoch === this.connectionEpoch && subscribed === this.subscriptionGenerations.get(sessionId)));
  }

  uncertainInput(sessionId: string): string | undefined {
    return this.durableQueue.get(sessionId)?.find(row => row.state === 'uncertain')?.turnId;
  }

  async refreshQueue(sessionId: string): Promise<void> {
    if (this.sessionRollbacks.has(sessionId)) return;
    const current = this.readFence(sessionId);
    const read = ++this.queueReads;
    const result = await api.queue(sessionId).catch(() => undefined);
    if (result !== undefined && current()) this.applyQueueSnapshot(sessionId, result, read);
  }

  inputDeliveryLabel(sessionId: string, commandId?: string): string {
    if (commandId === undefined) return '服务端已记录';
    // A successful ACK stays in the outbox until IndexedDB deletion finishes.
    // It can also mean queued, so use the same delivery evidence as a cold load.
    const local = this.outbox.get(commandId)?.status;
    const state = local === undefined || local === 'sent'
      ? this.durableQueue.get(sessionId)?.find(row => row.commandId === commandId)?.state
      : local;
    if (state === 'uncertain') return '原生接收待核对';
    if (state === 'failed') return '提交失败';
    if (state === 'native-accepted' || state === 'completed') return '原生已接收';
    if (state === 'pending' || state === 'received' || state === 'dispatching') return '正在提交';
    if (state === 'queued') return '队列中';
    return '服务端已记录';
  }

  private clearQueueSnapshot(sessionId: string): void {
    this.queueRevisions.delete(sessionId); this.queueOrderRevisions.delete(sessionId);
    this.durableQueue.delete(sessionId); this.uncertainTurns.delete(sessionId);
  }

  private applyQueueSnapshot(sessionId: string, result: QueueSnapshot, read: number): void {
    if (result.revision < (this.queueRevisions.get(sessionId) ?? -1)) return;
    this.queueRevisions.set(sessionId, result.revision);
    this.durableQueue.set(sessionId, result.inputs);
    const uncertain = new Set<string>();
    for (const row of result.inputs) if (row.state === 'uncertain') {
      uncertain.add(row.turnId);
      this.noteQueueUncertainty(sessionId, row);
    }
    this.uncertainTurns.set(sessionId, uncertain);
    const local = this.pending.get(sessionId);
    if (local !== undefined) {
      const present = new Set(result.inputs.filter(row => row.state === 'queued' || row.state === 'uncertain').map(row => row.commandId));
      this.pending.set(sessionId, local.filter(item => {
        if (item.status !== 'queued') return true;
        const ack = this.queuedAcks.get(item.clientCommandId);
        // An absent row in a read begun before acceptance (or at the old
        // revision) cannot disprove the ACK. A matching row can take over.
        if (ack && (read <= ack.read || (!present.has(item.clientCommandId) && result.revision <= ack.revision))) return true;
        this.queuedAcks.delete(item.clientCommandId);
        return false;
      }));
    }
    if (typeof result.orderRevision === 'string') this.queueOrderRevisions.set(sessionId, result.orderRevision);
    else this.queueOrderRevisions.delete(sessionId);
    this.notify(sessionId);
  }

  canMoveQueuedInput(sessionId: string, commandId: string, direction: -1 | 1): boolean {
    if (this.queueOrderMutations.has(sessionId) || !this.queueOrderRevisions.has(sessionId)) return false;
    const queue = (this.durableQueue.get(sessionId) ?? []).filter(isQueueInputReorderable);
    const index = queue.findIndex(row => row.commandId === commandId);
    return index >= 0 && index + direction >= 0 && index + direction < queue.length;
  }

  async moveQueuedInput(sessionId: string, commandId: string, direction: -1 | 1): Promise<void> {
    if (!this.canMoveQueuedInput(sessionId, commandId, direction)) throw new Error('当前队列位置不可调整，请刷新后重试');
    const ids = this.durableQueue.get(sessionId)!.filter(isQueueInputReorderable).map(row => row.commandId);
    const index = ids.indexOf(commandId), target = index + direction;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    const expectedRevision = this.queueOrderRevisions.get(sessionId)!;
    this.queueOrderMutations.add(sessionId); this.notify(sessionId);
    const current = this.readFence(sessionId);
    const read = ++this.queueReads;
    try {
      const result = await api.reorderQueue(sessionId, ids, expectedRevision);
      if (current()) this.applyQueueSnapshot(sessionId, result, read);
    }
    finally { await this.refreshQueue(sessionId); this.queueOrderMutations.delete(sessionId); this.notify(sessionId); }
  }

  async cancelQueued(sessionId: string, commandId: string): Promise<void> {
    await api.cancelQueued(sessionId, commandId);
    this.queuedAcks.delete(commandId);
    this.pending.set(sessionId, (this.pending.get(sessionId) ?? []).filter(item => item.clientCommandId !== commandId));
    await this.refreshQueue(sessionId);
  }

  bindDraftRecall(sessionId: string, apply: (recall: () => Promise<void>) => Promise<void>): () => void {
    this.draftRecalls.set(sessionId, apply);
    this.notify(sessionId);
    return () => { if (this.draftRecalls.get(sessionId) === apply) this.draftRecalls.delete(sessionId); };
  }

  canRecallQueuedInput(sessionId: string, commandId: string): boolean {
    const row = this.durableQueue.get(sessionId)?.find(input => input.commandId === commandId);
    return this.draftRecalls.has(sessionId) && !this.queueOrderMutations.has(sessionId) && row !== undefined && isQueueInputReorderable(row);
  }

  async recallQueuedToComposer(sessionId: string, commandId: string): Promise<void> {
    const apply = this.draftRecalls.get(sessionId);
    if (apply === undefined || !this.canRecallQueuedInput(sessionId, commandId)) throw new Error('请在主栏打开仍在排队的消息');
    this.queueOrderMutations.add(sessionId); this.notify(sessionId);
    try {
      await apply(async () => {
        await api.recallQueuedInput(sessionId, commandId);
        this.queuedAcks.delete(commandId);
        this.outbox.delete(commandId);
        await cache.deleteOutbox(commandId).catch(() => undefined);
        this.pending.set(sessionId, (this.pending.get(sessionId) ?? []).filter(item => item.clientCommandId !== commandId));
      });
    } finally { await this.refreshQueue(sessionId); this.queueOrderMutations.delete(sessionId); this.notify(sessionId); }
  }

  getHot(sessionId: string): HotItem[] {
    return [...(this.hot.get(sessionId)?.values() ?? [])];
  }

  getHotRecovery(sessionId: string): HotRecovery | undefined { return this.hotRecoveries.get(sessionId); }
  getCompletedProjection(sessionId: string): RecoveredCompletion[] { return this.completedProjections.get(sessionId) ?? []; }
  getCompletedRecovery(sessionId: string): CompletedRecovery | undefined { return this.completedRecoveries.get(sessionId); }

  /** 按 turnId 分组，供虚拟列表渲染 */
  getTurns(sessionId: string, history = this.isViewingConversationHistory(sessionId)): TurnModel[] {
    const session = this.sessions.get(sessionId);
    const boundary = session?.conversation;
    // Memoized rows render agent-specific content. History can arrive before
    // the session identity is restored after a feed reset.
    const scope = `${sessionId}:${history ? 'history' : 'current'}:`;
    const cacheKey = `${scope}${session?.agent ?? ''}:${boundary?.uuid ?? ''}`;
    for (const key of this.groupedTurns.keys()) {
      if (key.startsWith(scope) && key !== cacheKey) {
        this.groupedTurns.delete(key); this.completedTurnViews.delete(key); this.derived.delete(key);
      }
    }
    const cached = this.derived.get(cacheKey);
    const version = this.getSessionProjectionVersion(sessionId);
    if (cached?.version === version) return cached.turns;
    const completedViews = this.completedTurnViews.get(cacheKey) ?? new Map<string, TurnModel>();
    this.completedTurnViews.set(cacheKey, completedViews);
    const events = this.getConversationEvents(sessionId, history);
    let grouped = this.groupedTurns.get(cacheKey);
    if (grouped?.source !== events) {
      // A sparse insertion or replacement drops this grouping in eventSetChanged.
      // Only extend an unchanged projection prefix, never mutate a published turn.
      const extend = grouped !== undefined && boundary === undefined && !history &&
        !this.sessions.get(sessionId)?.historyProjection?.excludedTurnIds.length &&
        grouped.source.length < events.length && grouped.source.at(-1) === events[grouped.source.length - 1];
      const start = extend ? grouped!.source.length : 0;
      if (!extend) grouped = { source: events, turns: new Map(), order: [], orphans: [] };
      const { turns, order, orphans } = grouped!;
      const touched = new Set<string>();
      for (let i = start; i < events.length; i++) {
        const event = events[i]!;
        if (event.turnId === null) { orphans.push(event); continue; }
        let turn = turns.get(event.turnId);
        if (!touched.has(event.turnId)) {
          if (!turn) order.push(event.turnId);
          turn = { ...turn, turnId: event.turnId, events: turn ? [...turn.events] : [] };
          turns.set(event.turnId, turn);
          touched.add(event.turnId);
        }
        turn!.events.push(event);
        if (event.kind === 'user.message') turn!.legacyUser = event;
        if (event.kind === 'turn.started') turn!.started = event;
        if (event.kind === 'turn.completed') turn!.completed = event;
      }
      grouped = { source: events, turns, order, orphans };
      this.groupedTurns.set(cacheKey, grouped);
      if (!extend) for (const id of completedViews.keys()) if (!turns.has(id)) completedViews.delete(id);
    }
    const { turns: groups, orphans } = grouped;
    const order = [...grouped.order];
    const overlays = new Map<string, TurnModel>();
    const overlay = (turnId: string): TurnModel => {
      const existing = overlays.get(turnId);
      if (existing) return existing;
      const group = groups.get(turnId);
      if (!group) order.push(turnId);
      const turn = { ...reduceTurn([], []), turnId, events: [], ...group, hot: [] };
      overlays.set(turnId, turn);
      return turn;
    };
    if (!history) {
      for (const item of this.getHot(sessionId)) if (item.turnId != null) overlay(item.turnId).hot.push(item);
      for (const item of this.getCompletedProjection(sessionId)) if (item.turnId !== null) (overlay(item.turnId).recovered ??= []).push(item);
      for (const pending of this.getPending(sessionId)) {
        const turnId = pending.turnId ?? `pending-${pending.clientCommandId}`;
        const existing = groups.has(turnId) || overlays.has(turnId);
        const turn = overlay(turnId);
        if (existing) { (turn.pendingInputs ??= []).push(pending); continue; }
        turn.state = 'starting';
        turn.user = { text: pending.text, images: pending.images, contentParts: pending.contentParts, at: pending.at };
        turn.startedAt = pending.at;
        turn.pending = pending;
      }
    }
    this.orphans.set(sessionId, orphans);
    const activeTurn = order.findLast(id => {
      const turn = overlays.get(id) ?? groups.get(id)!;
      return turn.completed === undefined && (turn.started !== undefined || !!overlays.get(id)?.hot.length);
    });
    const uncertainTurns = this.uncertainTurns.get(sessionId);
    const turns = order.map((turnId): TurnModel => {
      const extra = overlays.get(turnId);
      if (extra?.pending !== undefined) return extra;
      const turn = extra ?? groups.get(turnId)!;
      const uncertain = uncertainTurns?.has(turnId) === true;
      const stable = extra === undefined && turn.completed !== undefined;
      const prior = completedViews.get(turnId);
      if (stable && prior && (prior.commandState === 'uncertain') === uncertain &&
        (prior.events === turn.events || prior.events.length === turn.events.length && prior.events.every((event, i) => event === turn.events[i]))) return prior;
      const hot = extra?.hot ?? [];
      const active = turnId === activeTurn;
      const view = reduceTurn(turn.events, hot as unknown as OpenItem[], active ? orphans : [], active && this.sessions.get(sessionId)?.status === 'waiting');
      const recoveryIncomplete = active && this.hotRecoveries.get(sessionId)?.coverage === 'partial';
      const lost = turn.completed === undefined && (recoveryIncomplete || (extra?.recovered?.length ?? 0) > 0)
        && !view.live.some(item => item.observation === undefined);
      const model = { ...turn, ...view, hot, turnId, ...(lost ? { observation: 'lost' as const, activity: null } : {}), ...(uncertain ? { commandState: 'uncertain' as const } : {}) };
      if (stable) completedViews.set(turnId, model);
      return model;
    });
    const visible = boundary === undefined || history ? turns : turns.filter(turn => turn.legacyUser !== undefined || turn.pending !== undefined
      || turn.answer.length > 0 || turn.steps.length > 0 || turn.live.length > 0 || (turn.recovered?.length ?? 0) > 0 || turn.goal !== undefined || turn.plan !== undefined);
    this.derived.set(cacheKey, { version, turns: visible });
    return visible;
  }

  // ---------- 命令 ----------

  private cachedCommand(command: Command): Command {
    return command.op === 'answer' && this.sensitiveCommands.has(command.clientCommandId) ? { ...command, answer: { omitted: 'sensitive-answer' } } : command;
  }

  private outboxRecord(entry: OutboxEntry, guarded = false): OutboxRecord {
    const { command, createdAt, status, error } = entry;
    const { clientCommandId } = command;
    return { clientCommandId, command: this.cachedCommand(command), createdAt, status: status === 'queued' ? 'sent' : status,
      ...(guarded ? { dispatchAttempted: true } : {}), ...(error === undefined ? {} : { error }),
      ...(this.sensitiveCommands.has(clientCommandId) ? { sensitive: true } : {}) };
  }

  private persistOutcome(entry: OutboxEntry): void {
    const { clientCommandId: id } = entry.command;
    const write = (async () => {
      try {
        if (entry.status === 'sent') await cache.deleteOutbox(id);
        else await cache.putOutbox(this.outboxRecord(entry));
        if (entry.status === 'sent' && this.outbox.get(id) === entry) {
          this.outbox.delete(id);
          this.sensitiveCommands.delete(id);
        }
        this.ackFailures.delete(id);
      } catch {
        // The persisted dispatch guard remains in force even if both the
        // terminal update and every subsequent storage operation fail.
        this.ackFailures.add(id);
        const warning = '命令回执未能保存，刷新后请先核对执行结果';
        console.warn(warning);
        if ('sessionId' in entry.command) {
          const sessionId = entry.command.sessionId;
          const row = this.pending.get(sessionId)?.find(item => item.clientCommandId === id);
          if (row) row.error = [entry.error, warning].filter(Boolean).join('。');
          this.notify(sessionId);
        }
      }
    })().finally(() => { if (this.ackWrites.get(id) === write) this.ackWrites.delete(id); });
    this.ackWrites.set(id, write);
  }

  private dispatchEntry(entry: OutboxEntry): void {
    const { command } = entry;
    const id = command.clientCommandId;
    if (!entry.durable || entry.status !== 'pending' || this.outbox.get(id) !== entry ||
        this.dispatchWrites.has(id) || this.ackWrites.has(id) || this.ackFailures.has(id)) return;
    if ((command.op === 'answer' || command.op === 'approve') &&
        !this.isInteractionSynced(command.sessionId, command.op, command.op === 'answer' ? command.questionId : command.approvalId)) return;
    // Offline admissions are safe to restore until the first online dispatch.
    // Commit its guard first, then re-check authority after the async write.
    if (!entry.guarded && this.connectionState === 'online') {
      this.dispatchWrites.add(id);
      void cache.putOutbox(this.outboxRecord(entry, true)).then(() => {
        this.dispatchWrites.delete(id);
        entry.guarded = true;
        this.dispatchEntry(entry);
      }, () => {
        this.dispatchWrites.delete(id);
        console.warn('命令发送状态未能保存，已暂停发送');
      });
      return;
    }
    if (command.op === 'answer' || command.op === 'approve') this.dispatchInteraction(command);
    else this.sendAdmitted(command);
  }

  private enqueue(command: Command, sensitive = false): Promise<boolean> {
    if (sensitive) this.sensitiveCommands.add(command.clientCommandId);
    const createdAt = Date.now();
    const entry: OutboxEntry = { command, status: 'pending', durable: false, createdAt, guarded: this.connectionState === 'online' };
    this.outbox.set(command.clientCommandId, entry);
    if (command.op === 'approve' || command.op === 'answer') {
      this.interactionSubmissions.set(JSON.stringify([command.sessionId, command.op, command.op === 'answer' ? command.questionId : command.approvalId]), { commandId: command.clientCommandId, status: 'pending' });
      this.notify(command.sessionId);
    }
    return cache.putOutbox(this.outboxRecord(entry, entry.guarded)).then(() => {
      entry.durable = true;
      this.dispatchEntry(entry);
      return true;
    }, () => {
      if (entry.status !== 'pending') return false;
      entry.status = 'failed';
      if (command.op === 'approve' || command.op === 'answer') {
        const key = JSON.stringify([command.sessionId, command.op, command.op === 'answer' ? command.questionId : command.approvalId]);
        if (this.interactionSubmissions.get(key)?.commandId === command.clientCommandId) this.interactionSubmissions.set(key, { commandId: command.clientCommandId, status: 'failed', error: '答案未能保存，请重试' });
      }
      for (const item of this.pending.get('sessionId' in command ? command.sessionId : '') ?? []) if (item.clientCommandId === command.clientCommandId) { item.status = 'failed'; item.error = '消息未能保存，正文和附件仍在草稿中'; }
      this.notify();
      return false;
    });
  }

  private replayOutbox(): void {
    for (const entry of this.outbox.values()) this.dispatchEntry(entry);
  }

  private latestInteractionEvent(sessionId: string, op: 'answer' | 'approve', id: string): StoredEvent | undefined {
    return this.getEvents(sessionId).findLast(event => op === 'answer'
      ? event.kind === 'question' && (event.data as EventData['question']).questionId === id
      : (event.kind === 'approval.request' || event.kind === 'approval.resolved') && (event.data as { approvalId: string }).approvalId === id);
  }

  private interactionState(command: Extract<Command, { op: 'answer' | 'approve' }>): 'pending' | 'awaiting' | 'resolved' | 'unknown' {
    const event = this.latestInteractionEvent(command.sessionId, command.op, command.op === 'answer' ? command.questionId : command.approvalId);
    if (event === undefined) return 'unknown';
    const data = event.data as EventData['question'] | EventData['approval.request'];
    if (event.kind === 'approval.resolved' || 'status' in data && (data.status === 'answered' || data.status === 'skipped')) return 'resolved';
    return data.submission === 'sent' || data.submission === 'uncertain' || data.submission === 'queued' ? 'awaiting' : 'pending';
  }

  private dispatchInteraction(command: Extract<Command, { op: 'answer' | 'approve' }>): void {
    const state = this.interactionState(command);
    if (state === 'resolved') {
      const entry = this.outbox.get(command.clientCommandId)!;
      entry.status = 'sent';
      this.dispatchedInteractions.delete(command.clientCommandId);
      this.persistOutcome(entry);
      return;
    }
    const recovery = command.retryOf !== undefined && state === 'awaiting';
    if (state !== 'pending' && !recovery || this.dispatchedInteractions.has(command.clientCommandId)) return;
    this.dispatchedInteractions.add(command.clientCommandId);
    this.sendAdmitted(command);
  }

  private replayInteractionOutbox(sessionId: string): void {
    for (const entry of this.outbox.values()) if (entry.status === 'pending' && entry.durable === true &&
      (entry.command.op === 'answer' || entry.command.op === 'approve') && entry.command.sessionId === sessionId) this.dispatchEntry(entry);
  }

  private refreshInteractionAuthorities(sessionId: string): void {
    this.interactionRefreshSessions.add(sessionId);
    if (this.interactionRefreshScheduled) return;
    this.interactionRefreshScheduled = true;
    queueMicrotask(() => {
      this.interactionRefreshScheduled = false;
      const sessions = [...this.interactionRefreshSessions];
      this.interactionRefreshSessions.clear();
      for (const id of sessions) this.readInteractionAuthorities(id);
    });
  }

  private readInteractionAuthorities(sessionId: string): void {
    if (!this.isSessionSynced(sessionId) || typeof api.interaction !== 'function') return;
    const candidates = new Map<string, { op: 'answer' | 'approve'; id: string; seq: number; durable: boolean }>();
    for (const event of this.getEvents(sessionId)) {
      if (event.kind !== 'question' && event.kind !== 'approval.request' && event.kind !== 'approval.resolved') continue;
      const op = event.kind === 'question' ? 'answer' : 'approve';
      const data = event.data as EventData['question'] | EventData['approval.request'];
      const id = op === 'answer' ? (data as EventData['question']).questionId : (data as EventData['approval.request']).approvalId;
      const key = JSON.stringify([sessionId, op, id]);
      if (event.kind === 'approval.resolved' || 'status' in data && (data.status === 'answered' || data.status === 'skipped')) candidates.delete(key);
      else candidates.set(key, { op, id, seq: event.seq, durable: false });
    }
    for (const entry of this.outbox.values()) if (entry.durable === true && entry.status === 'pending' &&
      (entry.command.op === 'answer' || entry.command.op === 'approve') && entry.command.sessionId === sessionId) {
      const op = entry.command.op;
      const id = op === 'answer' ? (entry.command as Extract<Command, { op: 'answer' }>).questionId : (entry.command as Extract<Command, { op: 'approve' }>).approvalId;
      candidates.set(JSON.stringify([sessionId, op, id]), { op, id, seq: 0, durable: true });
    }
    const watermark = Math.max(this.maxSeq(sessionId), this.sessionServerEnds.get(sessionId) ?? 0, this.sessionStreamEnds.get(sessionId) ?? 0);
    const attempt = `${this.connectionEpoch}:${watermark}`;
    for (const [key, candidate] of [...candidates].sort(([, a], [, b]) => Number(b.durable) - Number(a.durable) || b.seq - a.seq)) {
      if (this.interactionLookups.size >= 4) break;
      if (this.isInteractionSynced(sessionId, candidate.op, candidate.id) || this.interactionLookups.has(key) || this.interactionLookupAttempts.get(key) === attempt) continue;
      void this.refreshInteraction(sessionId, candidate.op, candidate.id).catch(() => undefined);
    }
  }

  pendingApprovalError(sessionId: string): string | undefined { return this.pendingApprovalErrors.get(sessionId); }

  discoverPendingApprovals(sessionId: string): Promise<void> {
    if (typeof api.pendingApprovals !== 'function' || this.connectionState !== 'online' || this.sessionRollbacks.has(sessionId)) return Promise.resolve();
    const running = this.pendingApprovalLookups.get(sessionId);
    if (running !== undefined) return running;
    const current = this.readFence(sessionId, true);
    const lookup = (async () => {
      try {
        let after: string | undefined;
        do {
          const result = await api.pendingApprovals(sessionId, after);
          if (!current()) return;
          if (result.sessionId !== sessionId || !Number.isSafeInteger(result.throughSeq) || result.throughSeq < 0 ||
            !Array.isArray(result.events) || result.events.length > 50 || result.events.some(event => event.sessionId !== sessionId ||
              event.kind !== 'approval.request' || !isValidEventData('approval.request', event.data) || !Number.isSafeInteger(event.seq) ||
              event.seq < 1 || event.seq > result.throughSeq) ||
            result.nextCursor !== undefined && (typeof result.nextCursor !== 'string' || result.nextCursor.length > 2048 || result.nextCursor <= (after ?? '')))
            throw new Error('待审批记录身份或分页水位不匹配');
          for (const event of result.events) {
            if (event.seq <= (this.sessions.get(sessionId)?.conversation?.resetSeq ?? 0)) continue;
            const key = JSON.stringify([sessionId, 'approve', (event.data as EventData['approval.request']).approvalId]);
            const authority = this.interactionAuthorities.get(key);
            if ((authority?.throughSeq ?? -1) <= result.throughSeq) this.interactionAuthorities.set(key, { found: true, throughSeq: result.throughSeq });
            // Sparse original rows do not certify the missing history between
            // them. Existing WS resolutions always keep their newer sequence.
            if (!this.events.get(sessionId)?.has(event.seq)) this.applyEvent(event, true);
          }
          after = result.nextCursor;
          this.notify(sessionId);
        } while (after !== undefined);
        this.pendingApprovalErrors.delete(sessionId);
      } catch {
        if (current()) this.pendingApprovalErrors.set(sessionId, '待审批记录读取失败，请重新核对');
      }
    })().finally(() => {
      if (this.pendingApprovalLookups.get(sessionId) === lookup) this.pendingApprovalLookups.delete(sessionId);
      if (!current()) return;
      this.refreshInteractionAuthorities(sessionId);
      this.notify(sessionId);
    });
    this.pendingApprovalLookups.set(sessionId, lookup);
    return lookup;
  }

  async refreshInteraction(sessionId: string, op: 'answer' | 'approve', id: string): Promise<void> {
    const current = this.readFence(sessionId, true);
    const key = JSON.stringify([sessionId, op, id]);
    const running = this.interactionLookups.get(key);
    if (running !== undefined) return running;
    if (this.interactionLookups.size >= 4) {
      await Promise.race([...this.interactionLookups.values()].map(lookup => lookup.catch(() => undefined)));
      if (!current()) return;
      return this.refreshInteraction(sessionId, op, id);
    }
    const watermark = Math.max(this.maxSeq(sessionId), this.sessionServerEnds.get(sessionId) ?? 0, this.sessionStreamEnds.get(sessionId) ?? 0);
    this.interactionLookupAttempts.set(key, `${this.connectionEpoch}:${watermark}`);
    const lookup = api.interaction(sessionId, op, id).then(result => {
      if (!current()) return;
      if (!Number.isSafeInteger(result.throughSeq) || result.throughSeq < watermark) {
        this.sessionRollbacks.add(sessionId);
        void Promise.resolve(this.sessionHydrations.get(sessionId)).catch(() => undefined).then(() => this.interests.has(sessionId) ? this.ensureSession(sessionId) : undefined).catch(() => undefined);
        return;
      }
      this.sessionServerEnds.set(sessionId, Math.max(result.throughSeq, this.sessionServerEnds.get(sessionId) ?? 0));
      const event = result.event;
      if (event !== null && (event.sessionId !== sessionId || !Number.isSafeInteger(event.seq) || event.seq < 1 || event.seq > result.throughSeq ||
        (op === 'answer' ? event.kind !== 'question' || (event.data as EventData['question']).questionId !== id
          : (event.kind !== 'approval.request' && event.kind !== 'approval.resolved') || (event.data as { approvalId: string }).approvalId !== id))) return;
      this.interactionAuthorities.set(key, { found: event !== null, throughSeq: result.throughSeq });
      // The endpoint returns immutable real journal rows. An older GET may
      // add a missing row, but cannot replace a row already delivered by WS.
      if (event !== null && !this.events.get(sessionId)?.has(event.seq)) this.applyEvent(event, true);
    }).finally(() => {
      if (this.interactionLookups.get(key) === lookup) this.interactionLookups.delete(key);
      if (!current()) return;
      this.replayInteractionOutbox(sessionId);
      for (const subscribed of this.subscribed) this.refreshInteractionAuthorities(subscribed);
      this.notify(sessionId);
    });
    this.interactionLookups.set(key, lookup);
    return lookup;
  }

  restoreOutbox(): Promise<void> {
    return this.restoration ??= this.readOutbox().catch(() => {
      this.restoration = undefined;
      console.warn('发件箱读取失败，已保留本地记录');
    });
  }

  private async readOutbox(): Promise<void> {
    const entries: OutboxRecord[] = await cache.getOutbox();
    for (const entry of entries) {
      if (this.outbox.has(entry.clientCommandId) || this.ackWrites.has(entry.clientCommandId) || this.ackFailures.has(entry.clientCommandId)) continue;
      const restored = restoreOutboxEntry(entry);
      const { command, status, error } = restored;
      this.outbox.set(entry.clientCommandId, restored);
      if (command.op === 'interrupt' && entry.status === 'pending') {
        this.interruptRequests.set(command.sessionId, { commandId: command.clientCommandId, error });
        if (status === 'failed') this.persistOutcome(restored);
      }
      if (command.op === 'approve' || command.op === 'answer') this.interactionSubmissions.set(JSON.stringify([command.sessionId, command.op, command.op === 'answer' ? command.questionId : command.approvalId]), { commandId: command.clientCommandId, status: status === 'uncertain' ? 'uncertain' : status === 'failed' ? 'failed' : 'pending', ...(entry.sensitive && status === 'failed' ? { error: '敏感回答未保留，请重新输入；已送达的回应以原生状态为准。' } : {}) });
      if (command.op === 'send') {
        const list = this.pending.get(command.sessionId) ?? [];
        if (list.some(row => row.clientCommandId === command.clientCommandId)) continue;
        list.push({ clientCommandId: command.clientCommandId, text: command.text, images: command.images, contentParts: command.contentParts, error,
          ...(command.intent !== 'steer' || command.expectedTurnId === undefined ? {} : { turnId: command.expectedTurnId }), at: new Date(entry.createdAt).toISOString(), status });
        this.pending.set(command.sessionId, list);
      }
      if ('sessionId' in command) this.notify(command.sessionId);
    }
  }

  sendMessage(sessionId: string, text: string, images: string[] = []): PendingMessage {
    const clientCommandId = ulid();
    const pending: PendingMessage = { clientCommandId, text, ...(images.length === 0 ? {} : { images }), at: nowIso(), status: 'pending' };
    const list = this.pending.get(sessionId) ?? [];
    list.push(pending);
    this.pending.set(sessionId, list);
    this.enqueue({
      op: 'send',
      clientCommandId,
      sessionId,
      text,
      ...(images.length === 0 ? {} : { images }),
    });
    this.notify(sessionId);
    return pending;
  }

  /** Resolve only after IndexedDB admits the exact command. A network ACK
   * is separate; offline acceptance still retains the complete input. */
  async sendStructuredMessage(sessionId: string, text: string, contentParts: InputContent, intent: InputIntent = 'send', expectedTurnId?: string, commandId = ulid()): Promise<{ commandId: string }> {
    if (this.isViewingConversationHistory(sessionId)) throw new Error('正在查看此前对话，请先返回当前对话');
    if (!isInputContent(contentParts, text)) throw new Error('结构化输入与正文不一致或含有未授权字段');
    const command: Command = { op: 'send', clientCommandId: commandId, sessionId, text, contentParts: structuredClone(contentParts), intent,
      ...(expectedTurnId === undefined ? {} : { expectedTurnId }) };
    const payload = JSON.stringify(command);
    if (this.creating.has(commandId)) throw new Error('同一发送命令的内容已变化');
    if (this.durableQueue.get(sessionId)?.some(row => row.commandId === commandId && row.state === 'uncertain')) {
      throw new Error('请先核对原生执行结果，不能直接重发结果未确认的输入');
    }
    const admitting = this.admissions.get(commandId);
    if (admitting !== undefined) {
      if (admitting.payload !== payload) throw new Error('同一发送命令的内容已变化');
      if (!await admitting.saved) throw new Error('消息未能保存，正文和附件仍在草稿中');
      return { commandId };
    }
    const existing = this.outbox.get(commandId);
    if (existing) {
      if (JSON.stringify(existing.command) !== payload) throw new Error('同一发送命令的内容已变化');
      if (existing.status === 'uncertain' || this.ackFailures.has(commandId)) throw new Error('请先核对原生执行结果，不能直接重发结果未确认的输入');
      if (existing.durable) return { commandId };
    }
    const pending: PendingMessage = { clientCommandId: commandId, text, contentParts: structuredClone(contentParts),
      ...(intent !== 'steer' || expectedTurnId === undefined ? {} : { turnId: expectedTurnId }), at: nowIso(), status: 'pending' };
    const previous = this.pending.get(sessionId) ?? [];
    this.pending.set(sessionId, [...previous.filter(item => item.clientCommandId !== commandId), pending]);
    const admission = { payload, saved: this.enqueue(command) };
    this.admissions.set(commandId, admission);
    this.notify(sessionId);
    try {
      if (!await admission.saved) throw new Error('消息未能保存，正文和附件仍在草稿中');
      return { commandId };
    } finally {
      if (this.admissions.get(commandId) === admission) this.admissions.delete(commandId);
    }
  }
  bindDraftRecovery(sessionId: string, recover: (input: Extract<Command, { op: 'send' }>) => boolean): () => void {
    this.draftRecovery.set(sessionId, recover);
    return () => { if (this.draftRecovery.get(sessionId) === recover) this.draftRecovery.delete(sessionId); };
  }
  canRecoverFailedInput(commandId?: string): boolean {
    const entry = commandId === undefined ? undefined : this.outbox.get(commandId);
    return entry?.status === 'failed' && entry.command.op === 'send';
  }
  recoverFailedInput(sessionId: string, commandId: string): void {
    const entry = this.outbox.get(commandId);
    if (entry?.status !== 'failed' || entry.command.op !== 'send' || entry.command.sessionId !== sessionId) throw new Error('请先核对原生执行结果，不能直接重发结果未确认的输入');
    if (this.draftRecovery.get(sessionId)?.(entry.command) !== true) throw new Error('请先打开该会话的输入框，待草稿恢复后再操作');
  }

  approve(sessionId: string, approvalId: string, optionId: string): void {
    if (!this.isInteractionSynced(sessionId, 'approve', approvalId) || this.interactionState({ op: 'approve', clientCommandId: '', sessionId, approvalId, optionId }) !== 'pending') return;
    if (['pending', 'sent', 'uncertain'].includes(this.getInteractionSubmission(sessionId, 'approve', approvalId)?.status ?? '')) return;
    this.enqueue({ op: 'approve', clientCommandId: ulid(), sessionId, approvalId, optionId });
  }

  retryDshApproval(sessionId: string, recovery: Extract<DshApprovalRecoveryView, { status: 'available' }>): boolean {
    if (this.getSession(sessionId)?.agent !== 'dsh' || !this.isInteractionSynced(sessionId, 'approve', recovery.approvalId)
      || ['pending', 'sent'].includes(this.getInteractionSubmission(sessionId, 'approve', recovery.approvalId)?.status ?? '')) return false;
    const command = { op: 'approve' as const, clientCommandId: ulid(), sessionId, approvalId: recovery.approvalId, optionId: recovery.optionId, retryOf: recovery.retryOf };
    if (['resolved', 'unknown'].includes(this.interactionState(command))) return false;
    this.enqueue(command); return true;
  }

  getInteractionSubmission(sessionId: string, op: 'answer' | 'approve', id: string): InteractionSubmission | undefined {
    return this.interactionSubmissions.get(JSON.stringify([sessionId, op, id]));
  }

  isDshApprovalRetry(sessionId: string, approvalId: string): boolean {
    const submission = this.getInteractionSubmission(sessionId, 'approve', approvalId);
    const command = submission === undefined ? undefined : this.outbox.get(submission.commandId)?.command;
    return this.getSession(sessionId)?.agent === 'dsh' && command?.op === 'approve' && command.retryOf !== undefined;
  }

  retryDshQuestion(sessionId: string, recovery: Extract<DshQuestionRecoveryView, { status: 'available' }>): boolean {
    if (this.getSession(sessionId)?.agent !== 'dsh' || !this.isInteractionSynced(sessionId, 'answer', recovery.questionId)
      || ['pending', 'sent', 'queued'].includes(this.getInteractionSubmission(sessionId, 'answer', recovery.questionId)?.status ?? '')) return false;
    const answers = recovery.items.map(({ id, selected, custom }) => ({ id, selected: [...selected], ...(custom === undefined ? {} : { custom }) }));
    const command = { op: 'answer' as const, clientCommandId: ulid(), sessionId, questionId: recovery.questionId,
      answer: { answers }, retryOf: recovery.retryOf };
    if (['resolved', 'unknown'].includes(this.interactionState(command))) return false;
    this.enqueue(command); return true;
  }

  isDshQuestionRetry(sessionId: string, questionId: string): boolean {
    const submission = this.getInteractionSubmission(sessionId, 'answer', questionId);
    const command = submission === undefined ? undefined : this.outbox.get(submission.commandId)?.command;
    return this.getSession(sessionId)?.agent === 'dsh' && command?.op === 'answer' && command.retryOf !== undefined;
  }

  answer(sessionId: string, questionId: string, answer: unknown, delivery?: { intent?: 'send' | 'queue' | 'steer'; expectedTurnId?: string }): void {
    if (!this.isInteractionSynced(sessionId, 'answer', questionId) || this.interactionState({ op: 'answer', clientCommandId: '', sessionId, questionId, answer }) !== 'pending') return;
    if (['pending', 'sent', 'queued', 'uncertain'].includes(this.getInteractionSubmission(sessionId, 'answer', questionId)?.status ?? '')) return;
    const question = this.getEvents(sessionId).findLast(event => event.kind === 'question' && (event.data as EventData['question']).questionId === questionId);
    this.enqueue({ op: 'answer', clientCommandId: ulid(), sessionId, questionId, answer, ...delivery }, (question?.data as EventData['question'] | undefined)?.isSecret === true);
  }

  interruptError(sessionId: string): string | undefined {
    return this.interruptRequests.get(sessionId)?.error;
  }

  interrupt(sessionId: string, expectedTurnId: string | undefined): void {
    if (expectedTurnId === undefined) {
      this.interruptRequests.set(sessionId, { error: '当前轮次还在同步，请确认后再停止' });
      this.notify();
      return;
    }
    const clientCommandId = ulid();
    this.interruptRequests.set(sessionId, { commandId: clientCommandId });
    this.notify();
    void this.enqueue({ op: 'interrupt', clientCommandId, sessionId, expectedTurnId, createdAt: Date.now() }).then(saved => {
      if (!saved && this.interruptRequests.get(sessionId)?.commandId === clientCommandId) {
        this.interruptRequests.set(sessionId, { commandId: clientCommandId, error: '停止请求未能保存，请重试' });
        this.notify();
      }
    });
  }

  setAccessMode(sessionId: string, accessMode: string): void {
    this.enqueue({ op: 'set-access-mode', clientCommandId: ulid(), sessionId, accessMode });
  }

  setModel(sessionId: string, model: string): void {
    this.enqueue({ op: 'set-model', clientCommandId: ulid(), sessionId, model });
  }

  rename(sessionId: string, title: string): void {
    this.enqueue({ op: 'rename', clientCommandId: ulid(), sessionId, title });
  }

  archive(sessionId: string, archived: boolean): void {
    this.enqueue({ op: 'archive', clientCommandId: ulid(), sessionId, archived });
  }

  setPinned(sessionId: string, pinned: boolean): void {
    this.enqueue({ op: 'pin', clientCommandId: ulid(), sessionId, pinned });
  }

  async createSession(input: {
    agentPreset?: string;
    workspaceId: string;
    agent: string;
    providerId?: string | null;
    model?: string;
    reasoningEffort?: string;
    accessMode?: string;
    parentId?: string;
  }, clientCommandId = ulid()): Promise<string> {
    const command: Command = {
      op: 'create-session',
      clientCommandId,
      workspaceId: input.workspaceId,
      agent: input.agent,
      ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      ...(input.accessMode === undefined ? {} : { accessMode: input.accessMode }),
      ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
    };
    const payload = JSON.stringify(command);
    const running = this.creating.get(clientCommandId);
    if (running) {
      if (running.payload !== payload) throw new Error('同一创建命令的内容已变化');
      return running.result;
    }
    if (this.admissions.has(clientCommandId) || this.outbox.has(clientCommandId)) throw new Error('同一创建命令的内容已变化');
    const creation = { payload, result: this.submitCreation(command) };
    this.creating.set(clientCommandId, creation);
    try { return await creation.result; }
    finally { this.creating.delete(clientCommandId); }
  }

  private async submitCreation(command: Extract<Command, { op: 'create-session' }>): Promise<string> {
    const result = await api.command(command);
    if (!result.ok) throw Object.assign(new Error(result.error ?? '创建会话失败'), { creationRejected: result.code !== undefined && result.code !== 'uncertain' });
    const value = result.value as { sessionId?: string } | undefined;
    if (value?.sessionId) this.sessionCreationCommands.set(value.sessionId, command.clientCommandId);
    return value?.sessionId ?? '';
  }

  setReasoningEffort(sessionId: string, reasoningEffort: string): void {
    this.enqueue({ op: 'set-reasoning-effort', clientCommandId: ulid(), sessionId, reasoningEffort });
  }

  // ---------- 草稿 ----------

  getDraft(sessionId: string): { text: string; fileIds: string[] } {
    return this.drafts.get(sessionId) ?? { text: '', fileIds: [] };
  }

  setDraft(sessionId: string, text: string, fileIds: string[] = []): void {
    this.drafts.set(sessionId, { text, fileIds });
    void cache.putDraft({ sessionId, text, fileIds });
    const pending = this.preparedDraftWrites.get(sessionId) ?? Promise.resolve();
    const write = pending.catch(() => undefined).then(async () => {
      const previous = await this.preparationStore.getDraft(sessionId);
      await this.preparationStore.putDraft({ sessionId, revision: (previous?.revision ?? 0) + 1, text,
        contentParts: { version: 1, parts: fileIds.map(fileId => ({ type: 'image', fileId })) }, updatedAt: Date.now() }, previous?.revision ?? 0);
    });
    this.preparedDraftWrites.set(sessionId, write); void write.catch(() => undefined);
    const existing = this.draftTimers.get(sessionId);
    if (existing !== undefined) clearTimeout(existing);
    this.draftTimers.set(
      sessionId,
      setTimeout(() => {
        void this.flushDraft(sessionId).catch(() => undefined);
      }, 1000),
    );
  }

  /** 立即把草稿写进 IndexedDB 与服务端（"带到…"后马上跳转时用） */
  async flushDraft(sessionId: string): Promise<void> {
    const draft = this.getDraft(sessionId);
    await cache.putDraft({ sessionId, text: draft.text, fileIds: draft.fileIds });
    await this.preparedDraftWrites.get(sessionId);
    await this.syncedLegacyDrafts.sync(sessionId);
    const state = this.syncedLegacyDrafts.state(sessionId);
    if (state?.error !== undefined) throw new Error(state.error);
  }

  async loadDraft(sessionId: string): Promise<{ text: string; fileIds: string[] }> {
    const local = await cache.getDraft(sessionId).catch(() => undefined);
    if (local !== undefined) {
      this.drafts.set(sessionId, { text: local.text, fileIds: local.fileIds });
      return { text: local.text, fileIds: local.fileIds };
    }
    const remote = await api.draft(sessionId).catch(() => undefined);
    if (remote !== undefined) {
      this.drafts.set(sessionId, { text: remote.text, fileIds: remote.fileIds });
      return { text: remote.text, fileIds: remote.fileIds };
    }
    return { text: '', fileIds: [] };
  }
}

export const store = new AppStore();

// 便于 e2e 与排错观察内部状态（只读用途）
(globalThis as { __wdccStore?: AppStore }).__wdccStore = store;
