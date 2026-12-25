import type { TurnView } from '@webdcc/protocol';

export interface TimelineSearchMatch {
  turnIndex: number;
  turnId: string;
  occurrences: number;
}

function countOccurrences(text: string, query: string): number {
  let count = 0;
  let from = 0;
  while (from <= text.length - query.length) {
    const index = text.indexOf(query, from);
    if (index < 0) break;
    count++;
    from = index + query.length;
  }
  return count;
}

// Projections are immutable. A replacement with the same turnId can contain new
// streaming text, while a prepend only changes the index of existing turns.
const textByTurn = new WeakMap<TurnView, readonly string[]>();

function searchableText(turn: TurnView): readonly string[] {
  const cached = textByTurn.get(turn);
  if (cached !== undefined) return cached;
  const fields: string[] = [];
  function add(value: unknown): void {
    if (typeof value === 'string') {
      if (value !== '') fields.push(value.toLocaleLowerCase());
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) add(child);
    }
  }

  // The primary bubble also appears in inputs[0] or as the pending command.
  // Two independently sent messages with identical text still count twice.
  const commands = new Set<string>();
  const { user, pending } = turn;
  add(user.text || pending?.text);
  if (user.commandId !== undefined) commands.add(user.commandId);
  if (pending !== undefined) commands.add(pending.clientCommandId);
  turn.inputs?.forEach((input, index) => {
    const primary = input.seq === turn.userSeq ||
      (turn.userSeq === undefined && index === 0 && input.text === user.text && input.at === user.at);
    if (!primary && (input.commandId === undefined || !commands.has(input.commandId))) add(input.text);
    if (input.commandId !== undefined) commands.add(input.commandId);
  });
  for (const input of turn.pendingInputs ?? []) {
    if (!commands.has(input.clientCommandId)) add(input.text);
    commands.add(input.clientCommandId);
  }

  // Answer and structured-output summaries project the same persisted items.
  const messages = new Set<string>();
  const outputs = new Set(turn.structuredOutputs?.map(output => output.itemKey));
  for (const step of turn.steps) {
    if (step.kind === 'structured.output' && outputs.has(step.itemKey)) continue;
    if (step.kind === 'assistant.message') messages.add(step.itemKey);
    add(step.data);
  }
  for (const item of turn.live) {
    if (item.kind === 'assistant.message') {
      if (messages.has(item.itemKey)) continue;
      messages.add(item.itemKey);
    }
    add(item.data);
    if (item.text !== (item.data as { text?: string }).text) add(item.text);
  }
  for (const answer of turn.answer) {
    if (!messages.has(answer.itemKey)) add(answer.text);
    messages.add(answer.itemKey);
  }
  add(turn.structuredOutputs);
  for (const change of turn.changes) add([change.path, change.previousPath, change.note]);
  if (turn.plan && !turn.steps.some(step => step.kind === 'plan')) add(turn.plan);
  if (turn.goal && !turn.steps.some(step => step.kind === 'goal')) add(turn.goal);
  add(turn.recovered);
  textByTurn.set(turn, fields);
  return fields;
}

/** Search all text carried by each turn, including inputs, answers, live items, and persisted step payloads. */
export function searchTimelineTurns(turns: readonly TurnView[], query: string): TimelineSearchMatch[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery === '') return [];
  const matches: TimelineSearchMatch[] = [];
  turns.forEach((turn, turnIndex) => {
    let occurrences = 0;
    for (const field of searchableText(turn)) occurrences += countOccurrences(field, normalizedQuery);
    if (occurrences > 0) matches.push({ turnIndex, turnId: turn.turnId, occurrences });
  });
  return matches;
}

export function totalMatchCount(matches: readonly TimelineSearchMatch[]): number {
  return matches.reduce((total, match) => total + match.occurrences, 0);
}
