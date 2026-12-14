import { isValidEventData, type EventData, type NativeEnvelopeDetail, type NativeEnvelopeSummary, type RuntimeIdentity, type StoredEvent } from '@webdcc/protocol';
import type { Db } from './db.js';
import { assignedTurn } from './native-projection-context.js';
import { jsonValueEqual } from './json-value-equal.js';

export type PublicationWitness = Pick<StoredEvent, 'seq' | 'kind' | 'turnId' | 'itemKey'>;
export interface RecoveryEventSource {
  boundaryEnvelope(sequence: number): number;
  publication(envelopeId: number): PublicationWitness | undefined;
  ended(turnId: string | null): boolean;
  assignedTurn?(row: NativeEnvelopeSummary, owner?: RuntimeIdentity): string | undefined;
  handledInput?(raw: NativeEnvelopeDetail, owner?: RuntimeIdentity): boolean;
  semanticEnvelopes(turnId: string | null, kind: string, itemKey: string, limit: number): number[];
}

/** The live manager intentionally skips projection for an exact input echo
 * and for a repeated async question after its interaction has closed. Require
 * independent durable evidence before ignoring either during recovery. */
function handledInput(db: Db, sessionId: string, raw: NativeEnvelopeDetail, owner?: RuntimeIdentity): boolean {
  if (raw.sessionId !== sessionId || raw.source !== 'mapping' || raw.channel !== 'item.complete' || raw.disposition !== 'accepted'
    || raw.actorId !== null || raw.parentToolUseId !== null || raw.payloadCoverage !== 'redacted' || raw.payloadRedacted !== false || raw.readRedacted) return false;
  const event = raw.payload as { type?: unknown; kind?: unknown; data?: unknown; runtime?: RuntimeIdentity; nativeTurnId?: unknown } | null;
  if (event?.type !== 'item.complete' || !event.runtime?.hostId || event.runtime.ownerId !== raw.ownerId || event.runtime.generation !== raw.generation
    || owner !== undefined && !jsonValueEqual(event.runtime, owner) || (event.nativeTurnId ?? null) !== raw.nativeTurnId) return false;
  if (event.kind === 'user.message' && isValidEventData('user.message', event.data)) {
    const input = event.data as EventData['user.message'];
    if (!input.clientCommandId) return false;
    return db.prepare(`SELECT 1 FROM native_input_ids n JOIN input_queue q ON q.session_id = n.session_id AND q.turn_id = n.turn_id
      JOIN events e ON e.session_id = n.session_id AND e.turn_id = coalesce(n.target_turn_id, n.turn_id) AND e.kind = 'user.message'
      WHERE n.session_id = ? AND n.native_request_id = ? AND q.command_id = n.command_id
      AND json_extract(e.data, '$.clientCommandId') = n.command_id AND json_extract(q.input, '$.text') = ?
      AND json_extract(e.data, '$.text') = json_extract(q.input, '$.text') LIMIT 1`)
      .get(sessionId, input.clientCommandId, input.text) !== undefined;
  }
  if (event.kind === 'question' && isValidEventData('question', event.data)) {
    const question = event.data as EventData['question'];
    if (!question.asyncReply || question.status !== undefined && question.status !== 'pending') return false;
    const previous = db.prepare(`SELECT json_extract(request, '$.asyncReply') AS reply FROM interactions
      WHERE session_id = ? AND kind = 'answer' AND id = ? AND state IN ('resolved', 'cancelled')`)
      .get(sessionId, question.questionId) as { reply: string | null } | undefined;
    return !!previous?.reply && jsonValueEqual(JSON.parse(previous.reply), question.asyncReply);
  }
  return false;
}

/** Use indexed witnesses. Never load the conversation to verify one mapping. */
export function storedRecoveryEvents(db: Db, sessionId: string): RecoveryEventSource {
  return {
    assignedTurn: (row, owner) => assignedTurn(db, row, owner),
    handledInput: (raw, owner) => handledInput(db, sessionId, raw, owner),
    boundaryEnvelope: sequence => (db.prepare('SELECT native_envelope_id AS id FROM events WHERE session_id = ? AND seq = ?').get(sessionId, sequence) as { id: number | null } | undefined)?.id ?? 0,
    publication: envelopeId => {
      const row = db.prepare(`SELECT seq, kind, turn_id AS turnId, item_key AS itemKey FROM events
        WHERE session_id = ? AND native_envelope_id = ? ORDER BY seq DESC LIMIT 1`).get(sessionId, envelopeId) as PublicationWitness | undefined;
      return row === undefined ? undefined : { ...row, turnId: row.turnId === '' ? null : row.turnId };
    },
    ended: turnId => turnId !== null && db.prepare("SELECT 1 FROM events WHERE session_id = ? AND turn_id = ? AND kind = 'turn.completed' LIMIT 1").get(sessionId, turnId) !== undefined,
    semanticEnvelopes: (turnId, kind, itemKey, limit) => (db.prepare(`SELECT native_envelope_id AS id FROM events
      WHERE session_id = ? AND turn_id = ? AND kind = ? AND item_key = ? AND native_envelope_id IS NOT NULL ORDER BY seq LIMIT ?`)
      .all(sessionId, turnId ?? '', kind, itemKey, limit) as { id: number }[]).map(row => row.id),
  };
}

/** Retain the existing pure-reader API for captured in-memory evidence. */
export function recoveryEvents(events: StoredEvent[] | RecoveryEventSource): RecoveryEventSource {
  if (!Array.isArray(events)) return events;
  return {
    boundaryEnvelope: seq => events.find(event => event.seq === seq)?.nativeEnvelopeId ?? 0,
    publication: id => events.findLast(event => event.nativeEnvelopeId === id),
    ended: turnId => turnId !== null && events.some(event => event.kind === 'turn.completed' && event.turnId === turnId),
    semanticEnvelopes: (turnId, kind, itemKey, limit) => events.filter(event => event.turnId === turnId && event.kind === kind && event.itemKey === itemKey && event.nativeEnvelopeId !== undefined).slice(0, limit).map(event => event.nativeEnvelopeId!),
  };
}
