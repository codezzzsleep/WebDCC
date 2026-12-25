import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { EventData, NativeObservation, ReconciliationView, StoredEvent } from '@webdcc/protocol';
import { isValidEventData, resolveAnswer } from '@webdcc/protocol';
import type { Db } from './db.js';
import type { Store } from './store.js';
import { payloadHash } from './command-journal.js';
import { processState } from './process-identity.js';

const conflict = (message: string): Error => Object.assign(new Error(message), { statusCode: 409 });
interface Saved { view: ReconciliationView; fingerprint: string }
interface Row { data: string; applied: number }
type ObservedTurn = NativeObservation['turns'][number];

// Preserve the first-row lookup used for replay. Assessment counts every
// observation row separately, even when two rows have the same native ID.
function firstTurns(observation: NativeObservation): Map<string, ObservedTurn> {
  const turns = new Map<string, ObservedTurn>();
  for (const turn of observation.turns) if (!turns.has(turn.nativeTurnId)) turns.set(turn.nativeTurnId, turn);
  return turns;
}

/** A read-only native observation is reviewable evidence, not permission to
 * resend missing inputs. Applying it only closes explicitly identified turns. */
export class NativeReconciliationStore {
  constructor(private readonly db: Db, private readonly store: Store) {}
  private safe(observation: NativeObservation): NativeObservation {
    return { ...observation, notes: observation.notes.map(note => String(this.store.nativeEvents.diagnosticValue(note))),
      turns: observation.turns.map(turn => ({ ...turn, items: turn.items.map(item => {
        const data = this.store.nativeEvents.diagnosticValue(item.data);
        return { ...item, native: this.store.nativeEvents.diagnosticValue(item.native),
          ...(isValidEventData(item.kind, data) ? { data: data as typeof item.data } : { kind: 'internal' as const, data: { nativeType: 'sensitive-or-unmapped-native-item' } }) };
      }) })) };
  }
  private fingerprint(sessionId: string): string {
    const session = this.store.getSession(sessionId);
    return payloadHash({ session, owner: this.store.nativeOwners.get(sessionId),
      process: this.store.nativeOwners.managedProcess(sessionId), queue: this.store.journal.queue(sessionId),
      interactions: this.db.prepare('SELECT * FROM interactions WHERE session_id = ? ORDER BY kind, id').all(sessionId) });
  }
  /** ACP cannot recover the result of a disconnected prompt. Only offer a
   * separate follow-up after verifying the original local writer and request.
   * This is independent of native outcome reconciliation. */
  continuation(sessionId: string, profile: string) {
    const session = this.store.getSession(sessionId);
    if (session?.agent !== 'antigravity' || session.archived || !session.nativeId || session.status !== 'error') return;
    const owner = this.store.nativeOwners.get(sessionId);
    if (!owner || !['released', 'uncertain'].includes(owner.state) || owner.agent !== session.agent
      || owner.hostId !== this.store.nativeOwners.hostId || owner.nativeId !== session.nativeId || !owner.activeNativeTurnId) return;
    const writer = this.store.nativeOwners.managedProcess(sessionId);
    if (!writer?.nativeVersion || !writer.profilePath || resolve(writer.profilePath) !== resolve(profile) || processState(writer) !== 'exited') return;
    if (this.store.nativeActions.unsettledProviderSwitch(sessionId) || this.store.nativeActions.unsettledHistoryReplacement(sessionId)
      || this.db.prepare("SELECT 1 FROM interactions WHERE session_id = ? AND state NOT IN ('resolved','cancelled') LIMIT 1").get(sessionId)) return;
    const queue = this.store.journal.queue(sessionId);
    const row = queue[0];
    if (queue.length !== 1 || row?.state !== 'uncertain' || row.input.delivery === 'steer') return;
    const native = this.store.journal.nativeInputRecord(sessionId, owner.activeNativeTurnId);
    const command = this.store.journal.get(row.commandId);
    if (!native || native.steered || native.turnId !== row.turnId || native.commandId !== row.commandId
      || command?.op !== 'send' || command.sessionId !== sessionId || command.state !== 'uncertain' || command.turnId !== row.turnId
      || this.store.nativeHistory.turn(sessionId, owner.activeNativeTurnId) !== row.turnId
      || this.store.legacyRecoveryBoundary(sessionId)?.started.turnId !== row.turnId) return;
    return { revision: this.fingerprint(sessionId), turnId: row.turnId };
  }

  continueAfterLoss(sessionId: string, profile: string, revision: string) {
    return this.db.transaction(() => {
      const preview = this.continuation(sessionId, profile);
      if (!preview || preview.revision !== revision) throw conflict('执行状态或队列已变化，请重新核对后继续。');
      const { turnId } = preview;
      const owner = this.store.nativeOwners.get(sessionId)!;
      this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run('continued-turn:' + turnId, sessionId);
      if (this.store.legacyRecoveryBoundary(sessionId)) throw conflict('还有其他未核对的轮次，暂时无法继续。');
      this.store.nativeOwners.reconcileRelease(sessionId, owner.ownerId, owner.generation);
      const event = this.store.appendEvent({ sessionId, turnId, itemKey: 'continued-turn-' + turnId, kind: 'notice',
        data: { level: 'info', nativeType: 'continued-after-loss', text: '已允许继续此会话。上轮结果仍未知，原输入未重发。' } });
      const patch = { status: 'idle' as const, queueRevision: Date.now() };
      const { feedSeq } = this.store.updateSessionAndFeed(sessionId, patch, patch);
      return { event, feedSeq, patch };
    }).immediate();
  }
  get(sessionId: string, revision?: string): ReconciliationView | null {
    const row = revision === undefined
      ? this.db.prepare('SELECT data, applied FROM native_reconciliations WHERE session_id = ? ORDER BY rowid DESC LIMIT 1').get(sessionId) as Row | undefined
      : this.db.prepare('SELECT data, applied FROM native_reconciliations WHERE session_id = ? AND revision = ?').get(sessionId, revision) as Row | undefined;
    if (row === undefined) return null;
    const saved = JSON.parse(row.data) as Saved;
    const view = { ...saved.view, applied: row.applied === 1 };
    if (view.applied) view.canApply = false;
    if (!view.applied && (Date.now() - Date.parse(view.observedAt) > 60_000 || saved.fingerprint !== this.fingerprint(sessionId))) {
      view.canApply = false; view.reasons = [...view.reasons, '会话状态或核对时效已变化，请重新读取原生状态。'];
    }
    return view;
  }
  private assess(sessionId: string, observation: NativeObservation, eventsByTurn?: Map<string, StoredEvent[]>): ReconciliationView {
    const session = this.store.getSession(sessionId);
    if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    const owner = this.store.nativeOwners.get(sessionId);
    const reasons: string[] = [];
    const writer = processState(this.store.nativeOwners.managedProcess(sessionId));
    const process = this.store.nativeOwners.managedProcess(sessionId);
    const profile = process?.profilePath;
    if (!process?.nativeVersion || process.nativeVersion !== observation.version) reasons.push('原生版本身份缺失或与观察版本不一致。');
    if (!profile || !observation.profilePath || resolve(profile) !== resolve(observation.profilePath)) reasons.push('原生配置目录身份缺失或已变化。');
    if (owner === undefined || !['uncertain', 'released'].includes(owner.state)) reasons.push('托管实例仍持有会话或缺少可核对的运行身份。');
    if (writer !== 'exited') reasons.push(writer === 'running' ? '原来的托管进程仍在运行。' : '无法证明原来的托管进程已经退出。');
    if (observation.releasePolicy !== 'managed-process') reasons.push('此原生连接需要专用仲裁对账，当前不能释放。');
    if (observation.nativeId !== session.nativeId || observation.agent !== session.agent) reasons.push('原生观察身份与此会话不一致。');
    const workspace = this.store.getWorkspace(session.workspaceId);
    if (observation.cwd === null || workspace === undefined || resolve(observation.cwd) !== resolve(workspace.path)) reasons.push('原生工作区身份未确认或已变化。');
    if (observation.state === 'running' || observation.turns.some(turn => turn.status === 'inProgress')) reasons.push('原生记录仍包含运行中的工作。');
    const startedTurns = new Set<string>();
    const completedTurns = new Set<string>();
    const questions = new Map<string, StoredEvent>();
    const approvals = new Map<string, StoredEvent>();
    for (const event of this.store.allEvents(sessionId)) {
      if (event.kind === 'question') questions.set((event.data as EventData['question']).questionId, event);
      if (event.kind === 'approval.request') approvals.set((event.data as EventData['approval.request']).approvalId, event);
      if (event.turnId === null) continue;
      if (event.kind === 'turn.started') startedTurns.add(event.turnId);
      if (event.kind === 'turn.completed') completedTurns.add(event.turnId);
      if (eventsByTurn !== undefined) {
        const events = eventsByTurn.get(event.turnId);
        if (events === undefined) eventsByTurn.set(event.turnId, [event]);
        else events.push(event);
      }
    }
    const unfinished = new Set<string>();
    for (const turnId of startedTurns) if (!completedTurns.has(turnId)) unfinished.add(turnId);
    const queue = this.store.journal.queue(sessionId);
    for (const row of queue) if (row.state === 'uncertain') unfinished.add(this.store.journal.nativeTargetTurn(row.turnId) ?? row.turnId);

    const nativeTurnBindings = new Map<string, string | undefined>();
    const commandTurns = new Map<string, string | undefined>();
    const matches = new Map<string, ObservedTurn | null>();
    const requestCounts = new Map<string, Map<string, number>>();
    for (const turn of observation.turns) {
      if (!nativeTurnBindings.has(turn.nativeTurnId)) nativeTurnBindings.set(turn.nativeTurnId, this.store.nativeHistory.turn(sessionId, turn.nativeTurnId));
      const mapped = nativeTurnBindings.get(turn.nativeTurnId);
      const targets = new Set<string>();
      if (mapped !== undefined && unfinished.has(mapped)) targets.add(mapped);
      const counts = requestCounts.get(turn.nativeTurnId) ?? new Map<string, number>();
      requestCounts.set(turn.nativeTurnId, counts);
      // Several sources may identify the same target within one row. Only
      // distinct rows can make a turn or steer receipt ambiguous.
      for (const id of new Set(turn.clientCommandIds)) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        if (targets.size === unfinished.size) continue;
        if (!commandTurns.has(id)) {
          const native = this.store.journal.nativeInput(sessionId, id);
          if (native !== undefined) commandTurns.set(id, native.turnId);
          else {
            const command = this.store.journal.get(id);
            commandTurns.set(id, command?.sessionId === sessionId ? command.turnId ?? undefined : undefined);
          }
        }
        const target = commandTurns.get(id);
        if (target !== undefined && unfinished.has(target)) targets.add(target);
      }
      for (const target of targets) matches.set(target, matches.has(target) ? null : turn);
    }
    const outcomes: ReconciliationView['outcomes'] = [];
    const outcomeByTurn = new Map<string, string>();
    const usedNativeTurns = new Set<string>();
    for (const turnId of unfinished) {
      const turn = matches.get(turnId);
      if (turn == null) { reasons.push(`轮次 ${turnId} 没有唯一的原生身份和终态证据。`); continue; }
      const mapped = nativeTurnBindings.get(turn.nativeTurnId);
      if (mapped !== undefined && mapped !== turnId || usedNativeTurns.has(turn.nativeTurnId)) { reasons.push('原生与 Web 轮次映射存在冲突。'); continue; }
      if (turn.status === 'inProgress' || !turn.itemsComplete || turn.completedAt === null || !Number.isFinite(Date.parse(turn.completedAt))) { reasons.push(`原生轮次 ${turn.nativeTurnId} 的终态或内容尚未完整读取。`); continue; }
      outcomes.push({ turnId, nativeTurnId: turn.nativeTurnId, status: turn.status });
      outcomeByTurn.set(turnId, turn.nativeTurnId);
      usedNativeTurns.add(turn.nativeTurnId);
    }
    for (const row of queue) {
      const target = this.store.journal.nativeTargetTurn(row.turnId);
      if (target === undefined || !['uncertain', 'dispatching', 'native-accepted'].includes(row.state)) continue;
      const requestId = this.store.journal.nativeRequestId(row.turnId);
      const nativeTurnId = outcomeByTurn.get(target);
      if (nativeTurnId === undefined || requestCounts.get(nativeTurnId)?.get(requestId) !== 1) reasons.push(`介入输入 ${row.commandId} 缺少目标原生轮次中的真实接收身份，不能仅凭父轮次终态确认。`);
    }
    // A response outcome is still unknown if its request cannot be associated
    // with one of the terminal turns. Never silently unlock such a response.
    for (const row of this.db.prepare("SELECT kind, id FROM interactions WHERE session_id = ? AND state NOT IN ('resolved','cancelled')").all(sessionId) as { kind: string; id: string }[]) {
      const event = (row.kind === 'answer' ? questions : approvals).get(row.id);
      if (event?.kind === 'question' && (event.data as EventData['question']).asyncReply !== undefined) continue;
      if (event?.turnId == null || !outcomeByTurn.has(event.turnId)) reasons.push(`交互 ${row.id} 缺少已结束原生轮次的关联证据。`);
    }
    return { revision: randomUUID(), sessionId, generation: owner?.generation ?? null, observedAt: new Date().toISOString(), observation,
      writer, canApply: reasons.length === 0, reasons, applied: false, outcomes };
  }
  capture(sessionId: string, observation: NativeObservation): ReconciliationView {
    const safe = this.safe(observation);
    if (Buffer.byteLength(JSON.stringify(safe)) > 2 * 1024 * 1024) throw Object.assign(new Error('核对记录超过2 MiB，请缩小历史窗口'), { statusCode: 413 });
    const view = this.assess(sessionId, safe);
    this.db.prepare('INSERT INTO native_reconciliations (revision, session_id, generation, owner_id, native_id, observed_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(view.revision, sessionId, view.generation, this.store.nativeOwners.get(sessionId)?.ownerId ?? null, observation.nativeId, view.observedAt,
        JSON.stringify({ view, fingerprint: this.fingerprint(sessionId) } satisfies Saved));
    this.db.prepare('DELETE FROM native_reconciliations WHERE session_id = ? AND rowid NOT IN (SELECT rowid FROM native_reconciliations WHERE session_id = ? ORDER BY rowid DESC LIMIT 20)').run(sessionId, sessionId);
    return view;
  }
  apply(sessionId: string, revision: string, fresh: NativeObservation): { view: ReconciliationView; events: StoredEvent[]; feedSeq: number } {
    fresh = this.safe(fresh);
    return this.db.transaction(() => {
      const previous = this.get(sessionId, revision);
      if (previous === null || previous.applied || !previous.canApply) throw conflict('核对记录已过期、已应用或不可恢复，请重新核对');
      const eventsByTurn = new Map<string, StoredEvent[]>();
      const current = this.assess(sessionId, fresh, eventsByTurn);
      if (!current.canApply || payloadHash(current.outcomes) !== payloadHash(previous.outcomes)) throw conflict('原生状态已变化或仍未确认，请重新核对');
      const freshTurns = firstTurns(fresh);
      const targetTurns = (turns: Map<string, ObservedTurn>) => current.outcomes.map(outcome => turns.get(outcome.nativeTurnId));
      if (payloadHash(targetTurns(freshTurns)) !== payloadHash(targetTurns(firstTurns(previous.observation)))) throw conflict('原生轮次内容已变化，请重新核对');
      const events: StoredEvent[] = [];
      for (const outcome of current.outcomes) {
        this.store.nativeHistory.bind(sessionId, outcome.nativeTurnId, outcome.turnId);
        const turn = freshTurns.get(outcome.nativeTurnId)!;
        const existing = eventsByTurn.get(outcome.turnId) ?? [];
        // Deduplication and interaction closure use the pre-apply snapshot.
        // Answer selection must also see the newly stored, redacted rows.
        const projected = existing.slice();
        const append = (value: Parameters<Store['appendEvent']>[0]): void => {
          const stored = this.store.appendEvent(value);
          events.push(stored);
          projected.push(stored);
        };
        const base = { sessionId, turnId: outcome.turnId, at: turn.completedAt!, native: { source: 'native-reconciliation', revision, nativeTurnId: turn.nativeTurnId } };
        const candidates = new Set(turn.items.filter(item => item.kind !== 'user.message').map(item => item.itemKey));
        const hashesByKey = new Map<string, Set<string>>();
        for (const event of existing) {
          if (!candidates.has(event.itemKey)) continue;
          const hashes = hashesByKey.get(event.itemKey) ?? new Set<string>();
          hashes.add(payloadHash(event.data));
          hashesByKey.set(event.itemKey, hashes);
        }
        for (const item of turn.items) {
          if (item.kind === 'user.message') continue;
          if (hashesByKey.get(item.itemKey)?.has(payloadHash(item.data))) continue;
          append({ ...base, itemKey: item.itemKey, kind: item.kind, data: item.data, native: this.store.nativeEvents.diagnosticValue(item.native) });
        }
        const questions = new Map(existing.filter(event => event.kind === 'question').map(event => [(event.data as EventData['question']).questionId, event]));
        for (const event of questions.values()) {
          const data = event.data as EventData['question'];
          if (data.status === 'answered' || data.status === 'skipped' || data.asyncReply !== undefined) continue;
          const { submission: _submission, ...question } = data; void _submission;
          append({ ...base, itemKey: event.itemKey, kind: 'question', data: { ...question, status: 'skipped', resolution: 'outcome-unknown' } });
        }
        for (const event of existing.filter(event => event.kind === 'approval.request')) {
          const data = event.data as EventData['approval.request'];
          if (this.store.interactions.get(sessionId, 'approve', data.approvalId)?.state === 'resolved') continue;
          append({ ...base, itemKey: `reconciled-approval-${data.approvalId}`, kind: 'approval.resolved', data: { approvalId: data.approvalId, optionId: 'outcome-unknown', by: 'system' } });
        }
        const startedAt = turn.startedAt ?? projected.find(event => event.kind === 'turn.started')?.at ?? turn.completedAt!;
        append({ ...base, itemKey: `reconciled-turn-${outcome.turnId}`, kind: 'turn.completed', data: { status: outcome.status,
          durationMs: Math.max(0, Date.parse(turn.completedAt!) - Date.parse(startedAt)), answerItemKeys: resolveAnswer(projected).map(event => event.itemKey),
          reason: '原生历史已确认终态；交互答案是否被接收未作推断。' } });
        this.store.journal.inputState(outcome.turnId, outcome.status === 'completed' ? 'completed' : 'failed');
        this.store.journal.settleNativeInputs(sessionId, outcome.turnId, outcome.status === 'completed' ? 'completed' : 'failed', turn.clientCommandIds);
      }
      const owner = this.store.nativeOwners.get(sessionId)!;
      this.store.nativeOwners.reconcileRelease(sessionId, owner.ownerId, owner.generation);
      const { feedSeq } = this.store.updateSessionAndFeed(sessionId, { status: 'idle' }, { status: 'idle', queueRevision: Date.now() });
      this.db.prepare('UPDATE native_reconciliations SET applied = 1 WHERE revision = ?').run(revision);
      return { view: { ...previous, applied: true, canApply: false }, events, feedSeq };
    })();
  }
}
