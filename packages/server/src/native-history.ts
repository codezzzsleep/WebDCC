import { isDeepStrictEqual } from 'node:util';
import type { EventData, NativeHistoryRecord, NativeHistoryReplacement, StoredEvent } from '@webdcc/protocol';
import { findUserEcho, resolveAnswer, ulid } from '@webdcc/protocol';
import type { Db } from './db.js';
import type { Store } from './store.js';
import { NativeHistoryStages } from './native-history-stages.js';

const itemIdentity = (turnId: string | null | undefined, itemKey: string, kind: string): string => JSON.stringify([turnId ?? null, itemKey, kind]);

/** Durable identity and projection for recovered native records. Historical
 * turn ends never enter the live manager's turn-assignment heuristic. */
export class NativeHistoryStore {
  private readonly stages: NativeHistoryStages;
  constructor(private readonly db: Db, private readonly store: Store) { this.stages = new NativeHistoryStages(db); }

  turn(sessionId: string, nativeTurnId: string): string | undefined {
    return (this.db.prepare('SELECT turn_id FROM native_turns WHERE session_id = ? AND native_turn_id = ?').get(sessionId, nativeTurnId) as { turn_id: string } | undefined)?.turn_id;
  }

  bind(sessionId: string, nativeTurnId: string, turnId: string): void {
    const previous = this.turn(sessionId, nativeTurnId);
    if (previous !== undefined && previous !== turnId) throw new Error('原生轮次已关联不同的 Web 轮次');
    this.db.prepare('INSERT OR IGNORE INTO native_turns (session_id, native_turn_id, turn_id) VALUES (?, ?, ?)').run(sessionId, nativeTurnId, turnId);
  }

  assertReplaceable(sessionId: string): void {
    const session = this.store.getSession(sessionId);
    const excluded = new Set(session?.historyProjection?.excludedTurnIds ?? []);
    const mapped = new Set((this.db.prepare('SELECT turn_id FROM native_turns WHERE session_id = ?').all(sessionId) as { turn_id: string }[]).map(row => row.turn_id));
    // Store.appendEvent persists session-level events (including revert notices) with an empty turn_id.
    const local = this.db.prepare("SELECT DISTINCT turn_id FROM events WHERE session_id = ? AND turn_id IS NOT NULL AND turn_id <> ''").all(sessionId) as { turn_id: string }[];
    if (local.some(row => !excluded.has(row.turn_id) && !mapped.has(row.turn_id))) throw Object.assign(new Error('已有 Web 轮次缺少原生身份映射，暂不能安全替换历史'), { code: 'native-control-rejected', statusCode: 409 });
  }

  replace(sessionId: string, replacementId: string, value: NativeHistoryReplacement) {
    return this.db.transaction(() => {
      const session = this.store.getSession(sessionId);
      if (session?.agent !== 'codex' || session.nativeId !== value.nativeId) throw new Error('原生历史替换不属于当前会话');
      try { this.assertReplaceable(sessionId); } catch (failure) { throw Object.assign(new Error('原生回退已返回，但本地历史身份不足以发布投影', { cause: failure }), { code: 'uncertain' }); }
      const kept = new Set(value.records.map(record => record.nativeTurnId));
      const removed = new Set(value.removedNativeTurnIds);
      if (!removed.has(value.beforeTurnId) || [...removed].some(id => kept.has(id)) || value.records.some(record => !record.nativeTurnId)) throw new Error('回退历史包含已删除的目标轮次');
      const mappings = this.db.prepare('SELECT native_turn_id, turn_id FROM native_turns WHERE session_id = ?').all(sessionId) as { native_turn_id: string; turn_id: string }[];
      const excluded = new Set(session.historyProjection?.excludedTurnIds ?? []);
      for (const mapping of mappings) if (removed.has(mapping.native_turn_id)) excluded.add(mapping.turn_id);
      // Retain original raw rows before reusing Codex's index-based history
      // sequence in the replacement prefix. Public events are never deleted.
      this.db.prepare(`INSERT INTO native_history_archives (session_id, replacement_id, native_id, native_seq, at, native)
        SELECT session_id, ?, native_id, native_seq, at, native FROM native_history_records WHERE session_id = ? AND native_id = ?`)
        .run(replacementId, sessionId, value.nativeId);
      this.db.prepare('DELETE FROM native_history_records WHERE session_id = ? AND native_id = ?').run(sessionId, value.nativeId);
      const events = this.import(sessionId, value.nativeId, value.records);
      const historyProjection = { revision: (session.historyProjection?.revision ?? 0) + 1, excludedTurnIds: [...excluded] };
      this.db.prepare('UPDATE sessions SET history_projection = ? WHERE id = ?').run(JSON.stringify(historyProjection), sessionId);
      const notice = this.store.appendEvent({ sessionId, turnId: null, itemKey: `native-history-revert:${replacementId}`, kind: 'notice',
        data: { level: 'info', text: '原生对话已回退；本地文件与外部操作未回滚。被移除的轮次保留为历史记录。', nativeType: 'thread/revert' } });
      const patch = { historyProjection }; const feedSeq = this.store.appendFeed(sessionId, patch);
      return { events: [...events, notice], patch, feedSeq, excludedTurns: historyProjection.excludedTurnIds.length };
    }).immediate();
  }

  import(sessionId: string, nativeId: string, records: NativeHistoryRecord[]): StoredEvent[] {
    return this.db.transaction(() => {
      const session = this.store.getSession(sessionId);
      if (session === undefined || session.nativeId !== undefined && session.nativeId !== nativeId) throw new Error('原生历史不属于当前会话');
      const eventsByTurn = new Map<string | null, StoredEvent[]>();
      const startedTurns = new Map<string | null, StoredEvent>();
      const completedTurns = new Set<string | null>();
      const itemsByIdentity = new Map<string, StoredEvent>();
      const inputEchoesByCommand = new Map<string, StoredEvent>();
      const indexEvent = (event: StoredEvent): void => {
        const events = eventsByTurn.get(event.turnId);
        if (events === undefined) eventsByTurn.set(event.turnId, [event]);
        else events.push(event);
        if (event.kind === 'turn.started' && !startedTurns.has(event.turnId)) startedTurns.set(event.turnId, event);
        if (event.kind === 'turn.completed') completedTurns.add(event.turnId);
        itemsByIdentity.set(itemIdentity(event.turnId, event.itemKey, event.kind), event);
        if (event.kind === 'user.message') {
          const commandId = (event.data as EventData['user.message']).clientCommandId;
          if (commandId !== undefined && !inputEchoesByCommand.has(commandId)) inputEchoesByCommand.set(commandId, event);
        }
      };
      for (const event of this.store.allEvents(sessionId)) indexEvent(event);
      const nativeTurnBindings = new Map<string, string>();
      for (const row of this.db.prepare('SELECT native_turn_id, turn_id FROM native_turns WHERE session_id = ?')
        .all(sessionId) as { native_turn_id: string; turn_id: string }[]) nativeTurnBindings.set(row.native_turn_id, row.turn_id);
      const bind = (nativeTurnId: string, turnId: string): void => {
        if (nativeTurnBindings.get(nativeTurnId) === turnId) return;
        this.bind(sessionId, nativeTurnId, turnId);
        nativeTurnBindings.set(nativeTurnId, turnId);
      };
      const findIndexedUserEcho = (commandId: string, text: string, admittedText?: string): StoredEvent | undefined => {
        // Keep the first local prewrite and validate admitted text even when no prewrite exists.
        const local = inputEchoesByCommand.get(commandId);
        return findUserEcho(local === undefined ? [] : [local], { text, clientCommandId: commandId }, admittedText);
      };
      const echoes = new Set<string>();
      let admittedTurn: string | undefined;
      for (const record of records) {
        for (const input of record.admittedInputs ?? []) {
          const identity = this.store.journal.nativeInputRecord(sessionId, input.nativeRequestId);
          const commandId = identity?.commandId ?? input.nativeRequestId;
          const local = findIndexedUserEcho(commandId, input.text, identity?.input.text);
          // A server-pinned steer input belongs to an already active turn. It
          // must never seed the next native turn-start in an imported page.
          if (identity?.steered) {
            admittedTurn = undefined;
            if (record.nativeTurnId !== undefined && nativeTurnBindings.get(record.nativeTurnId) !== identity.turnId) throw new Error('原生介入身份不属于已绑定的目标轮次');
          } else if (identity !== undefined || local?.turnId != null) admittedTurn = identity?.turnId ?? local!.turnId!;
        }
        if (record.nativeTurnId !== undefined && record.events.some(event => event.type === 'turn.start') && admittedTurn !== undefined) {
          bind(record.nativeTurnId, admittedTurn);
          admittedTurn = undefined;
        }
      }
      // Native user-message request identities join local prewrites before
      // any recovered turn starts are assigned a public identity.
      const completed = new Set<string>();
      for (const record of records) for (const event of record.events) {
        if (event.type !== 'item.complete') continue;
        const key = itemIdentity(record.nativeTurnId, event.itemKey, event.kind);
        completed.add(key);
        if (event.kind !== 'user.message') continue;
        const data = event.data as EventData['user.message'];
        if (data.clientCommandId === undefined) continue;
        const identity = this.store.journal.nativeInputRecord(sessionId, data.clientCommandId);
        const commandId = identity?.commandId ?? data.clientCommandId;
        const local = findIndexedUserEcho(commandId, data.text, identity?.input.text);
        if (local === undefined || local.turnId === null) continue;
        this.store.journal.confirmNativeInput(sessionId, data.clientCommandId, data.text, record.nativeTurnId);
        if (record.nativeTurnId !== undefined) bind(record.nativeTurnId, identity?.turnId ?? local.turnId);
        echoes.add(key);
      }
      const emitted: StoredEvent[] = [];
      const append = (input: Parameters<Store['appendEvent']>[0]): StoredEvent => { const stored = this.store.appendEvent(input); emitted.push(stored); indexEvent(stored); return stored; };
      for (const record of records) {
        if (!Number.isSafeInteger(record.nativeSeq) || record.nativeSeq < 0 || !Number.isFinite(Date.parse(record.at))) throw new Error('原生历史记录水位或时间无效');
        const native = JSON.stringify(record.native);
        const previous = this.db.prepare('SELECT native FROM native_history_records WHERE session_id = ? AND native_id = ? AND native_seq = ?').get(sessionId, nativeId, record.nativeSeq) as { native: string } | undefined;
        if (previous !== undefined) {
          let same = previous.native === native;
          if (!same) {
            // Compare serialized JSON values without changing retained raw
            // bytes. Malformed saved evidence cannot certify a duplicate.
            try { same = isDeepStrictEqual(JSON.parse(previous.native), JSON.parse(native)); }
            catch { /* Preserve the existing explicit collision below. */ }
          }
          if (!same) throw new Error('同一原生历史身份内容发生冲突');
          continue;
        }
        this.db.prepare('INSERT INTO native_history_records (session_id, native_id, native_seq, at, native) VALUES (?, ?, ?, ?, ?)').run(sessionId, nativeId, record.nativeSeq, record.at, native);
        let turnId: string | null = null;
        if (record.nativeTurnId !== undefined) {
          turnId = nativeTurnBindings.get(record.nativeTurnId) ?? ulid();
          bind(record.nativeTurnId, turnId);
        }
        const base = { sessionId, turnId, at: record.at, native: record.native, nativeSeq: record.nativeSeq };
        for (const event of record.events) {
          if (event.type === 'turn.start') {
            if (!startedTurns.has(turnId)) append({ ...base, itemKey: `native-turn-start-${record.nativeSeq}`, kind: 'turn.started', data: {} });
          } else if (event.type === 'turn.end') {
            if (completedTurns.has(turnId)) continue;
            const turnEvents = eventsByTurn.get(turnId) ?? [];
            const start = startedTurns.get(turnId);
            append({ ...base, itemKey: `native-turn-end-${record.nativeSeq}`, kind: 'turn.completed', data: { status: event.status, durationMs: start === undefined ? 0 : Math.max(0, Date.parse(record.at) - Date.parse(start.at)), answerItemKeys: resolveAnswer(turnEvents).map(item => item.itemKey), ...(event.usage === undefined ? {} : { usage: event.usage }) } });
          } else if (event.type === 'item.complete' || event.type === 'item.start') {
            const identity = itemIdentity(record.nativeTurnId, event.itemKey, event.kind);
            if (echoes.has(identity) || event.type === 'item.start' && completed.has(identity)) continue;
            if (event.kind === 'question') {
              const question = event.data as EventData['question'];
              const state = this.store.interactions.get(sessionId, 'answer', question.questionId)?.state;
              if (question.asyncReply !== undefined && question.status !== 'answered' && question.status !== 'skipped' && (state === 'resolved' || state === 'cancelled')) continue;
            }
            // CLI roundtrips also recover items already observed live. Their
            // identity is the native turn + item, independent of history seq.
            // The full recovered source remains in native_history_records.
            const scope = { sessionId, nativeId, nativeTurnId: record.nativeTurnId, itemKey: event.itemKey, kind: event.kind };
            const current = itemsByIdentity.get(itemIdentity(turnId, event.itemKey, event.kind));
            if (current !== undefined && (event.type !== 'item.complete' || !this.stages.canComplete(scope, record.nativeSeq, current))) continue;
            const stored = append({ ...base, itemKey: event.itemKey, kind: event.kind, data: event.data as EventData[typeof event.kind] });
            if (event.type === 'item.start') this.stages.start(scope, record.nativeSeq, stored.seq);
            else this.stages.complete(scope);
          }
        }
        if (record.events.length === 0) append({ ...base, itemKey: `native-record-${record.nativeSeq}`, kind: 'internal', data: { nativeType: String((record.native as { type?: unknown })?.type ?? 'native') } });
      }
      return emitted;
    })();
  }
}
