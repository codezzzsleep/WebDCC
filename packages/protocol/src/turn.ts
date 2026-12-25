import type { EventData, EventKind, StoredEvent, UsageData } from './events.js';
import { isBlockingQuestion } from './events.js';
import { failedFileOperation, nativeOperationDeclined, nativeFileChanges } from './file-operation.js';
import type { InputContent } from './input.js';
import { claudeOutputOrigin } from './claude-tasks.js';
import { codexReviewItem } from './codex-review.js';
import { nativePlanText } from './plans.js';
import { claudeStructuredOutputs, type ClaudeStructuredOutputView } from './claude-output.js';
import type { HotObservation } from './hot-recovery.js';
import type { StreamTruncation } from './stream-window.js';
import type { RecoveredCompletion } from './completed-recovery.js';
import { isIncompleteClaudeOutput } from './claude-content.js';
import { presentClaudeOperationalEvent } from './claude-operational-events.js';
import { observeUsage, selectTurnUsage, type CodexUsageHistory } from './usage.js';

/** A live item is the in-memory counterpart of an item.start event. */
export interface OpenItem {
  truncated?: StreamTruncation;
  itemKey: string;
  kind: EventKind;
  data: EventData[EventKind];
  turnId?: string | null;
  at?: string;
  observation?: HotObservation;
}

/** Timeline steps intentionally retain the persisted event for stable keys and
 * native evidence.  Components must render this value instead of re-inferring
 * state from the complete event list. */
export type Step = StoredEvent;

export interface LiveItem extends OpenItem {
  text?: string;
}

export interface TurnView {
  turnId: string;
  state: 'starting' | 'running' | 'waiting' | 'completed' | 'interrupted' | 'failed';
  user: { text: string; images?: string[]; contentParts?: InputContent; commandId?: string; at: string };
  inputs?: { text: string; images?: string[]; contentParts?: InputContent; at: string; seq: number; commandId?: string; intent?: EventData['user.message']['intent'] }[];
  pendingInputs?: NonNullable<TurnView['pending']>[];
  userSeq?: number;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  activity: null | { kind: 'thinking' | 'writing' | 'running' | 'waiting'; label?: string };
  steps: Step[];
  live: LiveItem[];
  answer: { itemKey: string; text: string }[];
  structuredOutputs?: ClaudeStructuredOutputView[];
  changes: { path: string; previousPath?: string; kind: 'add' | 'modify' | 'delete'; added: number; removed: number; diffFileId?: string; note?: string }[];
  summary: { commands: number; reads: number; edits: number; tools: number };
  plan?: EventData['plan']['items'];
  goal?: EventData['goal'];
  usage?: UsageData;
  pending?: { clientCommandId: string; text: string; images?: string[]; contentParts?: InputContent; error?: string; at: string; status: 'pending' | 'queued' | 'sent' | 'failed' | 'uncertain'; turnId?: string };
  commandState?: 'uncertain';
  observation?: 'lost';
  recovered?: RecoveredCompletion[];
}

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'interrupted', 'failed']);
const ACTION_KINDS: ReadonlySet<EventKind> = new Set([
  'command',
  'file.read',
  'file.change',
  'turn.diff',
  'tool.call',
  'approval.request',
  'question',
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nativePhase(event: StoredEvent): string | undefined {
  const data = record(event.data);
  if (typeof data?.['nativePhase'] === 'string') return data['nativePhase'];
  if (data?.['phase'] === 'final') return 'final_answer';
  const native = record(event.native);
  return typeof native?.['phase'] === 'string' ? native['phase'] : undefined;
}

function assistantText(event: StoredEvent): string {
  const data = event.data as Partial<EventData['assistant.message']>;
  return data.truncated === true ? '' : typeof data.text === 'string' ? data.text : '';
}

function currentItemKey(event: StoredEvent): string {
  return event.kind === 'question' ? `question:${(event.data as EventData['question']).questionId}`
    : event.kind === 'goal' ? `goal:${(event.data as EventData['goal']).goalId ?? event.sessionId}` : `${event.kind}:${event.itemKey}`;
}

function indexEvents(events: readonly StoredEvent[]) {
  const currentByKey = new Map<string, StoredEvent>();
  const firstAssistantByKey = new Map<string, StoredEvent>();
  const originalPosition = new Map<StoredEvent, number>();
  const users: StoredEvent[] = [];
  let lastAction = -1;
  let started: StoredEvent | undefined;
  let completed: StoredEvent | undefined;
  let latestGoal: StoredEvent | undefined;
  for (const [index, event] of events.entries()) {
    // Keep the first position even when the very same object is replayed.
    if (!originalPosition.has(event)) originalPosition.set(event, index);
    // Replacements retain their insertion order. Persisted answer keys instead
    // refer to the first assistant, including when that row is a child output.
    currentByKey.set(currentItemKey(event), event);
    if (event.kind === 'assistant.message' && !firstAssistantByKey.has(event.itemKey)) firstAssistantByKey.set(event.itemKey, event);
    if (ACTION_KINDS.has(event.kind)) lastAction = index;
    if (event.kind === 'user.message') users.push(event);
    if (event.kind === 'turn.started') started ??= event;
    if (event.kind === 'turn.completed') completed = event;
    if (event.kind === 'goal') latestGoal = event;
  }
  return { currentItems: [...currentByKey.values()], firstAssistantByKey, originalPosition, lastAction, users, started, completed, latestGoal };
}

function isFinalNativeAssistant(event: StoredEvent): boolean {
  if (event.kind !== 'assistant.message') return false;
  const native = record(event.native);
  if (Array.isArray(native?.['questions']) && native['questions'].length > 0) return false;
  const phase = nativePhase(event);
  if (phase === 'final_answer' || phase === 'partial_answer' || phase === 'final_result') return true;
  const message = record(native?.['message']);
  const stopReason = native?.['stop_reason'] ?? message?.['stop_reason'];
  return typeof stopReason === 'string' && stopReason !== 'tool_use';
}

/** Decide the answer once at turn completion.  This function is pure and can
 * be used both for old rows (which have no answerItemKeys) and live turns. */
export function resolveAnswer(events: readonly StoredEvent[]): { itemKey: string; text: string }[] {
  return resolveIndexedAnswer(indexEvents(events));
}

function resolveIndexedAnswer({ currentItems, originalPosition, lastAction, completed }: ReturnType<typeof indexEvents>): TurnView['answer'] {
  const assistants = currentItems.filter((event) => event.kind === 'assistant.message' && assistantText(event) !== '' && claudeOutputOrigin(event) === undefined);
  if (assistants.length === 0) return [];

  const completedNative = record(completed?.native);
  if (typeof completedNative?.['result'] === 'string' && completedNative['result'] !== '') {
    const result = completedNative['result'];
    const match = assistants.findLast(event => assistantText(event) === result)
      ?? assistants.findLast(event => nativePhase(event) === 'final_result');
    if (match !== undefined) return [{ itemKey: match.itemKey, text: assistantText(match) }];
  }

  // A stopped stream can carry a stop reason or a provisional phase. Keep its
  // text in steps unless an actual result confirms it.
  const confirmed = assistants.filter(event => nativePhase(event) === 'final_result'
    || ((event.data as EventData['assistant.message']).incomplete !== true && !isIncompleteClaudeOutput(event)));
  const explicit = confirmed.filter(isFinalNativeAssistant);
  if (explicit.length > 0) return explicit.map((event) => ({ itemKey: event.itemKey, text: assistantText(event) }));

  const afterAction = confirmed.filter(event => originalPosition.get(event)! > lastAction);
  const fallback = afterAction.length > 0 ? afterAction : confirmed.slice(-1);
  return fallback.map((event) => ({ itemKey: event.itemKey, text: assistantText(event) }));
}

function changesFor(events: readonly StoredEvent[]): TurnView['changes'] {
  const cumulative = [...events].filter((event) => event.kind === 'turn.diff' && !failedFileOperation(event));
  const source = cumulative.length > 0 ? cumulative[cumulative.length - 1] : undefined;
  const lists: EventData['file.change']['changes'][] = source !== undefined
    ? [nativeFileChanges(source)]
    : events
        .filter((event) => event.kind === 'file.change' && !failedFileOperation(event))
        .map(nativeFileChanges);
  const byPath = new Map<string, TurnView['changes'][number]>();
  for (const list of lists) {
    for (const change of list) byPath.set(change.path, {
      path: change.path,
      ...(change.previousPath === undefined ? {} : { previousPath: change.previousPath }),
      kind: change.kind,
      added: change.added,
      removed: change.removed,
      ...(change.diffFileId === undefined ? {} : { diffFileId: change.diffFileId }),
      ...(change.note === undefined ? {} : { note: change.note }),
    });
  }
  return [...byPath.values()];
}

function liveText(item: OpenItem): string | undefined {
  const data = record(item.data);
  return typeof data?.['text'] === 'string' ? data['text'] : undefined;
}

function activityFor(live: readonly LiveItem[], waiting = false): TurnView['activity'] {
  if (waiting) return { kind: 'waiting' };
  if (live.some((item) => item.kind === 'command' || item.kind === 'tool.call')) return { kind: 'running' };
  if (live.some((item) => item.kind === 'assistant.message')) return { kind: 'writing' };
  if (live.some((item) => item.kind === 'reasoning')) return { kind: 'thinking' };
  return null;
}

/** Aggregate provider attempt samples without using the whole turn wall time.
 * Tool calls and approval waits are not model generation and must not be the
 * denominator for tok/s. */
function usageFor(events: readonly StoredEvent[]): UsageData | undefined {
  const codexTotals: CodexUsageHistory = new Map();
  const samples = events.map(event => observeUsage(event, codexTotals)).filter(sample => sample !== undefined);
  const selected = selectTurnUsage(samples);
  const attempts = selected.filter(sample => !sample.terminal && sample.usage.scope === 'attempt').map(sample => sample.usage);
  if (attempts.length > 0) {
    const completeSum = (field: 'inputTokens' | 'outputTokens' | 'generationMs'): number | undefined =>
      attempts.every(sample => sample[field] !== undefined) ? attempts.reduce((total, sample) => total + sample[field]!, 0) : undefined;
    const inputTokens = completeSum('inputTokens');
    const outputTokens = completeSum('outputTokens');
    const generationMs = completeSum('generationMs');
    const sum = (field: 'cacheReadInputTokens' | 'cacheCreationInputTokens' | 'reasoningOutputTokens' | 'totalCostUsd'): number | undefined => attempts.some(sample => sample[field] !== undefined) ? attempts.reduce((total, sample) => total + (sample[field] ?? 0), 0) : undefined;
    return { inputTokens, outputTokens, cacheReadInputTokens: sum('cacheReadInputTokens'), cacheCreationInputTokens: sum('cacheCreationInputTokens'), reasoningOutputTokens: sum('reasoningOutputTokens'), totalCostUsd: sum('totalCostUsd'), scope: 'turn',
      ...(generationMs !== undefined && generationMs > 0 ? { generationMs, ...(outputTokens === undefined ? {} : { tokensPerSecond: outputTokens / (generationMs / 1000) }) } : {}) };
  }
  const latestSample = selected[0];
  const latest = latestSample?.usage;
  if (latest === undefined) return undefined;
  if (latest.tokensPerSecond !== undefined) return latest;
  if (latest.generationMs !== undefined && latest.generationMs > 0 && latest.outputTokens !== undefined) {
    return { ...latest, tokensPerSecond: latest.outputTokens / (latest.generationMs / 1000) };
  }
  // Older Codex/Claude rows only persisted turn-scoped usage. When there are
  // several native usage updates, the interval since the previous update is
  // the only recoverable timing signal; use it for the latest response rather
  // than dividing by the entire turn (which includes tools and approvals).
  const previous = samples.findLast(sample => sample !== latestSample && !sample.terminal
    && (latestSample?.identity === undefined || sample.identity !== latestSample.identity));
  if (latest.scope === 'turn' && latest.outputTokens !== undefined && latestSample !== undefined && previous !== undefined) {
    const elapsedMs = Date.parse(latestSample.at) - Date.parse(previous.at);
    if (elapsedMs > 0) return { ...latest, tokensPerSecond: latest.outputTokens / (elapsedMs / 1000) };
  }
  return latest;
}

/** Reduce one turn's persisted events and currently open items into the one
 * shape accepted by the web client. */
export function reduceTurn(events: StoredEvent[], open: OpenItem[] = [], sessionInteractions: readonly StoredEvent[] = [], observedWaiting = false): TurnView {
  const indexes = indexEvents(events);
  const { currentItems, users, started, completed, latestGoal } = indexes;
  const first = events[0];
  const turnId = first?.turnId ?? open.find((item) => item.turnId)?.turnId ?? '';
  const userEvent = users[0];
  const userData = userEvent?.data as EventData['user.message'] | undefined;
  const completedData = completed?.data as EventData['turn.completed'] | undefined;
  const relevant = (item: { turnId?: string | null }) => item.turnId == null || item.turnId === turnId;
  const live = open.filter(item => relevant(item) && claudeOutputOrigin(item) === undefined).map((item) => ({ ...item, ...(liveText(item) === undefined ? {} : { text: liveText(item) }) }));
  const stateEvents = [...events.filter(relevant), ...sessionInteractions.filter(event => event.turnId === null)];
  const questions = new Map<string, EventData['question']>(); const approvals = new Set<string>(); const resolvedApprovals = new Set<string>();
  for (const event of stateEvents) {
    if (event.kind === 'question') { const question = event.data as EventData['question']; questions.set(question.questionId, question); }
    if (event.kind === 'approval.request') approvals.add((event.data as EventData['approval.request']).approvalId);
    if (event.kind === 'approval.resolved') { const id = (event.data as EventData['approval.resolved']).approvalId; approvals.delete(id); resolvedApprovals.add(id); }
  }
  const waiting = observedWaiting || approvals.size > 0 || [...questions.values()].some(isBlockingQuestion) || live.some(item => {
    if (item.kind === 'approval.request') return !resolvedApprovals.has((item.data as EventData['approval.request']).approvalId);
    if (item.kind !== 'question') return false;
    const question = item.data as EventData['question']; return isBlockingQuestion(questions.get(question.questionId) ?? question);
  });
  const state = completedData?.status ?? (started === undefined ? 'starting' : waiting ? 'waiting' : 'running');
  const observationLost = completed === undefined && !live.some(item => item.observation === undefined)
    && (live.some(item => item.observation?.state === 'lost') || events.some(event => event.kind === 'notice'
      && ['command-uncertain', 'runtime-unobserved'].includes((event.data as EventData['notice']).nativeType ?? '')));
  const steps = currentItems.map(presentClaudeOperationalEvent).filter((event) => !['user.message', 'turn.started', 'turn.completed', 'internal'].includes(event.kind) && claudeOutputOrigin(event) === undefined);
  const keys = completedData?.answerItemKeys;
  let answer: TurnView['answer'] = [];
  if (keys === undefined && TERMINAL.has(state)) {
    answer = resolveIndexedAnswer(indexes);
  } else if (Array.isArray(keys) && keys.every(key => typeof key === 'string')) {
    for (const key of keys) {
      const event = indexes.firstAssistantByKey.get(key);
      if (event !== undefined && claudeOutputOrigin(event) === undefined) answer.push({ itemKey: key, text: assistantText(event) });
    }
  }
  const latestPlan = events.findLast(event => event.kind === 'plan' && nativePlanText(event) === undefined);
  const structuredOutputs = claudeStructuredOutputs(events);
  const summary = {
    commands: steps.filter((event) => event.kind === 'command' && !nativeOperationDeclined(event)).length,
    reads: steps.filter((event) => event.kind === 'file.read' && !failedFileOperation(event)).length,
    edits: steps.filter((event) => (event.kind === 'file.change' || event.kind === 'turn.diff') && !failedFileOperation(event)).length,
    tools: steps.filter((event) => event.kind === 'tool.call' && codexReviewItem(event) === undefined && !isIncompleteClaudeOutput(event)).length,
  };
  const usage = usageFor(events);
  const startedAt = started?.at ?? userEvent?.at ?? first?.at ?? new Date(0).toISOString();
  return {
    turnId,
    state: state as TurnView['state'],
    ...(observationLost ? { observation: 'lost' as const } : {}),
    user: {
      text: userData?.text ?? '',
      ...(userData?.images === undefined ? {} : { images: userData.images }),
      ...(userData?.contentParts === undefined ? {} : { contentParts: userData.contentParts }),
      ...(userData?.clientCommandId === undefined ? {} : { commandId: userData.clientCommandId }),
      at: userEvent?.at ?? startedAt,
    },
    ...(users.length <= 1 ? {} : { inputs: users.map(event => {
      const data = event.data as EventData['user.message']; return { text: data.text, images: data.images, contentParts: data.contentParts, at: event.at, seq: event.seq, commandId: data.clientCommandId, intent: data.intent };
    }) }),
    startedAt,
    ...(completedData?.durationMs === undefined ? {} : { durationMs: completedData.durationMs }),
    ...(completed === undefined ? {} : { endedAt: completed.at }),
    ...(userEvent === undefined ? {} : { userSeq: userEvent.seq }),
    activity: TERMINAL.has(state) || observationLost ? null : activityFor(live, waiting),
    steps,
    live: TERMINAL.has(state) ? [] : live,
    answer,
    ...(structuredOutputs.length === 0 ? {} : { structuredOutputs }),
    changes: changesFor(events),
    summary,
    ...(latestPlan === undefined ? {} : { plan: (latestPlan.data as EventData['plan']).items }),
    ...(latestGoal === undefined ? {} : { goal: latestGoal.data as EventData['goal'] }),
    ...(usage === undefined ? {} : { usage }),
  };
}
