import { fromMarkdown } from 'mdast-util-from-markdown';
import { parseArtifactForm, type ConversationInput, type SessionArtifact, type SessionBrowserPage, type SessionDto } from '@webdcc/protocol';
import type { Db } from './db.js';
import { readSessionResources } from './session-resources.js';

export interface BrowserQuery { q?: string; cursor?: string; limit?: string }
type Cursor = { sessionId: string; resetSeq: number; throughSeq: number; q: string; after: number; kind: string };
const fail = (message: string, statusCode = 400): never => { throw Object.assign(new Error(message), { statusCode }); };

function position(session: SessionDto, kind: string, query: BrowserQuery): { cursor: Cursor; limit: number } {
  const q = query.q ?? '';
  if (typeof q !== 'string' || q.length > 200) return fail('搜索文字最多200字符');
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return fail('分页大小无效');
  const resetSeq = session.conversation?.resetSeq ?? 0;
  let cursor: Cursor = { sessionId: session.id, resetSeq, throughSeq: session.lastSeq, q, after: 0, kind };
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || query.cursor.length > 2048) return fail('目录游标无效');
    try { cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()) as Cursor; } catch { return fail('目录游标无效'); }
    if (!cursor || cursor.sessionId !== session.id || cursor.q !== q || cursor.kind !== kind
      || !Number.isSafeInteger(cursor.after) || cursor.after < 0 || !Number.isSafeInteger(cursor.throughSeq) || cursor.throughSeq < 0) return fail('目录游标不属于本次搜索');
    if (cursor.resetSeq !== resetSeq || cursor.throughSeq > session.lastSeq) return fail('对话已变化，请刷新目录', 409);
  }
  return { cursor, limit };
}

export function conversationInputs(db: Db, session: SessionDto, query: BrowserQuery): SessionBrowserPage<ConversationInput> {
  const { cursor, limit } = position(session, 'inputs', query);
  // Rank every saved input before filtering. No tool output or native transcript
  // is read, and streaming does not move an already-open page boundary.
  const cte = `WITH observations AS (SELECT seq, at, data,
      ROW_NUMBER() OVER (PARTITION BY turn_id, item_key ORDER BY seq DESC) AS latest FROM events
      WHERE session_id = ? AND kind = 'user.message' AND seq > ? AND seq <= ?),
    inputs AS (SELECT seq, at, data, ROW_NUMBER() OVER (ORDER BY seq) AS ordinal FROM observations WHERE latest = 1),
    matches AS (SELECT * FROM inputs WHERE instr(lower(COALESCE(json_extract(data, '$.text'), '')), lower(?)) > 0)`;
  const args = [session.id, cursor.resetSeq, cursor.throughSeq, cursor.q] as const;
  const total = (db.prepare(`${cte} SELECT COUNT(*) AS total FROM matches`).get(...args) as { total: number }).total;
  const rows = db.prepare(`${cte} SELECT seq, ordinal, at, substr(COALESCE(json_extract(data, '$.text'), ''), 1, 2000) AS text,
    length(COALESCE(json_extract(data, '$.text'), '')) > 2000 AS truncated,
    json_extract(data, '$.intent') AS intent,
    MAX(COALESCE(json_array_length(data, '$.images'), 0),
      (SELECT COUNT(*) FROM json_each(data, '$.contentParts.parts') WHERE json_extract(value, '$.type') IN ('file','image','audio'))) AS attachments
    FROM matches WHERE ordinal > ? ORDER BY ordinal LIMIT ?`).all(...args, cursor.after, limit + 1) as (ConversationInput & { intent: string | null })[];
  const entries = rows.slice(0, limit).map(({ intent, ...row }) => ({ ...row, truncated: !!row.truncated, ...(intent === null ? {} : { intent }) }));
  return { sessionId: session.id, resetSeq: cursor.resetSeq, throughSeq: cursor.throughSeq, total, entries,
    ...(rows.length <= limit ? {} : { next: Buffer.from(JSON.stringify({ ...cursor, after: entries.at(-1)!.ordinal })).toString('base64url') }) };
}

export function sessionArtifacts(db: Db, session: SessionDto, workspacePath: string, query: BrowserQuery): SessionBrowserPage<SessionArtifact> {
  const { cursor, limit } = position(session, 'artifacts', query);
  const snapshot = { ...session, lastSeq: cursor.throughSeq };
  const files = readSessionResources(db, snapshot, workspacePath, Infinity).outputs;
  const entries: SessionArtifact[] = files.map(file => ({ id: `file:${file.id}`, kind: 'file', name: file.name, path: file.path, seq: file.seq }));
  const rows = db.prepare(`WITH observations AS (SELECT seq, data,
      ROW_NUMBER() OVER (PARTITION BY turn_id, item_key ORDER BY seq DESC) AS latest FROM events
      WHERE session_id = ? AND kind = 'assistant.message' AND seq > ? AND seq <= ?)
    SELECT seq, json_extract(data, '$.text') AS text FROM observations WHERE latest = 1 ORDER BY seq`)
    .iterate(session.id, cursor.resetSeq, cursor.throughSeq) as Iterable<{ seq: number; text: string | null }>;
  for (const row of rows) {
    if (!row.text?.includes('artifact')) continue;
    const nodes = [...fromMarkdown(row.text).children];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if ('children' in node) nodes.push(...node.children as typeof nodes);
      if (node.type !== 'code' || node.lang !== 'artifact' || node.position?.start.offset === undefined) continue;
      const form = parseArtifactForm(node.value);
      if (form) entries.push({ id: `form:${row.seq}:${node.position.start.offset}`, kind: 'form', name: form.title, seq: row.seq, offset: node.position.start.offset });
    }
  }
  const matches = entries.filter(entry => `${entry.name}\n${entry.path ?? ''}`.toLocaleLowerCase().includes(cursor.q.toLocaleLowerCase()))
    .sort((a, b) => b.seq - a.seq || a.id.localeCompare(b.id));
  return { sessionId: session.id, resetSeq: cursor.resetSeq, throughSeq: cursor.throughSeq, total: matches.length,
    entries: matches.slice(cursor.after, cursor.after + limit),
    ...(cursor.after + limit >= matches.length ? {} : { next: Buffer.from(JSON.stringify({ ...cursor, after: cursor.after + limit })).toString('base64url') }) };
}
