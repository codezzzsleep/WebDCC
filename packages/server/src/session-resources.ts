import { basename, relative, resolve } from 'node:path';
import type { SessionDto, SessionResource, SessionResources } from '@webdcc/protocol';
import type { Db } from './db.js';
import { deliveredFileReferences, userFileReferences } from './delivered-files.js';
import { workspaceAttachmentFilename } from './workspace-attach.js';
import { readMcpResourceEvidence, readNativeResourceEvidence } from './session-resource-evidence.js';

interface ResourceRow {
  seq: number;
  sourceOffset?: number;
  kind: string;
  path: string | null;
  cwd: string | null;
  status: string | null;
  declined: number;
  changes: string | null;
  actions: string | null;
  parts: string | null;
  images: string | null;
  text: string | null;
  phase: string | null;
  parentToolUseId: string | null;
}
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const array = (value: string | null): unknown[] => { if (value === null) return []; const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; };
const memoryPath = (path: string): boolean => /(?:^|\/)MEMORY\.md$/i.test(path) || /(?:^|\/)(?:memory|memories)\/.+\.md$/i.test(path);
const skillPath = (path: string): boolean => /(?:^|\/)SKILL\.md$/i.test(path);

/** An index of recorded references, never a filesystem scan or a native action.
 * Select metadata only: large command output, patches and reasoning stay on disk.
 */
export function readSessionResources(db: Db, session: SessionDto, workspacePath: string, limit = 200): SessionResources {
  const resetSeq = session.conversation?.resetSeq ?? 0;
  const aliases = new Map<string, string>();
  const uploads = db.prepare('SELECT f.id, f.name FROM files f JOIN file_session_grants g ON g.file_id = f.id WHERE g.session_id = ?').all(session.id) as { id: string; name: string }[];
  for (const upload of uploads) {
    try { aliases.set(resolve(workspacePath, '.webdcc/uploads', workspaceAttachmentFilename(upload.id, upload.name)), upload.id); }
    catch { /* Invalid legacy names do not establish an alias. */ }
  }
  const groups = { inputs: new Map<string, SessionResource>(), outputs: new Map<string, SessionResource>(), memory: new Map<string, SessionResource>(), skills: new Map<string, SessionResource>(), mcp: new Map<string, SessionResource>() };
  const add = (group: keyof typeof groups, entry: SessionResource): void => {
    const previous = groups[group].get(entry.id);
    if (entry.source === 'reply-link' && previous !== undefined && previous.source !== 'reply-link') return;
    groups[group].set(entry.id, entry);
  };
  const file = (group: keyof typeof groups | null, path: unknown, row: ResourceRow, source: SessionResource['source'], deleted = false): void => {
    if (typeof path !== 'string' || path === '' || path.length > 8192 || [...path].some(char => char.charCodeAt(0) < 32)) return;
    const absolute = resolve(row.cwd ?? workspacePath, path);
    const upload = aliases.get(absolute);
    if (group === 'inputs' && upload !== undefined) { attachment(upload, row.seq, path); return; }
    const local = relative(workspacePath, absolute);
    const shown = local !== '' && !local.startsWith('../') && local !== '..' ? local : absolute;
    const status: SessionResource['status'] = row.declined ? 'failed' : row.status === 'failed' ? 'failed' : row.status === 'running' ? 'running'
      : deleted ? 'deleted' : row.status === 'completed' ? 'completed' : 'unknown';
    const entry: SessionResource = { id: absolute, name: basename(absolute), path: shown, seq: row.seq, source, status,
      ...(typeof row.parentToolUseId === 'string' ? { scope: 'subagent', parentToolUseId: row.parentToolUseId } : {}),
      ...(row.sourceOffset === undefined ? {} : { offset: row.sourceOffset }) };
    if (group !== null) add(group, entry);
    const scoped = entry.scope === 'subagent' ? { ...entry, id: JSON.stringify([absolute, entry.parentToolUseId]) } : entry;
    if (memoryPath(absolute)) add('memory', scoped);
    if (skillPath(absolute)) add('skills', { ...scoped, name: basename(resolve(absolute, '..')) });
  };
  const attachment = (id: unknown, seq: number, path?: string): void => {
    if (typeof id !== 'string') return;
    const found = db.prepare('SELECT id, name, mime, size FROM files WHERE id = ?').get(id) as { id: string; name: string; mime: string; size: number } | undefined;
    const previous = groups.inputs.get(`file:${id}`);
    const reference = path ?? previous?.path;
    add('inputs', { id: `file:${id}`, fileId: id, name: found?.name ?? id, seq, source: 'attachment', status: found === undefined ? 'unknown' : 'completed', ...(reference === undefined ? {} : { path: reference }), ...(found === undefined ? {} : { mime: found.mime, size: found.size }) });
  };
  // Keep each item's final observation. A start and completion of the same
  // operation are not two files; a later failed read remains a failed read.
  const rows = db.prepare(`SELECT e.seq, e.kind,
      json_extract(e.data, '$.path') AS path, json_extract(e.data, '$.cwd') AS cwd,
      json_extract(e.data, '$.status') AS status,
      json_extract(e.native, '$.parent_tool_use_id') AS parentToolUseId,
      (COALESCE(json_extract(e.native, '$.status') = 'declined', 0)
        OR COALESCE(json_extract(e.native, '$.type') = 'tool/result' AND json_extract(e.native, '$.data.message.isError') = 1, 0)
        OR EXISTS (SELECT 1 FROM json_each(e.native, '$.message.content') block
          WHERE json_extract(block.value, '$.type') = 'tool_result' AND json_extract(block.value, '$.is_error') = 1
            AND e.item_key = 'tool-' || json_extract(block.value, '$.tool_use_id'))) AS declined,
      (SELECT json_group_array(json_object('path', json_extract(value, '$.path'), 'kind', json_extract(value, '$.kind')))
        FROM json_each(e.data, '$.changes')) AS changes,
      CASE WHEN e.kind = 'command' THEN json_extract(e.native, '$.commandActions') END AS actions,
      CASE WHEN e.kind = 'user.message' THEN json_extract(e.data, '$.contentParts.parts') END AS parts,
      CASE WHEN e.kind = 'user.message' THEN json_extract(e.data, '$.images') END AS images,
      CASE WHEN e.kind IN ('assistant.message','user.message') THEN json_extract(e.data, '$.text') END AS text,
      CASE WHEN e.kind = 'assistant.message' THEN CASE WHEN EXISTS (
        SELECT 1 FROM events terminal, json_each(terminal.data, '$.answerItemKeys') answer
        WHERE terminal.session_id = e.session_id AND terminal.turn_id = e.turn_id AND terminal.kind = 'turn.completed'
          AND terminal.seq <= ? AND answer.value = e.item_key)
        THEN 'final' ELSE COALESCE(json_extract(e.data, '$.phase'), json_extract(e.native, '$.phase')) END END AS phase
    FROM events e WHERE e.session_id = ? AND e.seq > ? AND e.seq <= ?
      AND e.kind IN ('user.message', 'assistant.message', 'file.read', 'file.change', 'command')
      AND e.seq IN (SELECT MAX(seq) FROM events WHERE session_id = ? AND seq > ? AND seq <= ?
        AND kind IN ('user.message', 'assistant.message', 'file.read', 'file.change', 'command')
        GROUP BY turn_id, item_key, kind)
    ORDER BY e.seq`).iterate(session.lastSeq, session.id, resetSeq, session.lastSeq, session.id, resetSeq, session.lastSeq) as Iterable<ResourceRow>;
  for (const row of rows) {
    if (row.kind === 'file.read') file(null, row.path, row, 'read');
    if (row.kind === 'command') for (const value of array(row.actions)) {
      const action = object(value);
      if (action['type'] === 'read') file(null, action['path'], row, 'read');
    }
    if (row.kind === 'file.change') for (const value of array(row.changes)) {
      const change = object(value); file(null, change['path'], row, 'change', change['kind'] === 'delete');
    }
    if (row.kind === 'user.message') {
      for (const value of array(row.parts)) {
        const part = object(value);
        if (['file', 'image', 'audio'].includes(String(part['type']))) attachment(part['fileId'], row.seq);
        if (part['type'] === 'skill' && typeof part['skillId'] === 'string' && typeof part['name'] === 'string') {
          add('skills', { id: `skill:${part['skillId']}`, name: part['name'], seq: row.seq, source: 'skill-selection', status: 'unknown' });
        }
      }
      for (const id of array(row.images)) attachment(id, row.seq);
      for (const path of userFileReferences(row.text ?? '')) file('inputs', path, row, 'user-reference');
    }
    if (row.kind === 'assistant.message' && row.text !== null && (row.phase === 'final' || row.phase === 'final_answer')) {
      for (const { path, offset } of deliveredFileReferences(row.text, workspacePath)) {
        file('outputs', path, { ...row, status: null, sourceOffset: offset }, 'reply-link');
      }
    }
  }
  const native = readNativeResourceEvidence(db, session, workspacePath, limit);
  for (const group of ['skills', 'memory'] as const) for (const entry of native[group]) add(group, entry);
  for (const entry of readMcpResourceEvidence(db, session)) add('mcp', entry);
  const result: SessionResources = { sessionId: session.id, throughSeq: session.lastSeq, resetSeq, inputs: [], outputs: [], memory: [], skills: [], mcp: [], totals: { inputs: 0, outputs: 0, memory: 0, skills: 0, mcp: 0 }, context: native.context };
  for (const group of Object.keys(groups) as (keyof typeof groups)[]) {
    result.totals[group] = groups[group].size;
    result[group] = [...groups[group].values()].sort((a, b) => b.seq - a.seq || (b.offset ?? -1) - (a.offset ?? -1)).slice(0, limit);
  }
  return result;
}
