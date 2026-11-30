import { artifactFormAt, artifactValues, type ArtifactForm, type ArtifactSubmission } from '@webdcc/protocol';
import type { Db } from './db.js';

type Location = { sessionId: string; seq: number; offset: number };
type Row = { id: string; values_json: string; submitted_at: string };
const columns = 'id, values_json, submitted_at';
const scope = 'session_id = ? AND event_seq = ? AND source_offset = ?';
const failure = (message: string, statusCode: number): Error => Object.assign(new Error(message), { statusCode });
const submission = (row: Row): ArtifactSubmission => ({ id: row.id, values: JSON.parse(row.values_json) as ArtifactSubmission['values'], submittedAt: row.submitted_at });

export function artifactForm(db: Db, location: Location): ArtifactForm {
  const row = db.prepare("SELECT json_extract(data, '$.text') AS text FROM events WHERE session_id = ? AND seq = ? AND kind = 'assistant.message'")
    .get(location.sessionId, location.seq) as { text: string | null } | undefined;
  const form = typeof row?.text === 'string' ? artifactFormAt(row.text, location.offset) : undefined;
  if (!form) throw failure('找不到此 Artifact', 404);
  return form;
}

export function artifactSubmissions(db: Db, location: Location, before?: { at: string; id: string }): ArtifactSubmission[] {
  const page = before === undefined ? '' : ' AND (submitted_at, id) < (?, ?)';
  return (db.prepare(`SELECT ${columns} FROM artifact_submissions WHERE ${scope}${page} ORDER BY submitted_at DESC, id DESC LIMIT 100`)
    .all(location.sessionId, location.seq, location.offset, ...(before === undefined ? [] : [before.at, before.id])) as Row[]).map(submission);
}

export function saveArtifactSubmission(db: Db, location: Location, input: unknown): ArtifactSubmission {
  const body = input as { id?: unknown; values?: unknown } | null;
  if (typeof body?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) throw failure('提交 ID 无效', 400);
  const id = body.id;
  return db.transaction(() => {
    const values = artifactValues(artifactForm(db, location), body.values);
    if (!values) throw failure('请检查表单字段', 400);
    const json = JSON.stringify(values);
    const args = [location.sessionId, location.seq, location.offset, id] as const;
    const previous = db.prepare(`SELECT ${columns} FROM artifact_submissions WHERE ${scope} AND id = ?`).get(...args) as Row | undefined;
    if (previous) {
      if (previous.values_json !== json) throw failure('此提交 ID 已用于不同的内容', 409);
      return submission(previous);
    }
    const submittedAt = new Date().toISOString();
    db.prepare('INSERT INTO artifact_submissions (session_id, event_seq, source_offset, id, values_json, submitted_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(...args, json, submittedAt);
    return { id, values, submittedAt };
  }).immediate();
}
