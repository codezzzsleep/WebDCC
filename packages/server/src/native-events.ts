import { createHash } from 'node:crypto';
import type { AdapterEvent, NativeDshRpcCaptureMetadata, NativeEnvelopeDetail, NativeEnvelopeSummary, NativeStdioCaptureMetadata, RuntimeIdentity, TraceFrame } from '@webdcc/protocol';
import { redactDiagnosticValue } from '@webdcc/model-proxy';
import type { Db } from './db.js';
import inventory from './native-inventory.json' with { type: 'json' };
import { committedNativeProjection, nativeProjectionDigest } from './native-projection-match.js';
import { nativeEnvelopeIdentity } from './native-envelope-identity.js';
import { jsonValueEqual } from './json-value-equal.js';
import { dshRuntimeContract, isSupportedDshVersion } from '@webdcc/adapter-dsh';

interface Row {
  id: number; session_id: string; agent: string; native_id: string | null;
  owner_id: string | null; generation: number | null; received_at: string;
  source: NativeEnvelopeSummary['source']; direction: 'in' | 'out'; channel: string;
  disposition: string; schema_hash: string; raw_envelope_id: number | null;
  native_seq: number | null; native_turn_id: string | null; native_request_id: string | null;
  actor_id: string | null; parent_tool_use_id: string | null; payload_coverage: NativeEnvelopeSummary['payloadCoverage']; payload_redacted: number | null; payload: string;
}
interface Context { sessionId: string; agent: string; nativeId?: string; identity?: RuntimeIdentity }
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === 'string' ? value : null;
function stdioMetadata(value: unknown): NativeStdioCaptureMetadata | undefined {
  const data = object(value);
  if (!['stdin', 'stdout', 'stderr'].includes(String(data['stream'])) || !Number.isSafeInteger(data['line']) || Number(data['line']) < 0
    || !Number.isSafeInteger(data['byteLength']) || Number(data['byteLength']) < 0 || typeof data['terminated'] !== 'boolean'
    || !['complete', 'oversize', 'invalid-json', 'invalid-utf8', 'non-object', 'incomplete', 'unstructured'].includes(String(data['coverage']))) return undefined;
  return { stream: data['stream'] as NativeStdioCaptureMetadata['stream'], line: Number(data['line']), byteLength: Number(data['byteLength']),
    terminated: data['terminated'], coverage: data['coverage'] as NativeStdioCaptureMetadata['coverage'] };
}
function dshMetadata(value: unknown): NativeDshRpcCaptureMetadata | undefined {
  const data = object(value);
  if (typeof data['endpoint'] !== 'string' || data['endpoint'].length > 128 || typeof data['rpcId'] !== 'string' || data['rpcId'].length > 256
    || !['complete', 'oversize', 'invalid-json', 'transport-error', 'http-auth-rejected'].includes(String(data['coverage']))
    || !Number.isSafeInteger(data['hostEpoch']) || Number(data['hostEpoch']) < 0 || !Number.isSafeInteger(data['muxGeneration']) || Number(data['muxGeneration']) < 0) return undefined;
  const host = data['verifiedHostFingerprint']; const status = data['httpStatus']; const bytes = data['jsonBytes']; const requestBytes = data['byteLength'];
  const version = data['nativeVersion']; const contractHash = data['contractHash'];
  return { endpoint: data['endpoint'], rpcId: data['rpcId'], coverage: data['coverage'] as NativeDshRpcCaptureMetadata['coverage'],
    hostEpoch: Number(data['hostEpoch']), muxGeneration: Number(data['muxGeneration']),
    ...(typeof host === 'string' && /^[0-9a-f]{64}$/.test(host) ? { verifiedHostFingerprint: host } : {}),
    ...(isSupportedDshVersion(typeof version === 'string' ? version : undefined) && contractHash === dshRuntimeContract(String(version)).schemaHash ? { nativeVersion: String(version), contractHash: String(contractHash) } : {}),
    ...(Number.isSafeInteger(status) && Number(status) >= 100 && Number(status) <= 599 ? { httpStatus: Number(status) } : {}),
    ...(Number.isSafeInteger(bytes) && Number(bytes) >= 0 ? { jsonBytes: Number(bytes) } : {}),
    ...(Number.isSafeInteger(requestBytes) && Number(requestBytes) >= 0 ? { byteLength: Number(requestBytes) } : {}) };
}
function privateSchema(value: unknown, depth = 0): boolean {
  if (depth > 32) return true;
  if (value === null || typeof value !== 'object') return false;
  const record = object(value);
  if (record['isSecret'] === true || record['writeOnly'] === true || record['format'] === 'password') return true;
  return Object.values(value).some(child => privateSchema(child, depth + 1));
}
function summary(row: Row): NativeEnvelopeSummary {
  return { id: row.id, sessionId: row.session_id, agent: row.agent, nativeId: row.native_id,
    ownerId: row.owner_id, generation: row.generation, receivedAt: row.received_at, source: row.source,
    direction: row.direction, channel: row.channel, disposition: row.disposition, schemaHash: row.schema_hash,
    rawEnvelopeId: row.raw_envelope_id, nativeSeq: row.native_seq, nativeTurnId: row.native_turn_id,
    nativeRequestId: row.native_request_id === null ? null : JSON.parse(row.native_request_id) as string | number,
    actorId: row.actor_id, parentToolUseId: row.parent_tool_use_id, payloadCoverage: row.payload_coverage,
    ...(row.payload_redacted === 0 || row.payload_redacted === 1 ? { payloadRedacted: row.payload_redacted === 1 } : {}) };
}

/** Transport objects and adapter mappings have separate provenance. Missing
 * transport evidence is retained as missing, never manufactured from mappings. */
export class NativeEventStore {
  readonly schemaHash = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  private readonly secrets = new Set<string>();
  constructor(private readonly db: Db) {}
  addSecret(value: string | undefined): void { if (value) this.secrets.add(value); }
  restricted(sessionId: string): boolean { return this.db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(`native-sensitive:${sessionId}`) !== undefined; }
  restrictSession(sessionId: string): void { this.db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)').run(`native-sensitive:${sessionId}`, 'restricted'); }
  policyValue(sessionId: string, value: unknown): unknown { return this.restricted(sessionId) ? { omitted: 'sensitive-session-native-payload' } : this.diagnosticValue(value); }
  redact(value: unknown): unknown { return redactDiagnosticValue(value, [...this.secrets]); }
  diagnosticValue(value: unknown): unknown { return privateSchema(value) ? { omitted: 'sensitive-native-request' } : redactDiagnosticValue(value, [...this.secrets]); }
  private insert(context: Context, source: Row['source'], direction: 'in' | 'out', channel: string, value: unknown, disposition: string, rawEnvelopeId?: number): number {
    const root = object(value); const native = object(root['native'] ?? root['frame'] ?? value);
    const params = object(native['params']); const event = object(object(native['value'])['event']);
    const scope = nativeEnvelopeIdentity(context.agent, value);
    const request = native['request_id'] ?? object(native['response'])['request_id'] ?? native['rpcId'] ?? native['id'] ?? params['requestId'] ?? native['toolUseID'] ?? (native['type'] === 'user' ? native['uuid'] : undefined) ?? dshMetadata(root['dshTransport'])?.rpcId;
    const requestId = typeof request === 'string' || typeof request === 'number' ? request : null;
    const restricted = privateSchema(value) || /^account\/|oauth|authentication/i.test(String(native['method'] ?? channel));
    if (privateSchema(value)) this.db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)').run(`native-sensitive:${context.sessionId}`, 'restricted');
    // Persist the policy as well: a response after restart must remain restricted.
    const knownRestricted = requestId !== null && this.db.prepare("SELECT 1 FROM native_event_envelopes WHERE session_id = ? AND generation IS ? AND native_request_id = ? AND payload_coverage = 'restricted' LIMIT 1")
      .get(context.sessionId, context.identity?.generation ?? null, JSON.stringify(requestId)) !== undefined;
    const sessionRestricted = this.restricted(context.sessionId);
    let coverage: Row['payload_coverage'] = restricted || knownRestricted || sessionRestricted ? 'restricted' : 'redacted';
    const stdio = stdioMetadata(root['stdio']);
    const stdioCoverage = stdio?.coverage;
    if (coverage !== 'restricted' && stdioCoverage !== undefined && stdioCoverage !== 'complete') coverage = stdioCoverage === 'oversize' ? 'oversize' : 'unavailable';
    const dshTransport = dshMetadata(root['dshTransport']);
    const rpcCoverage = dshTransport?.coverage;
    if (coverage !== 'restricted' && ['oversize', 'invalid-json', 'transport-error', 'http-auth-rejected'].includes(String(rpcCoverage))) coverage = rpcCoverage === 'oversize' ? 'oversize' : 'unavailable';
    const safe = coverage === 'restricted' ? undefined : redactDiagnosticValue(value, [...this.secrets]);
    const payloadRedacted = coverage === 'restricted' || !jsonValueEqual(safe, value);
    let payload = coverage === 'restricted' ? JSON.stringify({ omitted: !restricted && !knownRestricted && sessionRestricted ? 'sensitive-session-native-payload' : 'sensitive-native-request',
      ...(stdio === undefined ? {} : { stdio }), ...(dshTransport === undefined ? {} : { dshTransport }) }) : JSON.stringify(safe);
    if (Buffer.byteLength(payload) > 1024 * 1024) { coverage = 'oversize'; payload = JSON.stringify({ omitted: 'native-envelope-size-limit', bytes: Buffer.byteLength(payload) }); }
    const seq = root['nativeSeq'] ?? event['seq'] ?? object(native['value'])['seq'] ?? native['seq'];
    const turnId = root['nativeTurnId'] ?? params['turnId'] ?? object(params['turn'])['id'] ?? event['turnId'];
    const result = this.db.prepare(`INSERT INTO native_event_envelopes (session_id, agent, native_id, owner_id, generation, received_at,
      source, direction, channel, disposition, schema_hash, raw_envelope_id, native_seq, native_turn_id, native_request_id, actor_id, parent_tool_use_id, payload_coverage, payload, payload_redacted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(context.sessionId, context.agent, scope.nativeId ?? (context.nativeId || null), context.identity?.ownerId ?? null, context.identity?.generation ?? null,
        new Date().toISOString(), source, direction, channel, disposition, this.schemaHash, rawEnvelopeId ?? null,
        Number.isSafeInteger(seq) ? seq : null, text(turnId), requestId === null ? null : JSON.stringify(requestId),
        scope.actorId, scope.parentToolUseId, coverage, payload, payloadRedacted ? 1 : 0);
    return Number(result.lastInsertRowid);
  }
  frame(context: Context, frame: TraceFrame, accepted: boolean): number {
    return this.insert(context, 'transport', frame.dir, frame.ch, frame.frame, accepted ? frame.dir === 'out' ? 'outgoing-attempt' : 'observed' : 'stale-owner');
  }
  mapping(context: Context, event: AdapterEvent, disposition: string): { id: number; duplicate: boolean; unverified?: boolean } {
    const id = this.insert(context, 'mapping', 'in', event.type, event, disposition, event.nativeEnvelopeId);
    if (disposition !== 'accepted' || event.type !== 'item.complete') return { id, duplicate: false };
    const immutable = event.kind === 'assistant.message' || event.kind === 'reasoning' || event.kind === 'file.read'
      || ['command', 'file.change', 'tool.call'].includes(event.kind) && ['completed', 'failed'].includes(String(object(event.data)['status']));
    if (event.nativeSeq === undefined && (!immutable || event.native === undefined)) return { id, duplicate: false };
    // Raw capture commits first. Certification and its alias/claim then use
    // one writer transaction so another connection cannot invalidate a
    // witnessed event between the read and the index write.
    return this.db.transaction(() => {
      const scope = this.db.prepare('SELECT native_id, native_turn_id FROM native_event_envelopes WHERE id = ?').get(id) as { native_id: string | null; native_turn_id: string | null };
      const key = nativeProjectionDigest(context, event, scope.native_id);
      const { witness, unverified } = committedNativeProjection(this.db, context, event, scope, key);
      if (witness !== undefined && witness.event_key !== key) {
        this.db.prepare(`INSERT INTO native_event_projections (projection_version, event_key, envelope_id, event_seq) VALUES (1, ?, ?, ?)
          ON CONFLICT(projection_version, event_key) DO UPDATE SET envelope_id = excluded.envelope_id, event_seq = excluded.event_seq WHERE event_seq IS NULL`)
          .run(key, witness.envelope_id, witness.event_seq);
      }
      if (witness === undefined && unverified) {
        this.db.prepare("UPDATE native_event_envelopes SET disposition = 'legacy-projection-unverified' WHERE id = ?").run(id);
        return { id, duplicate: false, unverified: true };
      }
      const duplicate = witness !== undefined;
      if (duplicate) this.db.prepare("UPDATE native_event_envelopes SET disposition = 'duplicate-projection' WHERE id = ?").run(id);
      else this.db.prepare('INSERT INTO native_event_projections (projection_version, event_key, envelope_id) VALUES (1, ?, ?) ON CONFLICT(projection_version, event_key) DO UPDATE SET envelope_id = excluded.envelope_id WHERE event_seq IS NULL').run(key, id);
      return { id, duplicate };
    }).immediate();
  }
  projected(envelopeId: number, seq: number): void {
    this.db.prepare('UPDATE native_event_projections SET event_seq = ? WHERE envelope_id = ? AND event_seq IS NULL').run(seq, envelopeId);
  }
  list(sessionId?: string, after = 0, limit = 50, recovery?: { scope: 'hot' | 'completed' | 'terminal'; identity?: RuntimeIdentity }): NativeEnvelopeSummary[] {
    const columns = 'id, session_id, agent, native_id, owner_id, generation, received_at, source, direction, channel, disposition, schema_hash, raw_envelope_id, native_seq, native_turn_id, native_request_id, actor_id, parent_tool_use_id, payload_coverage, payload_redacted';
    // Filter before LIMIT so polling traffic and earlier writers cannot consume the recovery window.
    if (recovery !== undefined && sessionId !== undefined) {
      const scope = {
        hot: "disposition = 'accepted' AND channel IN ('item.start','item.delta','item.update','item.cancel','item.complete','turn.end')",
        completed: "disposition IN ('accepted','duplicate-projection') AND channel = 'item.complete'",
        terminal: "channel IN ('turn.end','item.complete')",
      }[recovery.scope];
      const owner = recovery.identity;
      const sql = `SELECT ${columns} FROM native_event_envelopes WHERE session_id = ? AND id > ?
        AND source = 'mapping' AND direction = 'in' AND ${scope}
        ${owner === undefined ? '' : 'AND owner_id = ? AND generation = ?'} ORDER BY id LIMIT ?`;
      const rows = this.db.prepare(sql).all(sessionId, after, ...(owner === undefined ? [] : [owner.ownerId, owner.generation]), limit) as Row[];
      return rows.map(summary);
    }
    const rows = (sessionId === undefined ? this.db.prepare(`SELECT ${columns} FROM native_event_envelopes WHERE id > ? ORDER BY id LIMIT ?`).all(after, limit)
      : this.db.prepare(`SELECT ${columns} FROM native_event_envelopes WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?`).all(sessionId, after, limit)) as Row[];
    return rows.map(summary);
  }
  get(id: number): NativeEnvelopeDetail | undefined {
    const row = this.db.prepare('SELECT * FROM native_event_envelopes WHERE id = ?').get(id) as Row | undefined;
    if (row === undefined) return undefined;
    const original: unknown = JSON.parse(row.payload);
    const payload = this.policyValue(row.session_id, original);
    return { ...summary(row), payload,
      ...(JSON.stringify(payload) === JSON.stringify(original) ? {} : { readRedacted: true }) };
  }
}
