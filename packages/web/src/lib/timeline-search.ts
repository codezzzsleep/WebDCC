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

function countInValue(value: unknown, query: string): number {
  if (typeof value === 'string') return countOccurrences(value.toLocaleLowerCase(), query);
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + countInValue(item, query), 0);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).reduce<number>((sum, item) => sum + countInValue(item, query), 0);
  }
  return 0;
}

function searchableText(turn: TurnView): unknown[] {
  return [
    turn.user.text,
    turn.inputs?.map(input => input.text),
    turn.pendingInputs?.map(input => input.text),
    turn.pending?.text,
    turn.answer.map(answer => answer.text),
    turn.steps.map(step => step.data),
    turn.live.map(item => [item.text, item.data]),
    turn.structuredOutputs,
    turn.changes.map(change => [change.path, change.previousPath, change.note]),
    turn.plan,
    turn.goal,
    turn.recovered,
  ];
}

/** Search all text carried by each turn, including inputs, answers, live items, and persisted step payloads. */
export function searchTimelineTurns(turns: readonly TurnView[], query: string): TimelineSearchMatch[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery === '') return [];
  const matches: TimelineSearchMatch[] = [];
  turns.forEach((turn, turnIndex) => {
    const occurrences = countInValue(searchableText(turn), normalizedQuery);
    if (occurrences > 0) matches.push({ turnIndex, turnId: turn.turnId, occurrences });
  });
  return matches;
}

export function totalMatchCount(matches: readonly TimelineSearchMatch[]): number {
  return matches.reduce((total, match) => total + match.occurrences, 0);
}
