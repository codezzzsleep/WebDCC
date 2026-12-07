/** IndexedDB 缓存（SPEC 7.5） */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { PermissionState, SessionDto, StoredEvent } from '@webdcc/protocol';

export interface CachedSession {
  id: string;
  workspaceId: string;
  agent: string;
  title?: string;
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

let dbPromise: Promise<IDBPDatabase<WebdccSchema>> | null = null;

function db(): Promise<IDBPDatabase<WebdccSchema>> {
  dbPromise ??= openDB<WebdccSchema>('webdcc', 1, {
    upgrade(database) {
      const events = database.createObjectStore('events', { keyPath: ['sessionId', 'seq'] });
      events.createIndex('bySession', 'sessionId');
      database.createObjectStore('sessions', { keyPath: 'id' });
      database.createObjectStore('meta');
      database.createObjectStore('drafts', { keyPath: 'sessionId' });
      database.createObjectStore('outbox', { keyPath: 'clientCommandId' });
    },
  });
  return dbPromise;
}

export const cache = {
  async putEvents(events: StoredEvent[], coverage?: { sessionId: string; from: number; to: number }): Promise<void> {
    if (events.length === 0) return;
    const database = await db();
    const tx = database.transaction(['events', 'meta'], 'readwrite');
    const writes: Promise<unknown>[] = [tx.done];
    try {
      for (const event of events) writes.push(tx.objectStore('events').put(event));
      if (coverage !== undefined) writes.push(tx.objectStore('meta').put(coverage, `coveredWindow:${coverage.sessionId}`));
      await Promise.all(writes);
    } catch (error) {
      try { tx.abort(); } catch { /* An aborted or completed transaction is already settled. */ }
      await Promise.allSettled(writes);
      throw error;
    }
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
      tx.objectStore('meta').delete(`coveredWindow:${sessionId}`), tx.done]);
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
    await Promise.all([tx.objectStore('sessions').clear(), tx.objectStore('meta').put(0, 'feedSeq'),
      tx.objectStore('meta').put({ formatVersion: 2, feedSeq: 0, epoch }, 'feedCheckpoint'), tx.done]);
  },

  async putFeedCheckpoint(sessions: CachedSession[], feedSeq: number, epoch?: string): Promise<void> {
    if (sessions.length === 0 || !Number.isSafeInteger(feedSeq) || feedSeq < 1) throw new Error('Invalid feed checkpoint');
    const database = await db(); const tx = database.transaction(['sessions', 'meta'], 'readwrite');
    const writes: Promise<unknown>[] = [tx.done];
    try {
      for (const session of sessions) writes.push(tx.objectStore('sessions').put(session));
      writes.push(tx.objectStore('meta').put(feedSeq, 'feedSeq'));
      writes.push(tx.objectStore('meta').put(epoch === undefined ? { formatVersion: 1, feedSeq } : { formatVersion: 2, feedSeq, epoch }, 'feedCheckpoint'));
      await Promise.all(writes);
    } catch (error) {
      try { tx.abort(); } catch { /* The failed transaction is already settled. */ }
      await Promise.allSettled(writes); throw error;
    }
  },

  async putSession(session: CachedSession): Promise<void> {
    const database = await db();
    await database.put('sessions', session);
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
    await database.put('outbox', entry);
  },

  async deleteOutbox(clientCommandId: string): Promise<void> {
    const database = await db();
    await database.delete('outbox', clientCommandId);
  },

  async getOutbox(): Promise<CachedCommand[]> {
    const database = await db();
    const entries = await database.getAll('outbox');
    return entries.sort((a, b) => a.createdAt - b.createdAt);
  },
};
