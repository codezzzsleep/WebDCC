import { basename, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { parseArtifactForm, type SessionArtifact, type SessionDto, type StoredEvent } from '@webdcc/protocol';
import type { Db } from './db.js';
import { deliveredFileReferences } from './delivered-files.js';

const VERSION = 2;
const BATCH_SIZE = 100;
const changed = () => Object.assign(new Error('成果索引已变化，请刷新目录'), { statusCode: 409 });
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
type IndexEvent = Pick<StoredEvent, 'sessionId' | 'seq' | 'turnId' | 'itemKey' | 'kind' | 'data' | 'native'>;
type Projection = { seq: number; turnId: string } & (
  { keys: string[] } | { itemKey: string; final: boolean; entries: SessionArtifact[] }
);
type EntryRow = { id: string; kind: SessionArtifact['kind']; name: string; path: string | null; seq: number; offset: number | null };
const entry = (row: EntryRow): SessionArtifact => ({ id: row.id, kind: row.kind, name: row.name, seq: row.seq,
  ...(row.path === null ? {} : { path: row.path }), ...(row.offset === null ? {} : { offset: row.offset }) });

/** Only derived, redacted metadata is cached. Keep every observation so an
 * already-open cursor still sees the exact source at its saved throughSeq. */
export class ArtifactIndex {
  constructor(private readonly db: Db) {}

  observe(event: IndexEvent): void {
    this.db.transaction(() => {
      let state = this.state(event.sessionId);
      if (!state && event.seq === 1) {
        const workspace = this.db.prepare('SELECT w.path FROM workspaces w JOIN sessions s ON s.workspace_id=w.id WHERE s.id=?').get(event.sessionId) as { path: string };
        this.db.prepare('INSERT INTO artifact_index_state VALUES (?,?,?,?)').run(event.sessionId, VERSION, 0, workspace.path);
        state = this.state(event.sessionId);
      }
      // An older writer or a failed cache update can leave a gap. Repair from
      // the durable events on demand; never advance past an unindexed event.
      if (!state || state.version !== VERSION || state.through_seq !== event.seq - 1) return;
      this.publish(event.sessionId, this.project(event, state.workspace_path));
      this.db.prepare('UPDATE artifact_index_state SET through_seq=? WHERE session_id=?').run(event.seq, event.sessionId);
    })();
  }

  private state(sessionId: string) {
    return this.db.prepare('SELECT version, through_seq, workspace_path FROM artifact_index_state WHERE session_id=?').get(sessionId) as
      { version: number; through_seq: number; workspace_path: string } | undefined;
  }

  private progress(session: SessionDto, workspacePath?: string) {
    const row = this.db.prepare(`SELECT s.last_seq, w.path, i.version, i.through_seq, i.workspace_path
      FROM sessions s JOIN workspaces w ON w.id=s.workspace_id LEFT JOIN artifact_index_state i ON i.session_id=s.id
      WHERE s.id=? AND w.id=?`).get(session.id, session.workspaceId) as
      { last_seq: number; path: string; version: number | null; through_seq: number | null; workspace_path: string | null } | undefined;
    if (!row || row.last_seq < session.lastSeq || (workspacePath !== undefined && row.path !== workspacePath)) throw changed();
    // -1 means the cache must be rebuilt. A concurrent appender can legitimately
    // be ahead of the reader's snapshot, up to the actual durable last_seq.
    const through = row.version === VERSION && row.workspace_path === row.path && row.through_seq !== null
      && Number.isSafeInteger(row.through_seq) && row.through_seq >= 0 && row.through_seq <= row.last_seq ? row.through_seq : -1;
    return { through, path: row.path };
  }

  // Store pins a read transaction around sync and lookup. Nested transactions
  // would be savepoints, retaining the writer lock for the entire backfill.
  // A separate WAL connection can commit each batch without ending that read.
  private separate<T>(readonly: boolean, run: (index: ArtifactIndex) => T): T {
    const db = new Database(this.db.name, { fileMustExist: true, readonly: readonly || this.db.readonly });
    try {
      if (!readonly) {
        db.pragma('foreign_keys = ON');
        db.pragma('synchronous = FULL');
      }
      return run(new ArtifactIndex(db));
    } finally { db.close(); }
  }

  sync(session: SessionDto, workspacePath: string): void {
    const { through } = this.progress(session, workspacePath);
    if (through >= session.lastSeq) return;
    if (this.db.inTransaction && !this.db.memory) {
      return this.separate(false, index => index.sync(session, workspacePath));
    }

    const read = this.db.prepare(`SELECT seq, turn_id, item_key, kind, data, native FROM events
      WHERE session_id=? AND seq>? AND seq<=? AND kind IN ('assistant.message','turn.completed') ORDER BY seq LIMIT ?`);
    const commit = this.db.transaction((previous: number, next: number, batch: (Projection | undefined)[]) => {
      const current = this.progress(session, workspacePath).through;
      if (current !== previous) return current; // Discard stale work and resume at the committed prefix.
      if (current < 0) {
        this.db.prepare('DELETE FROM artifact_observations WHERE session_id=?').run(session.id);
        this.db.prepare('DELETE FROM artifact_final_keys WHERE session_id=?').run(session.id);
        this.db.prepare('INSERT OR REPLACE INTO artifact_index_state VALUES (?,?,?,?)').run(session.id, VERSION, 0, workspacePath);
      }
      for (const projection of batch) this.publish(session.id, projection);
      const result = this.db.prepare(`UPDATE artifact_index_state SET through_seq=?
        WHERE session_id=? AND version=? AND workspace_path=? AND through_seq=?`)
        .run(next, session.id, VERSION, workspacePath, Math.max(0, previous));
      if (result.changes !== 1) throw changed();
      return next;
    });

    let after = through;
    while (after < session.lastSeq) {
      const rows = read.all(session.id, Math.max(0, after), session.lastSeq, BATCH_SIZE) as
        { seq: number; turn_id: string; item_key: string; kind: IndexEvent['kind']; data: string; native: string | null }[];
      const batch = rows.map(row => this.project({ sessionId: session.id, seq: row.seq, turnId: row.turn_id, itemKey: row.item_key, kind: row.kind,
        data: JSON.parse(row.data) as IndexEvent['data'], ...(row.native === null ? {} : { native: JSON.parse(row.native) as unknown }) }, workspacePath));
      // Only an exhausted range proves the remaining events need no projection.
      const next = rows.length === BATCH_SIZE ? rows.at(-1)!.seq : session.lastSeq;
      after = commit.immediate(after, next, batch);
    }
  }

  private read<T>(session: SessionDto, query: (db: Db) => T): T {
    if (!this.db.inTransaction) return this.db.transaction(() => this.read(session, query))();
    const { through, path } = this.progress(session);
    if (through >= session.lastSeq) return query(this.db);
    if (this.db.memory) throw changed();
    // The pinned reader cannot see the independent commits. Keep the original
    // sequence bounds and validate the watermark in the fresh read snapshot.
    return this.separate(true, index => index.db.transaction(() => {
      if (index.progress(session, path).through < session.lastSeq) throw changed();
      return query(index.db);
    })());
  }

  private publish(sessionId: string, projection: Projection | undefined): void {
    if (!projection) return;
    const { seq, turnId } = projection;
    if ('keys' in projection) {
      for (const key of projection.keys) {
        this.db.prepare('INSERT OR IGNORE INTO artifact_final_keys VALUES (?,?,?,?)').run(sessionId, seq, turnId, key);
      }
      return;
    }
    this.db.prepare('INSERT OR REPLACE INTO artifact_observations VALUES (?,?,?,?,?)')
      .run(sessionId, seq, turnId, projection.itemKey, projection.final ? 1 : 0);
    for (const value of projection.entries) {
      this.db.prepare('INSERT OR REPLACE INTO artifact_entries VALUES (?,?,?,?,?,?,?,?)')
        .run(sessionId, seq, value.id, value.kind, value.name, value.path ?? null, value.offset ?? null,
          `${value.name}\n${value.path ?? ''}`.toLocaleLowerCase());
    }
  }

  private project(event: IndexEvent, workspacePath: string): Projection | undefined {
    const data = object(event.data);
    if (event.kind === 'turn.completed') {
      const keys = data['answerItemKeys'];
      return { seq: event.seq, turnId: event.turnId ?? '', keys: Array.isArray(keys) ? keys.filter(key => typeof key === 'string') : [] };
    }
    if (event.kind !== 'assistant.message') return;
    const phase = data['phase'] ?? object(event.native)['phase'];
    const projection: Projection = { seq: event.seq, turnId: event.turnId ?? '', itemKey: event.itemKey,
      final: phase === 'final' || phase === 'final_answer', entries: [] };
    const text = typeof data['text'] === 'string' ? data['text'] : '';
    for (const { path, offset } of deliveredFileReferences(text, workspacePath)) {
      if (path.length > 8192 || [...path].some(char => char.charCodeAt(0) < 32)) continue;
      const absolute = resolve(typeof data['cwd'] === 'string' ? data['cwd'] : workspacePath, path);
      const local = relative(workspacePath, absolute);
      projection.entries.push({ id: `file:${absolute}`, kind: 'file', name: basename(absolute), seq: event.seq, offset,
        path: local !== '' && local !== '..' && !local.startsWith('../') ? local : absolute });
    }
    if (!text.includes('artifact')) return projection;
    const nodes = [...fromMarkdown(text).children];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if ('children' in node) nodes.push(...node.children as typeof nodes);
      if (node.type !== 'code' || node.lang !== 'artifact' || node.position?.start.offset === undefined) continue;
      const form = parseArtifactForm(node.value);
      if (form) projection.entries.push({ id: `form:${event.seq}:${node.position.start.offset}`, kind: 'form', name: form.title, seq: event.seq, offset: node.position.start.offset });
    }
    return projection;
  }

  page(session: SessionDto, throughSeq: number, q: string, after: number, limit: number): { total: number; entries: SessionArtifact[] } {
    const rows = this.read(session, db => db.prepare(`WITH latest AS (
      SELECT o.* FROM artifact_observations o WHERE o.session_id=? AND o.seq>? AND o.seq<=?
        AND NOT EXISTS (SELECT 1 FROM artifact_observations n WHERE n.session_id=o.session_id
          AND n.turn_id=o.turn_id AND n.item_key=o.item_key AND n.seq>o.seq AND n.seq<=?)
    ), candidates AS (
      SELECT e.id, e.seq, e.source_offset, e.search_text,
        ROW_NUMBER() OVER (PARTITION BY e.id ORDER BY e.seq DESC) AS rank
      FROM artifact_entries e JOIN latest o ON o.session_id=e.session_id AND o.seq=e.seq
      WHERE e.kind='form' OR o.is_final=1 OR EXISTS (SELECT 1 FROM artifact_final_keys f
        WHERE f.session_id=o.session_id AND f.turn_id=o.turn_id AND f.item_key=o.item_key AND f.seq<=?)
    ), matches AS MATERIALIZED (
      SELECT id,seq,source_offset FROM candidates WHERE rank=1 AND instr(search_text,?)>0
    ), page AS (SELECT * FROM matches ORDER BY seq DESC,source_offset DESC,id LIMIT ? OFFSET ?)
    SELECT total, p.id,e.kind,e.name,e.path,p.seq,p.source_offset AS offset
    FROM (SELECT COUNT(*) AS total FROM matches) LEFT JOIN page p ON 1
    LEFT JOIN artifact_entries e ON e.session_id=? AND e.seq=p.seq AND e.id=p.id
    ORDER BY p.seq DESC,p.source_offset DESC,p.id`)
      .all(session.id, session.conversation?.resetSeq ?? 0, throughSeq, throughSeq, throughSeq, q.toLocaleLowerCase(), limit, after, session.id)) as
        ({ total: number } & (EntryRow | { seq: null }))[];
    return { total: rows[0]!.total, entries: rows.flatMap(row => row.seq === null ? [] : [entry(row)]) };
  }

  fileSource(session: SessionDto, seq: number, absolutePath: string): SessionArtifact | undefined {
    const row = this.read(session, db => db.prepare(`SELECT e.id,e.kind,e.name,e.path,e.seq,e.source_offset AS offset
      FROM artifact_entries e JOIN artifact_observations o ON o.session_id=e.session_id AND o.seq=e.seq
      WHERE e.session_id=? AND e.seq=? AND e.seq<=? AND e.id=? AND e.kind='file'
        AND (o.is_final=1 OR EXISTS (SELECT 1 FROM artifact_final_keys f WHERE f.session_id=o.session_id
          AND f.turn_id=o.turn_id AND f.item_key=o.item_key AND f.seq<=?))`)
      .get(session.id, seq, session.lastSeq, `file:${absolutePath}`, session.lastSeq)) as EntryRow | undefined;
    return row === undefined ? undefined : entry(row);
  }
}
