import { basename, relative, resolve } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { parseArtifactForm, type SessionArtifact, type SessionDto, type StoredEvent } from '@webdcc/protocol';
import type { Db } from './db.js';
import { deliveredFileReferences } from './delivered-files.js';

const VERSION = 2;
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
type IndexEvent = Pick<StoredEvent, 'sessionId' | 'seq' | 'turnId' | 'itemKey' | 'kind' | 'data' | 'native'>;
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
      this.project(event, state.workspace_path);
      this.db.prepare('UPDATE artifact_index_state SET through_seq=? WHERE session_id=?').run(event.seq, event.sessionId);
    })();
  }

  private state(sessionId: string) {
    return this.db.prepare('SELECT version, through_seq, workspace_path FROM artifact_index_state WHERE session_id=?').get(sessionId) as
      { version: number; through_seq: number; workspace_path: string } | undefined;
  }

  sync(session: SessionDto, workspacePath: string): void {
    this.db.transaction(() => {
      let state = this.state(session.id);
      if (state && (state.version !== VERSION || state.workspace_path !== workspacePath || state.through_seq > session.lastSeq)) {
        this.db.prepare('DELETE FROM artifact_observations WHERE session_id=?').run(session.id);
        this.db.prepare('DELETE FROM artifact_final_keys WHERE session_id=?').run(session.id);
        this.db.prepare('DELETE FROM artifact_index_state WHERE session_id=?').run(session.id);
        state = undefined;
      }
      if (!state) {
        // State can be deliberately discarded to rebuild a damaged cache.
        this.db.prepare('DELETE FROM artifact_observations WHERE session_id=?').run(session.id);
        this.db.prepare('DELETE FROM artifact_final_keys WHERE session_id=?').run(session.id);
        this.db.prepare('INSERT INTO artifact_index_state VALUES (?,?,?,?)').run(session.id, VERSION, 0, workspacePath);
      }
      const through = state?.through_seq ?? 0;
      if (through === session.lastSeq) return;
      const read = this.db.prepare(`SELECT seq, turn_id, item_key, kind, data, native FROM events
        WHERE session_id=? AND seq>? AND seq<=? AND kind IN ('assistant.message','turn.completed') ORDER BY seq LIMIT 100`);
      let after = through;
      while (after < session.lastSeq) {
        // Close each read statement before writing derived rows on this same
        // connection; bound the text retained during a legacy backfill.
        const rows = read.all(session.id, after, session.lastSeq) as { seq: number; turn_id: string; item_key: string; kind: IndexEvent['kind']; data: string; native: string | null }[];
        for (const row of rows) this.project({ sessionId: session.id, seq: row.seq, turnId: row.turn_id, itemKey: row.item_key, kind: row.kind,
          data: JSON.parse(row.data) as IndexEvent['data'], ...(row.native === null ? {} : { native: JSON.parse(row.native) as unknown }) }, workspacePath);
        if (rows.length < 100) break;
        after = rows.at(-1)!.seq;
      }
      this.db.prepare('UPDATE artifact_index_state SET through_seq=? WHERE session_id=?').run(session.lastSeq, session.id);
    })();
  }

  private project(event: IndexEvent, workspacePath: string): void {
    const data = object(event.data);
    if (event.kind === 'turn.completed') {
      const keys = data['answerItemKeys'];
      if (Array.isArray(keys)) for (const key of keys) if (typeof key === 'string') {
        this.db.prepare('INSERT OR IGNORE INTO artifact_final_keys VALUES (?,?,?,?)').run(event.sessionId, event.seq, event.turnId ?? '', key);
      }
      return;
    }
    if (event.kind !== 'assistant.message') return;
    const phase = data['phase'] ?? object(event.native)['phase'];
    this.db.prepare('INSERT OR REPLACE INTO artifact_observations VALUES (?,?,?,?,?)')
      .run(event.sessionId, event.seq, event.turnId ?? '', event.itemKey, phase === 'final' || phase === 'final_answer' ? 1 : 0);
    const text = typeof data['text'] === 'string' ? data['text'] : '';
    const add = (value: SessionArtifact): void => {
      this.db.prepare('INSERT OR REPLACE INTO artifact_entries VALUES (?,?,?,?,?,?,?,?)')
        .run(event.sessionId, event.seq, value.id, value.kind, value.name, value.path ?? null, value.offset ?? null,
          `${value.name}\n${value.path ?? ''}`.toLocaleLowerCase());
    };
    for (const { path, offset } of deliveredFileReferences(text, workspacePath)) {
      if (path.length > 8192 || [...path].some(char => char.charCodeAt(0) < 32)) continue;
      const absolute = resolve(typeof data['cwd'] === 'string' ? data['cwd'] : workspacePath, path);
      const local = relative(workspacePath, absolute);
      add({ id: `file:${absolute}`, kind: 'file', name: basename(absolute), seq: event.seq, offset,
        path: local !== '' && local !== '..' && !local.startsWith('../') ? local : absolute });
    }
    if (!text.includes('artifact')) return;
    const nodes = [...fromMarkdown(text).children];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if ('children' in node) nodes.push(...node.children as typeof nodes);
      if (node.type !== 'code' || node.lang !== 'artifact' || node.position?.start.offset === undefined) continue;
      const form = parseArtifactForm(node.value);
      if (form) add({ id: `form:${event.seq}:${node.position.start.offset}`, kind: 'form', name: form.title, seq: event.seq, offset: node.position.start.offset });
    }
  }

  page(session: SessionDto, throughSeq: number, q: string, after: number, limit: number): { total: number; entries: SessionArtifact[] } {
    const cte = `WITH latest AS (
      SELECT o.* FROM artifact_observations o WHERE o.session_id=? AND o.seq>? AND o.seq<=?
        AND NOT EXISTS (SELECT 1 FROM artifact_observations n WHERE n.session_id=o.session_id
          AND n.turn_id=o.turn_id AND n.item_key=o.item_key AND n.seq>o.seq AND n.seq<=?)
    ), candidates AS (
      SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.id ORDER BY e.seq DESC) AS rank
      FROM artifact_entries e JOIN latest o ON o.session_id=e.session_id AND o.seq=e.seq
      WHERE e.kind='form' OR o.is_final=1 OR EXISTS (SELECT 1 FROM artifact_final_keys f
        WHERE f.session_id=o.session_id AND f.turn_id=o.turn_id AND f.item_key=o.item_key AND f.seq<=?)
    ), matches AS (SELECT * FROM candidates WHERE rank=1 AND instr(search_text,?)>0)`;
    const args = [session.id, session.conversation?.resetSeq ?? 0, throughSeq, throughSeq, throughSeq, q.toLocaleLowerCase()];
    const total = (this.db.prepare(`${cte} SELECT COUNT(*) AS total FROM matches`).get(...args) as { total: number }).total;
    const rows = this.db.prepare(`${cte} SELECT id,kind,name,path,seq,source_offset AS offset FROM matches ORDER BY seq DESC,source_offset DESC,id LIMIT ? OFFSET ?`)
      .all(...args, limit, after) as EntryRow[];
    return { total, entries: rows.map(entry) };
  }

  fileSource(session: SessionDto, seq: number, absolutePath: string): SessionArtifact | undefined {
    const row = this.db.prepare(`SELECT e.id,e.kind,e.name,e.path,e.seq,e.source_offset AS offset
      FROM artifact_entries e JOIN artifact_observations o ON o.session_id=e.session_id AND o.seq=e.seq
      WHERE e.session_id=? AND e.seq=? AND e.seq<=? AND e.id=? AND e.kind='file'
        AND (o.is_final=1 OR EXISTS (SELECT 1 FROM artifact_final_keys f WHERE f.session_id=o.session_id
          AND f.turn_id=o.turn_id AND f.item_key=o.item_key AND f.seq<=?))`)
      .get(session.id, seq, session.lastSeq, `file:${absolutePath}`, session.lastSeq) as EntryRow | undefined;
    return row === undefined ? undefined : entry(row);
  }
}
