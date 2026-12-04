import { basename, isAbsolute, relative } from 'node:path';
import type { SessionDto, SessionResource, SessionResourceContext } from '@webdcc/protocol';
import type { Db } from './db.js';
import { resourceInventory } from './native-resource-catalog.js';

interface NativeRow {
  seq: number;
  kind: string;
  status: string | null;
  skill: string | null;
  nativeId: string | null;
  parentId: string | null;
  taskId: string | null;
  subtype: string | null;
  skills: string | null;
  mcp: string | null;
  locations: string | null;
  memories: string | null;
  citations: string | null;
}
const metadata = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 8192 && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
const entries = (value: string | null): unknown[] => value === null ? [] : JSON.parse(value) as unknown[];
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const safeReference = (value: string): string | undefined => {
  if (!/^https?:/i.test(value)) return value;
  try { const url = new URL(value); return `${url.origin}${url.pathname}`; }
  catch { return undefined; }
};

/** Project only structured metadata already saved for this session. No native
 * queries, directory scans, prompt parsing, tool arguments or memory bodies. */
export function readNativeResourceEvidence(db: Db, session: SessionDto, workspacePath: string, limit: number): { skills: SessionResource[]; memory: SessionResource[]; context: SessionResourceContext } {
  const skills: SessionResource[] = [], memory: SessionResource[] = [];
  const context: SessionResourceContext = { memoryLocations: [] };
  const rows = db.prepare(`SELECT e.seq, e.kind,
      json_extract(e.data, '$.status') AS status,
      json_extract(e.data, '$.input.skill') AS skill,
      json_extract(e.native, '$.session_id') AS nativeId,
      json_extract(e.native, '$.parent_tool_use_id') AS parentId,
      json_extract(e.native, '$.task_id') AS taskId,
      json_extract(e.native, '$.subtype') AS subtype,
      CASE WHEN json_type(e.native, '$.skills') = 'array' THEN json_extract(e.native, '$.skills') END AS skills,
      CASE WHEN json_type(e.native, '$.mcp_servers') = 'array' THEN
        (SELECT json_group_array(json_object('name', CASE WHEN type = 'object' THEN json_extract(value, '$.name') END,
          'status', CASE WHEN type = 'object' THEN json_extract(value, '$.status') END)) FROM json_each(e.native, '$.mcp_servers')) END AS mcp,
      CASE WHEN json_type(e.native, '$.memory_paths') = 'object' THEN
        (SELECT json_group_array(json_object('name', key, 'reference', value)) FROM json_each(e.native, '$.memory_paths') WHERE type = 'text') END AS locations,
      CASE WHEN json_type(e.native, '$.memories') = 'array' THEN
        (SELECT json_group_array(json_object('path', json_extract(value, '$.path'))) FROM json_each(e.native, '$.memories') WHERE type = 'object') END AS memories,
      CASE WHEN json_type(e.native, '$.memoryCitation.entries') = 'array' THEN
        (SELECT json_group_array(json_object('path', json_extract(value, '$.path'))) FROM json_each(e.native, '$.memoryCitation.entries') WHERE type = 'object') END AS citations
    FROM events e WHERE e.session_id = ? AND e.seq > ? AND e.seq <= ? AND (
      (? = 'claude-code' AND ((e.kind = 'tool.call' AND json_extract(e.data, '$.name') = 'Skill')
        OR (json_extract(e.native, '$.type') = 'system' AND json_extract(e.native, '$.subtype') IN ('init', 'memory_recall'))))
      OR (? = 'codex' AND e.kind = 'assistant.message' AND json_type(e.native, '$.memoryCitation.entries') = 'array'))
      AND NOT EXISTS (SELECT 1 FROM events newer WHERE newer.session_id = e.session_id
        AND newer.turn_id = e.turn_id AND newer.item_key = e.item_key AND newer.kind = e.kind
        AND newer.seq > e.seq AND newer.seq <= ?)
    ORDER BY e.seq`).iterate(session.id, session.conversation?.resetSeq ?? 0, session.lastSeq, session.agent, session.agent, session.lastSeq) as Iterable<NativeRow>;
  for (const row of rows) {
    const identity = metadata(row.nativeId) ? { nativeId: row.nativeId } : {};
    const child = metadata(row.parentId) || metadata(row.taskId);
    const origin = { ...identity, ...(child ? { scope: 'subagent' as const } : {}), ...(metadata(row.parentId) ? { parentToolUseId: row.parentId } : {}) };
    if (row.subtype === 'init') {
      if (child) continue;
      // Only the latest initialization of the selected native identity may
      // describe its catalog. Missing fields invalidate an older snapshot.
      if (session.nativeId && row.nativeId !== session.nativeId) continue;
      delete context.skills;
      delete context.mcp;
      context.memoryLocations = [];
      if (row.skills !== null) {
        const raw = entries(row.skills), names = [...new Set(raw.filter(metadata))];
        context.skills = { seq: row.seq, ...identity, total: names.length, complete: raw.every(metadata), entries: names.slice(0, limit).map(name => ({ name })) };
      }
      const mcp = resourceInventory(row.mcp === null ? undefined : entries(row.mcp), true, limit);
      if (mcp !== undefined) context.mcp = { ...mcp, seq: row.seq, ...identity };
      for (const value of entries(row.locations)) {
        const entry = record(value);
        if (metadata(entry['name']) && metadata(entry['reference'])) context.memoryLocations.push({ name: entry['name'], reference: entry['reference'], seq: row.seq, ...identity });
      }
    }
    if (row.kind === 'tool.call' && metadata(row.skill)) {
      skills.push({ id: JSON.stringify(['invocation', row.nativeId, row.parentId, row.taskId, row.skill]), name: row.skill, seq: row.seq, ...origin,
        source: 'skill-invocation', status: row.status === 'completed' || row.status === 'failed' || row.status === 'running' ? row.status : 'unknown' });
    }
    const references = row.subtype === 'memory_recall' ? entries(row.memories) : entries(row.citations);
    const source = row.subtype === 'memory_recall' ? 'memory-recall' : 'memory-citation';
    for (const value of references) {
      const rawReference = record(value)['path'];
      if (!metadata(rawReference)) continue;
      const reference = safeReference(rawReference);
      if (reference === undefined) continue;
      const local = isAbsolute(reference) ? relative(workspacePath, reference) : undefined;
      const path = local === undefined ? undefined : local !== '' && !local.startsWith('../') && local !== '..' ? local : reference;
      memory.push({ id: JSON.stringify([source, row.nativeId, row.parentId, row.taskId, reference]), name: reference.startsWith('<synthesis:') ? reference : basename(reference), reference,
        ...(path === undefined ? {} : { path }), ...origin, seq: row.seq, source, status: 'completed' });
    }
  }
  return { skills, memory, context };
}

export function readMcpResourceEvidence(db: Db, session: SessionDto): SessionResource[] {
  const result: SessionResource[] = [];
  const rows = db.prepare(`SELECT e.seq, json_extract(e.data, '$.name') AS name,
      json_extract(e.data, '$.status') AS status,
      json_extract(e.native, '$.parent_tool_use_id') AS parentId,
      json_extract(e.native, '$.task_id') AS taskId,
      json_extract(e.native, '$.session_id') AS nativeId,
      json_extract(e.data, '$.input.server') AS server, json_extract(e.data, '$.input.tool') AS tool
    FROM events e WHERE e.session_id = ? AND e.seq > ? AND e.seq <= ? AND e.kind = 'tool.call'
      AND ((? = 'codex' AND json_extract(e.data, '$.name') = 'mcpToolCall')
        OR (? = 'claude-code' AND substr(json_extract(e.data, '$.name'), 1, 5) = 'mcp__'))
      AND NOT EXISTS (SELECT 1 FROM events newer WHERE newer.session_id = e.session_id
        AND newer.turn_id = e.turn_id AND newer.item_key = e.item_key AND newer.kind = e.kind
        AND newer.seq > e.seq AND newer.seq <= ?)
    ORDER BY e.seq`).iterate(session.id, session.conversation?.resetSeq ?? 0, session.lastSeq, session.agent, session.agent, session.lastSeq) as Iterable<{ seq: number; name: unknown; status: unknown; server: unknown; tool: unknown; parentId: unknown; taskId: unknown; nativeId: unknown }>;
  for (const row of rows) {
    if (!metadata(row.name)) continue;
    if (session.agent === 'codex' && (!metadata(row.server) || !metadata(row.tool))) continue;
    const name = session.agent === 'codex' ? `${String(row.server)} / ${String(row.tool)}` : row.name;
    result.push({ id: JSON.stringify(['mcp', session.agent, row.nativeId, row.parentId, row.taskId, session.agent === 'codex' ? [row.server, row.tool] : row.name]), name,
      ...(metadata(row.nativeId) ? { nativeId: row.nativeId } : {}),
      ...(metadata(row.parentId) || metadata(row.taskId) ? { scope: 'subagent' } : {}),
      ...(metadata(row.parentId) ? { parentToolUseId: row.parentId } : {}),
      seq: row.seq, source: 'mcp-call', status: row.status === 'completed' || row.status === 'failed' || row.status === 'running' ? row.status : 'unknown' });
  }
  return result;
}
