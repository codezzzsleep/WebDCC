import { createHash, randomUUID } from 'node:crypto';
import type { Command, CommandRecord, CommandState, QueuedInput, UserInput, InputContent } from '@webdcc/protocol';
import { isQueueInputReorderable } from '@webdcc/protocol';
import type { Db } from './db.js';
import { commandDigest, compareCommandIdentity, type CommandIdentity } from './command-digest.js';
import { recordCommandExecution, recoverSessionlessExecutions } from './command-execution.js';

export function payloadHash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  return createHash('sha256').update(canonical).digest('hex');
}
interface Row { command_id: string; payload_hash: string | null; payload: string | null; op: string; session_id: string | null; state: CommandState; turn_id: string | null; result: string | null; updated_at: string }
interface InputRow { ordinal: number; command_id: string; session_id: string; turn_id: string; input: string; state: CommandState; created_at: string; preparation_error: string | null }
const input = (row: InputRow): QueuedInput => ({ ordinal: row.ordinal, commandId: row.command_id, sessionId: row.session_id, turnId: row.turn_id, input: JSON.parse(row.input) as UserInput, state: row.state, createdAt: row.created_at, ...(row.preparation_error === null ? {} : { preparationError: row.preparation_error }) });

/** SQLite owns acceptance and ordering; in-memory promises only coordinate work. */
export class CommandJournal {
  constructor(private readonly db: Db) {}

  isSensitive(command: Command): boolean {
    if (command.op !== 'answer') return false;
    const row = this.db.prepare("SELECT request FROM interactions WHERE session_id = ? AND kind = 'answer' AND id = ?").get(command.sessionId, command.questionId) as { request: string } | undefined;
    return row !== undefined && (JSON.parse(row.request) as { isSecret?: boolean }).isSecret === true;
  }

  get(commandId: string): CommandRecord | undefined {
    const row = this.db.prepare('SELECT * FROM command_journal WHERE command_id = ?').get(commandId) as Row | undefined;
    return row === undefined ? undefined : { commandId: row.command_id, payloadHash: row.payload_hash, payload: row.payload === null ? null : JSON.parse(row.payload) as Command, op: row.op, sessionId: row.session_id, state: row.state, turnId: row.turn_id, ...(row.result === null ? {} : { result: JSON.parse(row.result) as unknown }), updatedAt: row.updated_at };
  }

  compare(command: Command, record: CommandRecord): CommandIdentity { return compareCommandIdentity(command, record, payloadHash); }

  claim(command: Command): { record: CommandRecord; created: boolean; conflict: boolean; identityUnverified: boolean } {
    const digest = commandDigest(command);
    const stored = this.isSensitive(command) && command.op === 'answer' ? { ...command, answer: { omitted: 'sensitive-answer' } } : command;
    const result = this.db.prepare('INSERT OR IGNORE INTO command_journal (command_id, payload_hash, payload, op, session_id, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(command.clientCommandId, digest, JSON.stringify(stored), command.op, 'sessionId' in command ? command.sessionId : null, 'received', new Date().toISOString());
    const record = this.get(command.clientCommandId);
    if (record === undefined) throw new Error('Command claim did not persist');
    const identity = this.compare(command, record);
    return { record, created: result.changes === 1, conflict: identity === 'different', identityUnverified: identity === 'unverified' };
  }

  state(commandId: string, state: CommandState, result?: unknown): void {
    this.db.prepare('UPDATE command_journal SET state = ?, result = COALESCE(?, result), updated_at = ? WHERE command_id = ?').run(state, result === undefined ? null : JSON.stringify(result), new Date().toISOString(), commandId);
  }

  settleSendResult<T>(commandId: string, observedState: CommandState | undefined, proposedState: CommandState, result: T): T {
    return this.db.transaction(() => {
      const record = this.get(commandId);
      if (record === undefined || record.op !== 'send') throw new Error('发送命令账本不存在或类型不匹配');
      // Input admission, cancellation and native reconciliation own these
      // states. A late execution callback only supplies its missing receipt.
      const terminal = ['completed', 'failed', 'cancelled', 'uncertain'].includes(record.state);
      const state = terminal || record.state !== observedState ? record.state : proposedState;
      const receipt = terminal && record.result !== undefined ? record.result as T : result;
      this.state(commandId, state, receipt);
      return receipt;
    }).immediate();
  }

  acquire(commandId: string): boolean {
    return this.db.transaction(() => {
      const changed = this.db.prepare("UPDATE command_journal SET state = 'dispatching' WHERE command_id = ? AND state = 'received'").run(commandId).changes === 1;
      if (changed) recordCommandExecution(this.db, commandId);
      return changed;
    }).immediate();
  }

  enqueue(commandId: string, sessionId: string, turnId: string, value: UserInput): QueuedInput {
    return this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO input_queue (command_id, session_id, turn_id, input, state, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(commandId, sessionId, turnId, JSON.stringify(value), 'queued', new Date().toISOString());
      const row = this.db.prepare('SELECT * FROM input_queue WHERE command_id = ?').get(commandId) as InputRow;
      if (row.session_id !== sessionId || payloadHash(JSON.parse(row.input)) !== payloadHash(value)) throw Object.assign(new Error('命令正文冲突'), { statusCode: 409 });
      this.db.prepare('UPDATE command_journal SET turn_id = ?, session_id = ?, state = ? WHERE command_id = ?').run(row.turn_id, sessionId, row.state, commandId);
      return input(row);
    })();
  }

  /** A steer has no independently runnable queued phase. Commit its target,
   * request identity and user-visible admission together, before native I/O. */
  admitSteer<T>(commandId: string, sessionId: string, turnId: string, value: UserInput, targetTurnId: string, persist: () => T): T {
    return this.db.transaction(() => {
      const accepted = this.enqueue(commandId, sessionId, turnId, value);
      if (value.delivery !== 'steer' || value.expectedTurnId !== targetTurnId || accepted.turnId !== turnId
        || !this.beginInput(turnId, targetTurnId)) throw Object.assign(new Error('介入输入已被占有或取消'), { statusCode: 409 });
      return persist();
    }).immediate();
  }

  queue(sessionId: string): QueuedInput[] {
    // Keep the original uncertain admission and receipt for audit and deduplication.
    // An explicit continuation only retires it from the active dispatch queue.
    return (this.db.prepare(`SELECT * FROM input_queue q WHERE session_id = ? AND state NOT IN ('completed', 'failed', 'cancelled')
      AND NOT (state = 'uncertain' AND EXISTS (SELECT 1 FROM app_settings
        WHERE key = 'continued-turn:' || q.turn_id AND value = q.session_id)) ORDER BY ordinal`).all(sessionId) as InputRow[]).map(input);
  }

  orderRevision(sessionId: string): string {
    const change = this.db.prepare("SELECT MAX(feed_seq) AS revision FROM feed WHERE session_id = ? AND json_type(patch, '$.queueRevision') IS NOT NULL")
      .get(sessionId) as { revision: number | null };
    return payloadHash({ inputs: this.queue(sessionId), changeRevision: change.revision ?? 0 });
  }

  replaceQueuedText(sessionId: string, commandId: string, replacementId: string, text: string, prepared: UserInput, expectedRevision: string, images?: string[], contentParts?: InputContent): void {
    this.db.transaction(() => {
      const priorReplacement = this.get(replacementId);
      if (priorReplacement !== undefined) {
        const receipt = this.get(commandId)?.result as { replacedBy?: string } | undefined;
        if (priorReplacement.sessionId === sessionId && priorReplacement.payload?.op === 'send'
          && priorReplacement.payload.text === text && receipt?.replacedBy === replacementId
          && (images === undefined || payloadHash(priorReplacement.payload.images ?? []) === payloadHash(images))
          && payloadHash(priorReplacement.payload.contentParts ?? null) === payloadHash(contentParts ?? null)) return;
        throw Object.assign(new Error('修改请求编号已被其他操作使用'), { statusCode: 409 });
      }
      if (this.orderRevision(sessionId) !== expectedRevision) throw Object.assign(new Error('队列已变化，请重新读取后编辑'), { statusCode: 409 });
      const row = this.queue(sessionId).find(candidate => candidate.commandId === commandId);
      const original = this.get(commandId);
      if (row === undefined || !isQueueInputReorderable(row) || row.input.contentParts !== undefined && contentParts === undefined || original?.payload?.op !== 'send'
        || this.db.prepare('SELECT 1 FROM native_input_ids WHERE command_id = ?').get(commandId) !== undefined) {
        throw Object.assign(new Error('只能修改尚未进入原生发送的普通队列消息'), { statusCode: 409 });
      }
      const command: Command = { ...original.payload, clientCommandId: replacementId, text, ...(images === undefined ? {} : { images }), ...(contentParts === undefined ? {} : { contentParts, images: undefined }), intent: 'queue' };
      if (this.claim(command).created !== true) throw Object.assign(new Error('修改请求编号冲突'), { statusCode: 409 });
      const turnId = randomUUID();
      const updated = this.db.prepare(`UPDATE input_queue SET command_id = ?, turn_id = ?, input = ?, preparation_error = NULL
        WHERE session_id = ? AND command_id = ? AND state = 'queued'`)
        .run(replacementId, turnId, JSON.stringify(prepared), sessionId, commandId);
      if (updated.changes !== 1) throw Object.assign(new Error('队列消息已开始发送，请刷新'), { statusCode: 409 });
      this.state(commandId, 'cancelled', { replacedBy: replacementId });
      this.db.prepare("UPDATE command_journal SET session_id = ?, turn_id = ?, state = 'queued', result = ?, updated_at = ? WHERE command_id = ?")
        .run(sessionId, turnId, JSON.stringify({ turnId, queued: true, replaces: commandId }), new Date().toISOString(), replacementId);
    }).immediate();
  }

  reorder(sessionId: string, commandIds: readonly string[], expectedRevision: string): void {
    this.db.transaction(() => {
      const queue = this.queue(sessionId);
      if (this.orderRevision(sessionId) !== expectedRevision) throw Object.assign(new Error('队列已变化，请刷新后调整顺序'), { statusCode: 409 });
      const movable = queue.filter(isQueueInputReorderable);
      const byId = new Map(movable.map(row => [row.commandId, row]));
      if (commandIds.length !== movable.length || new Set(commandIds).size !== commandIds.length || commandIds.some(id => !byId.has(id))) {
        throw Object.assign(new Error('需要当前所有未发送队列输入的完整顺序'), { statusCode: 409 });
      }
      // Reuse this session's existing slots. IDs, input bytes and native
      // admission references stay unchanged; temporary slots never commit.
      const update = this.db.prepare("UPDATE input_queue SET ordinal = ? WHERE command_id = ? AND session_id = ? AND state = 'queued'");
      for (const row of movable) update.run(-row.ordinal, row.commandId, sessionId);
      for (const [index, id] of commandIds.entries()) update.run(movable[index]!.ordinal, id, sessionId);
    })();
  }

  next(sessionId: string): QueuedInput | undefined {
    const rows = this.queue(sessionId);
    if (rows.some(row => ['dispatching', 'native-accepted', 'uncertain'].includes(row.state))) return undefined;
    const next = rows.find(isQueueInputReorderable);
    return next?.preparationError === undefined ? next : undefined;
  }

  preparationError(turnId: string, error: string | null): void {
    this.db.prepare("UPDATE input_queue SET preparation_error = ? WHERE turn_id = ? AND state = 'queued'").run(error, turnId);
  }

  retryPreparation(expected: QueuedInput): void {
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM input_queue WHERE command_id = ? AND session_id = ? AND state = 'queued'")
        .get(expected.commandId, expected.sessionId) as InputRow | undefined;
      const conflict = () => Object.assign(new Error('队列输入在核对期间已变化，请刷新后重试'), { statusCode: 409 });
      if (row === undefined || row.turn_id !== expected.turnId || payloadHash(JSON.parse(row.input)) !== payloadHash(expected.input)
        || (JSON.parse(row.input) as UserInput).delivery === 'steer') throw conflict();
      const command = this.get(expected.commandId);
      // Internal queued work may have no public command row. An existing row
      // must still refer to this queued admission, never a cancelled or sent one.
      if (command !== undefined && (command.sessionId !== expected.sessionId || command.turnId !== expected.turnId
        || command.state !== 'queued' || command.payloadHash === null)) throw conflict();
      if (this.db.prepare("UPDATE input_queue SET preparation_error = NULL WHERE command_id = ? AND session_id = ? AND turn_id = ? AND state = 'queued'")
        .run(expected.commandId, expected.sessionId, expected.turnId).changes !== 1) throw conflict();
      if (command !== undefined && this.db.prepare("UPDATE command_journal SET state = 'queued', result = ?, updated_at = ? WHERE command_id = ? AND session_id = ? AND turn_id = ? AND state = 'queued'")
        .run(JSON.stringify({ ok: true, value: { turnId: row.turn_id, queued: true } }), new Date().toISOString(), expected.commandId, expected.sessionId, expected.turnId).changes !== 1) throw conflict();
    }).immediate();
  }

  inputState(turnId: string, state: CommandState): void {
    this.db.transaction(() => {
      if (state === 'completed') {
        const row = this.db.prepare('SELECT request FROM interactions WHERE command_id = (SELECT command_id FROM input_queue WHERE turn_id = ?)').get(turnId) as { request: string } | undefined;
        const request = row === undefined ? undefined : JSON.parse(row.request) as { asyncReply?: unknown; resolution?: string };
        // Finishing native work cannot stand in for this answer's actual receipt.
        if (request?.asyncReply !== undefined && request.resolution !== 'native-acknowledged') state = 'uncertain';
      }
      this.db.prepare('UPDATE input_queue SET state = ? WHERE turn_id = ?').run(state, turnId);
      this.db.prepare('UPDATE command_journal SET state = ?, updated_at = ? WHERE turn_id = ?').run(state, new Date().toISOString(), turnId);
    })();
  }

  /** A late submission failure cannot replace a confirmed outcome or touch
   * a queued admission that no longer belongs to the failed dispatch. */
  settleInputFailure(turnId: string, state: 'failed' | 'uncertain'): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT command_id, state FROM input_queue WHERE turn_id = ?').get(turnId) as { command_id: string; state: CommandState } | undefined;
      if (row === undefined || !['dispatching', 'native-accepted', 'uncertain'].includes(row.state)) return false;
      const command = this.get(row.command_id);
      if (command !== undefined && ['completed', 'failed', 'cancelled'].includes(command.state)) return false;
      this.inputState(turnId, state);
      return true;
    }).immediate();
  }

  beginInput(turnId: string, targetTurnId?: string): boolean {
    return this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE input_queue SET state = 'dispatching' WHERE turn_id = ? AND state = 'queued'
        AND (json_extract(input, '$.delivery') IS NOT 'steer' OR
          (? IS NOT NULL AND COALESCE(json_extract(input, '$.expectedTurnId'), ?) = ?))`)
        .run(turnId, targetTurnId ?? null, targetTurnId ?? null, targetTurnId ?? null).changes === 1;
      if (changed) {
        this.db.prepare("UPDATE command_journal SET state = 'dispatching' WHERE turn_id = ?").run(turnId);
        this.db.prepare('INSERT OR IGNORE INTO native_input_ids (command_id, session_id, turn_id, native_request_id, target_turn_id) SELECT command_id, session_id, turn_id, ?, ? FROM input_queue WHERE turn_id = ?')
          .run(randomUUID(), targetTurnId ?? null, turnId);
      }
      return changed;
    })();
  }

  /** A successful submission response only advances its still-dispatching
   * admission. Later native outcomes and recovery own uncertainty/terminals. */
  acceptInput(turnId: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM input_queue WHERE turn_id = ?').get(turnId) as InputRow | undefined;
      if (row === undefined || row.state !== 'dispatching') return false;
      const command = this.get(row.command_id);
      if (command !== undefined && (command.state !== 'dispatching' || command.sessionId !== row.session_id || command.turnId !== turnId)) return false;
      if (this.db.prepare("UPDATE input_queue SET state = 'native-accepted' WHERE turn_id = ? AND state = 'dispatching'").run(turnId).changes !== 1) return false;
      if (command !== undefined && this.db.prepare("UPDATE command_journal SET state = 'native-accepted', updated_at = ? WHERE command_id = ? AND state = 'dispatching'")
        .run(new Date().toISOString(), row.command_id).changes !== 1) throw new Error('原生接收确认的命令状态已变化');
      return true;
    }).immediate();
  }

  nativeRequestId(turnId: string): string {
    const row = this.db.prepare('SELECT native_request_id FROM native_input_ids WHERE turn_id = ?').get(turnId) as { native_request_id: string } | undefined;
    if (!row) throw new Error('原生输入身份尚未持久化');
    return row.native_request_id;
  }
  nativeInput(sessionId: string, nativeRequestId: string): { commandId: string; turnId: string } | undefined {
    const record = this.nativeInputRecord(sessionId, nativeRequestId); return record === undefined ? undefined : { commandId: record.commandId, turnId: record.turnId };
  }

  nativeInputRecord(sessionId: string, nativeRequestId: string): { commandId: string; turnId: string; admissionTurnId: string; input: UserInput; steered: boolean } | undefined {
    const row = this.db.prepare(`SELECT n.command_id, n.turn_id, n.target_turn_id, q.input FROM native_input_ids n JOIN input_queue q ON q.turn_id = n.turn_id
      WHERE n.session_id = ? AND q.session_id = n.session_id AND n.native_request_id = ?`).get(sessionId, nativeRequestId) as { command_id: string; turn_id: string; target_turn_id: string | null; input: string } | undefined;
    return row === undefined ? undefined : { commandId: row.command_id, turnId: row.target_turn_id ?? row.turn_id, admissionTurnId: row.turn_id, input: JSON.parse(row.input) as UserInput, steered: row.target_turn_id !== null };
  }

  nativeTargetTurn(admissionTurnId: string): string | undefined {
    return (this.db.prepare('SELECT target_turn_id FROM native_input_ids WHERE turn_id = ?').get(admissionTurnId) as { target_turn_id: string | null } | undefined)?.target_turn_id ?? undefined;
  }

  confirmNativeInput(sessionId: string, nativeRequestId: string, text: string, nativeTurnId?: string): boolean {
    const record = this.nativeInputRecord(sessionId, nativeRequestId);
    if (record === undefined || !record.steered) return false;
    if (record.input.text !== text) throw new Error('原生介入输入身份相同但正文不同');
    if (nativeTurnId !== undefined) {
      const target = this.db.prepare('SELECT turn_id FROM native_turns WHERE session_id = ? AND native_turn_id = ?').get(sessionId, nativeTurnId) as { turn_id: string } | undefined;
      if (target?.turn_id !== record.turnId) throw new Error('原生介入回声不属于服务端绑定的目标轮次');
    }
    this.inputState(record.admissionTurnId, 'completed'); return true;
  }

  settleNativeInputs(sessionId: string, turnId: string, state: 'completed' | 'failed', confirmedNativeIds: readonly string[]): void {
    for (const row of this.db.prepare(`SELECT q.turn_id, n.native_request_id FROM input_queue q JOIN native_input_ids n ON n.turn_id = q.turn_id
      WHERE n.session_id = ? AND n.target_turn_id = ? AND q.state IN ('uncertain', 'dispatching', 'native-accepted')`).all(sessionId, turnId) as { turn_id: string; native_request_id: string }[]) if (confirmedNativeIds.includes(row.native_request_id)) this.inputState(row.turn_id, state);
  }

  cancel(sessionId: string, commandId: string): void {
    const row = this.queue(sessionId).find(row => row.commandId === commandId);
    if (row === undefined) throw Object.assign(new Error('队列输入不存在'), { statusCode: 404 });
    if (row.state !== 'queued') throw Object.assign(new Error('原生接收状态待核对，不能取消为未执行'), { statusCode: 409 });
    this.db.transaction(() => {
      if (this.db.prepare("UPDATE input_queue SET state = 'cancelled' WHERE turn_id = ? AND state = 'queued'").run(row.turnId).changes !== 1) throw Object.assign(new Error('队列状态已变化'), { statusCode: 409 });
      this.db.prepare("UPDATE command_journal SET state = 'cancelled', updated_at = ? WHERE turn_id = ?").run(new Date().toISOString(), row.turnId);
    })();
  }

  recover(sessionIds?: string[]): void {
    this.db.transaction(() => {
      recoverSessionlessExecutions(this.db);
      // Older versions could stop after enqueue and before binding a steer.
      // Keep the original target and receipt for explicit reconciliation.
      const scope = sessionIds === undefined ? '' : 'session_id = ? AND ';
      const inputs = this.db.prepare(`UPDATE input_queue SET state = 'uncertain' WHERE ${scope}
        (state IN ('dispatching', 'native-accepted') OR (state = 'queued' AND json_extract(input, '$.delivery') = 'steer'))`);
      const commands = this.db.prepare(`UPDATE command_journal SET state = 'uncertain' WHERE ${scope}
        ((state IN ('dispatching', 'native-accepted') AND NOT (op = 'create-session' AND session_id IS NULL AND state = 'dispatching'))
          OR (state = 'queued' AND EXISTS (SELECT 1 FROM input_queue q WHERE q.command_id = command_journal.command_id
            AND q.session_id = command_journal.session_id AND q.turn_id = command_journal.turn_id AND q.state = 'uncertain'
            AND json_extract(q.input, '$.delivery') = 'steer')))`);
      if (sessionIds === undefined) {
        inputs.run(); commands.run();
      } else {
        for (const id of sessionIds) { inputs.run(id); commands.run(id); }
      }
    }).immediate();
  }

  /** Opt-in receipt retention. Keep native request mappings and input history
   * intact, including parent commands still needed by an unsettled steer. */
  pruneTerminal(olderThanDays = 7): number {
    if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 1) throw new RangeError('命令保留天数必须为正整数');
    const now = Date.now();
    const cutoff = new Date(now - olderThanDays * 86_400_000).toISOString();
    return this.db.transaction(() => {
      const expired = this.db.prepare(`DELETE FROM command_journal AS c
        WHERE c.state IN ('completed','failed','cancelled') AND julianday(c.updated_at) < julianday(?) AND c.payload_hash IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM input_queue q WHERE (q.command_id = c.command_id OR q.turn_id = c.turn_id)
            AND q.state NOT IN ('completed','failed','cancelled'))
          AND NOT EXISTS (SELECT 1 FROM input_queue q LEFT JOIN native_input_ids n ON n.command_id = q.command_id
            WHERE q.session_id = c.session_id AND q.state NOT IN ('completed','failed','cancelled')
              AND (n.target_turn_id = c.turn_id OR json_extract(q.input, '$.expectedTurnId') = c.turn_id))
          AND NOT EXISTS (SELECT 1 FROM interactions i WHERE i.session_id = c.session_id AND i.command_id = c.command_id
            AND i.state NOT IN ('resolved','cancelled'))
          AND NOT EXISTS (SELECT 1 FROM native_actions a WHERE a.command_id = c.command_id AND a.state IN ('dispatching','submitted','uncertain'))
          AND NOT EXISTS (SELECT 1 FROM native_owners o WHERE o.session_id = c.session_id AND o.state IN ('closing','uncertain'))
          AND NOT EXISTS (SELECT 1 FROM native_reconciliations r WHERE r.session_id = c.session_id AND r.applied = 0 AND r.observed_at >= ?)
        RETURNING command_id`).all(cutoff, new Date(now - 60_000).toISOString()) as { command_id: string }[];
      const removeExecutor = this.db.prepare('DELETE FROM app_settings WHERE key = ?');
      for (const row of expired) removeExecutor.run(`command-execution:${row.command_id}`);
      return expired.length;
    }).immediate();
  }
}
