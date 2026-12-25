/** IndexedDB 缓存（SPEC 7.5） */
import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction, type OpenDBCallbacks } from 'idb';
import type { PermissionState, SessionDto, StoredEvent } from '@webdcc/protocol';

export interface CachedSession {
  id: string;
  workspaceId: string;
  agent: string;
  title?: string;
  conversation?: SessionDto['conversation'];
  historyProjection?: SessionDto['historyProjection'];
  lastSeq?: number;
  lastUsedAt?: string;
  /** Sequence of the feed batch which last committed this row. */
  feedRevision?: number;
  status: string;
  updatedAt: string;
  pinned?: boolean;
  archived?: boolean;
  providerId?: string | null;
  model?: string;
  reasoningEffort?: string;
  accessMode?: string;
  permissions?: PermissionState;
  parentId?: string;
  handoffKind?: SessionDto['handoffKind'];
}

export interface CachedDraft {
  sessionId: string;
  text: string;
  fileIds: string[];
}

export interface CachedCommand {
  clientCommandId: string;
  command: unknown;
  status: 'pending' | 'sent' | 'failed' | 'uncertain';
  createdAt: number;
  enqueueOrdinal?: number;
  sensitive?: true;
  error?: string;
}

interface WebdccSchema extends DBSchema {
  events: { key: [string, number]; value: StoredEvent; indexes: { bySession: string } };
  sessions: { key: string; value: CachedSession };
  meta: { key: string; value: unknown };
  drafts: { key: string; value: CachedDraft };
  outbox: { key: string; value: CachedCommand };
}

/** A blocked IDBOpenDBRequest cannot be cancelled. Reject this attempt, but
 * release its eventual connection without invalidating a newer attempt. */
export function openRecoverableDatabase<T extends DBSchema>(
  name: string, version: number, upgrade: NonNullable<OpenDBCallbacks<T>['upgrade']>,
  invalidate: (attempt: Promise<IDBPDatabase<T>>) => void,
): Promise<IDBPDatabase<T>> {
  const forget = () => invalidate(attempt);
  const attempt = new Promise<IDBPDatabase<T>>((resolve, reject) => {
    let blocked = false;
    openDB<T>(name, version, {
      upgrade,
      blocked() {
        blocked = true;
        reject(new Error('本地数据库升级被阻止，请关闭其他打开的页面后重试'));
      },
      blocking(_oldVersion, _newVersion, event) {
        forget();
        (event.target as IDBDatabase).close();
      },
      terminated: forget,
    }).then(database => {
      if (blocked) database.close();
      else resolve(database);
    }, reject);
  });
  void attempt.catch(forget);
  return attempt;
}

let dbPromise: Promise<IDBPDatabase<WebdccSchema>> | undefined;

function db(): Promise<IDBPDatabase<WebdccSchema>> {
  dbPromise ??= openRecoverableDatabase<WebdccSchema>('webdcc', 1, database => {
    const events = database.createObjectStore('events', { keyPath: ['sessionId', 'seq'] });
    events.createIndex('bySession', 'sessionId');
    database.createObjectStore('sessions', { keyPath: 'id' });
    database.createObjectStore('meta');
    database.createObjectStore('drafts', { keyPath: 'sessionId' });
    database.createObjectStore('outbox', { keyPath: 'clientCommandId' });
  }, attempt => {
    if (dbPromise === attempt) dbPromise = undefined;
  });
  return dbPromise;
}

// Observe both request failures and transaction aborts. A synchronous error
// (e.g. DataCloneError) must also roll back any requests already queued.
async function commit(tx: Pick<IDBPTransaction, 'abort' | 'done'>, write: () => Promise<void>): Promise<void> {
  try {
    await Promise.all([tx.done, write()]);
  } catch (error) {
    try { tx.abort(); } catch (abortError) {
      if (!(abortError instanceof DOMException && abortError.name === 'InvalidStateError')) throw abortError;
    }
    await Promise.allSettled([tx.done]);
    throw error;
  }
}

/** Logical UTF-8 JSON size, not the browser's physical IndexedDB allocation. */
interface EventAccounting { count: number; bytes: number; maxSeq: number }
const encoder = new TextEncoder();
const eventBytes = (event: StoredEvent): number => encoder.encode(JSON.stringify(event)).byteLength;
type EventWrite = IDBPTransaction<WebdccSchema, ['events', 'meta'], 'readwrite'>;

async function eventAccounting(tx: EventWrite, sessionId: string): Promise<EventAccounting> {
  const saved = await tx.objectStore('meta').get(`eventAccounting:${sessionId}`) as EventAccounting | undefined;
  if (saved && [saved.count, saved.bytes, saved.maxSeq].every(n => Number.isSafeInteger(n) && n >= 0)) return saved;
  // Older databases have no counters. Bootstrap one session without loading
  // its entire transcript into memory. Subsequent appends need no event reads.
  const totals = { count: 0, bytes: 0, maxSeq: 0 };
  let cursor = await tx.objectStore('events').index('bySession').openCursor(sessionId);
  while (cursor) {
    totals.count++;
    totals.bytes += eventBytes(cursor.value);
    totals.maxSeq = cursor.value.seq;
    cursor = await cursor.continue();
  }
  return totals;
}

type FeedWrite = IDBPTransaction<WebdccSchema, ['sessions', 'meta'], 'readwrite'>;
interface FeedMarker { formatVersion: 3; feedSeq: number; epoch?: string }

async function committedFeed(tx: FeedWrite): Promise<FeedMarker | undefined> {
  const meta = tx.objectStore('meta');
  const [value, seq] = await Promise.all([meta.get('feedCheckpoint'), meta.get('feedSeq')]);
  const marker = value as FeedMarker | undefined;
  // Use the same trust boundary as startup. A partial/legacy checkpoint must
  // not prevent the replay from zero which repairs it.
  if (marker?.formatVersion !== 3 || marker.feedSeq !== seq || !Number.isSafeInteger(seq) || seq < 0) return;
  if (seq > 0 && await tx.objectStore('sessions').getKey(IDBKeyRange.lowerBound('')) === undefined) return;
  return marker;
}

function mergeSession(current: CachedSession | undefined, incoming: CachedSession, feedRevision: number, fromFeed: boolean): CachedSession {
  if (!current) return { ...incoming, feedRevision };
  // The REST updatedAt clock and lastSeq (event stream) cannot supersede a
  // feed revision. Hydration can fill fields missing from a sparse feed row.
  const keepCurrent = !fromFeed && (feedRevision > 0 || current.updatedAt > incoming.updatedAt
    || (current.lastSeq ?? 0) > (incoming.lastSeq ?? 0));
  const next = keepCurrent ? { ...incoming, ...current, feedRevision } : { ...current, ...incoming, feedRevision };

  // These domains advance independently of the global feed cursor.
  const reset = (incoming.conversation?.resetSeq ?? 0) - (current.conversation?.resetSeq ?? 0);
  if (reset !== 0) {
    const newer = reset > 0 ? incoming : current;
    next.conversation = newer.conversation;
    next.title = newer.title;
  }
  const permission = (incoming.permissions?.revision ?? -1) - (current.permissions?.revision ?? -1);
  if (permission !== 0) {
    const newer = permission > 0 ? incoming : current;
    next.permissions = newer.permissions;
    if (newer.accessMode !== undefined) next.accessMode = newer.accessMode;
  }
  const history = (incoming.historyProjection?.revision ?? -1) - (current.historyProjection?.revision ?? -1);
  if (history !== 0) next.historyProjection = history > 0 ? incoming.historyProjection : current.historyProjection;
  if (incoming.lastSeq !== undefined && current.lastSeq !== undefined) next.lastSeq = Math.max(current.lastSeq, incoming.lastSeq);
  if (incoming.lastUsedAt && current.lastUsedAt) next.lastUsedAt = incoming.lastUsedAt > current.lastUsedAt ? incoming.lastUsedAt : current.lastUsedAt;
  return next;
}

export const cache = {
  async putEvents(events: StoredEvent[], coverage?: { sessionId: string; from: number; to: number }): Promise<void> {
    if (events.length === 0) return;
    const batches = new Map<string, Map<number, StoredEvent>>();
    for (const event of events) {
      let batch = batches.get(event.sessionId);
      if (!batch) batches.set(event.sessionId, batch = new Map());
      batch.set(event.seq, event);
    }
    const database = await db();
    const tx = database.transaction(['events', 'meta'], 'readwrite');
    await commit(tx, async () => {
      const store = tx.objectStore('events');
      const meta = tx.objectStore('meta');
      for (const [sessionId, batch] of batches) {
        const totals = await eventAccounting(tx, sessionId);
        const previousMax = totals.maxSeq;
        await Promise.all([...batch.values()].map(async event => {
          const previous = event.seq <= previousMax ? await store.get([sessionId, event.seq]) : undefined;
          if (!previous) totals.count++;
          totals.bytes += eventBytes(event) - (previous ? eventBytes(previous) : 0);
          totals.maxSeq = Math.max(totals.maxSeq, event.seq);
          await store.put(event);
        }));
        await meta.put(totals, `eventAccounting:${sessionId}`);
      }
      if (coverage !== undefined) await meta.put(coverage, `coveredWindow:${coverage.sessionId}`);
    });
  },

  async getEvents(sessionId: string, limit = 500): Promise<StoredEvent[]> {
    const database = await db();
    const events: StoredEvent[] = [];
    let cursor = await database.transaction('events').store.index('bySession').openCursor(sessionId, 'prev');
    while (cursor !== null && events.length < limit) { events.push(cursor.value); cursor = await cursor.continue(); }
    return events.sort((a, b) => a.seq - b.seq);
  },

  async resetSessionEvents(sessionId: string): Promise<void> {
    const database = await db(); const tx = database.transaction(['events', 'meta'], 'readwrite');
    await Promise.all([tx.objectStore('events').delete(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])),
      tx.objectStore('meta').delete(`coveredWindow:${sessionId}`),
      tx.objectStore('meta').delete(`eventAccounting:${sessionId}`), tx.done]);
  },

  async getEventsAfter(sessionId: string, afterSeq: number): Promise<StoredEvent[]> {
    const database = await db();
    const range = IDBKeyRange.bound([sessionId, afterSeq + 1], [sessionId, Number.MAX_SAFE_INTEGER]);
    return database.getAll('events', range);
  },

  async getEventsBefore(sessionId: string, beforeSeq: number, limit = 200): Promise<StoredEvent[]> {
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 1 || !Number.isSafeInteger(limit) || limit < 1) return [];
    const database = await db();
    const events: StoredEvent[] = [];
    const range = IDBKeyRange.bound([sessionId, 1], [sessionId, beforeSeq - 1]);
    const tx = database.transaction('events');
    // Cursor requests and tx.done both reject on an abort. Observe the
    // transaction immediately, even while awaiting the first cursor.
    const completed = tx.done.catch(() => undefined);
    try {
      let cursor = await tx.store.openCursor(range, 'prev');
      while (cursor !== null && events.length < limit) {
        events.push(cursor.value);
        cursor = await cursor.continue();
      }
      await tx.done;
      return events.reverse();
    } finally { await completed; }
  },

  async countEvents(sessionId: string): Promise<number> {
    const database = await db();
    return database.count('events', IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]));
  },

  async maxSeq(sessionId: string): Promise<number> {
    const database = await db();
    const cursor = await database.transaction('events').store.index('bySession').openCursor(sessionId, 'prev');
    return cursor?.value.seq ?? 0;
  },

  async resetFeed(epoch: string): Promise<void> {
    const database = await db(); const tx = database.transaction(['sessions', 'meta'], 'readwrite');
    await commit(tx, async () => {
      // Another tab may have already reset and replayed this epoch.
      if ((await committedFeed(tx))?.epoch === epoch) return;
      await tx.objectStore('sessions').clear();
      await tx.objectStore('meta').put(0, 'feedSeq');
      await tx.objectStore('meta').put({ formatVersion: 3, feedSeq: 0, epoch }, 'feedCheckpoint');
    });
  },

  async putFeedCheckpoint(sessions: CachedSession[], feedSeq: number, epoch?: string): Promise<void> {
    if (sessions.length === 0 || !Number.isSafeInteger(feedSeq) || feedSeq < 1) throw new Error('Invalid feed checkpoint');
    const database = await db(); const tx = database.transaction(['sessions', 'meta'], 'readwrite');
    await commit(tx, async () => {
      const committed = await committedFeed(tx);
      if (committed && committed.epoch !== epoch) throw new Error('Feed epoch changed before checkpoint commit');
      if (committed && feedSeq <= committed.feedSeq) return;
      const store = tx.objectStore('sessions');
      for (const session of sessions) {
        const current = await store.get(session.id);
        await store.put(mergeSession(current, session, feedSeq, true));
      }
      await tx.objectStore('meta').put(feedSeq, 'feedSeq');
      await tx.objectStore('meta').put({ formatVersion: 3, feedSeq, ...(epoch === undefined ? {} : { epoch }) }, 'feedCheckpoint');
    });
  },

  async putSession(session: CachedSession): Promise<void> {
    const database = await db();
    const tx = database.transaction(['sessions', 'meta'], 'readwrite');
    await commit(tx, async () => {
      const store = tx.objectStore('sessions');
      const current = await store.get(session.id);
      // Existing v3 rows predate the per-row feed revision.
      const revision = current ? current.feedRevision ?? (await committedFeed(tx))?.feedSeq ?? 0 : 0;
      await store.put(mergeSession(current, session, revision, false));
    });
  },

  async getSessions(): Promise<CachedSession[]> {
    const database = await db();
    return database.getAll('sessions');
  },

  async getFeedCheckpoint(): Promise<{ sessions: CachedSession[]; feedSeq: unknown; checkpoint: unknown }> {
    const database = await db();
    const tx = database.transaction(['sessions', 'meta'], 'readonly');
    const sessions = tx.objectStore('sessions').getAll();
    const sequence = tx.objectStore('meta').get('feedSeq');
    const checkpoint = tx.objectStore('meta').get('feedCheckpoint');
    const [values, feedSeq, marker] = await Promise.all([sessions, sequence, checkpoint, tx.done]);
    return { sessions: values, feedSeq, checkpoint: marker };
  },

  async setMeta(key: string, value: unknown): Promise<void> {
    const database = await db();
    await database.put('meta', value, key);
  },

  async getMeta<T>(key: string): Promise<T | undefined> {
    const database = await db();
    return (await database.get('meta', key)) as T | undefined;
  },

  async putDraft(draft: CachedDraft): Promise<void> {
    const database = await db();
    await database.put('drafts', draft);
  },

  async getDraft(sessionId: string): Promise<CachedDraft | undefined> {
    const database = await db();
    return database.get('drafts', sessionId);
  },

  async putOutbox(entry: CachedCommand): Promise<void> {
    const database = await db();
    const tx = database.transaction(['outbox', 'meta'], 'readwrite');
    await commit(tx, async () => {
      const store = tx.objectStore('outbox');
      const existing = await store.get(entry.clientCommandId);
      if (existing) {
        // Status changes, including updates of legacy rows, never re-enqueue.
        await store.put({ ...entry, createdAt: existing.createdAt, enqueueOrdinal: existing.enqueueOrdinal });
        return;
      }
      const meta = tx.objectStore('meta');
      const last = await meta.get('outboxEnqueueOrdinal');
      if (last !== undefined && (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0 || last >= Number.MAX_SAFE_INTEGER)) {
        throw new Error('本地待发送队列序号无效');
      }
      const enqueueOrdinal = (last ?? 0) + 1;
      await meta.put(enqueueOrdinal, 'outboxEnqueueOrdinal');
      await store.add({ ...entry, enqueueOrdinal });
    });
  },

  async deleteOutbox(clientCommandId: string): Promise<void> {
    const database = await db();
    await database.delete('outbox', clientCommandId);
  },

  async getOutbox(): Promise<CachedCommand[]> {
    try {
      const tx = (await db()).transaction('outbox');
      const [entries] = await Promise.all([tx.store.getAll(), tx.done]);
      // getAll returns primary-key order, retained for tied legacy entries.
      return entries.sort((a, b) => a.createdAt - b.createdAt || (a.enqueueOrdinal ?? 0) - (b.enqueueOrdinal ?? 0));
    } catch (cause) {
      throw new Error('本地待发送队列恢复失败，请重试', { cause });
    }
  },
};
