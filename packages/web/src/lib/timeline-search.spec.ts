import { describe, expect, it } from 'vitest';
import type { TurnView } from '@webdcc/protocol';
import { searchTimelineTurns, totalMatchCount } from './timeline-search.js';

function turn(turnId: string, patch: Partial<TurnView> = {}): TurnView {
  return { turnId, state: 'completed', user: { text: '', at: '' }, startedAt: '', activity: null, steps: [], live: [], answer: [], changes: [], summary: { commands: 0, reads: 0, edits: 0, tools: 0 }, ...patch };
}

describe('searchTimelineTurns', () => {
  it('trims the query, ignores case, and returns matching turns in timeline order', () => {
    const turns = [turn('a', { user: { text: 'Please Fix the BUG', at: '' } }), turn('b', { answer: [{ itemKey: 'x', text: 'Bug fixed' }] }), turn('c')];
    expect(searchTimelineTurns(turns, '  bUg  ')).toEqual([
      { turnIndex: 0, turnId: 'a', occurrences: 1 },
      { turnIndex: 1, turnId: 'b', occurrences: 1 },
    ]);
  });

  it('counts repeated occurrences across user text, additional inputs, answers, and step payload fields', () => {
    const value = turn('t', {
      user: { text: 'needle needle', at: '' },
      inputs: [{ text: 'NEEDLE', at: '', seq: 2 }],
      answer: [{ itemKey: 'answer', text: 'needle' }],
      steps: [{ itemKey: 'step', kind: 'command', data: { title: 'Needle command', output: 'needle here' } } as unknown as TurnView['steps'][number]],
    });
    expect(searchTimelineTurns([value], 'needle')).toEqual([{ turnIndex: 0, turnId: 't', occurrences: 6 }]);
  });

  it('searches nested structured data and live output', () => {
    const value = turn('nested', {
      live: [{ itemKey: 'live', kind: 'tool.call', data: { name: 'shell', input: { command: 'echo TARGET' } }, text: 'target output' } as unknown as TurnView['live'][number]],
      structuredOutputs: [{ itemKey: 'out', label: 'Target schema', value: { note: 'target' } } as unknown as NonNullable<TurnView['structuredOutputs']>[number]],
    });
    expect(searchTimelineTurns([value], 'target')[0]?.occurrences).toBe(4);
  });

  it('counts each displayed input once and keeps identical independent messages', () => {
    const pending = { clientCommandId: 'queued', text: 'repeat', at: '', status: 'queued' as const };
    const turns = [
      turn('multi', {
        user: { text: 'repeat', at: '' }, userSeq: 10,
        inputs: [{ seq: 10, text: 'repeat', at: '' }, { seq: 11, text: 'repeat', at: '', commandId: 'sent' }],
        pendingInputs: [{ ...pending, clientCommandId: 'sent' }, pending],
      }),
      turn('pending', { user: { text: pending.text, at: '' }, pending }),
    ];
    expect(searchTimelineTurns(turns, 'repeat')).toEqual([
      { turnIndex: 0, turnId: 'multi', occurrences: 3 },
      { turnIndex: 1, turnId: 'pending', occurrences: 1 },
    ]);
  });

  it('does not count answer summaries or live text aliases a second time', () => {
    const value = turn('reply', {
      steps: [{ kind: 'assistant.message', itemKey: 'a', data: { text: 'echo echo' } } as TurnView['steps'][number]],
      answer: [{ itemKey: 'a', text: 'echo echo' }, { itemKey: 'b', text: 'echo' }],
      live: [{ kind: 'assistant.message', itemKey: 'c', text: 'echo', data: { text: 'echo' } }],
    });
    expect(searchTimelineTurns([value], 'echo')[0]?.occurrences).toBe(4);
  });

  it('matches regex metacharacters literally without joining separate fields', () => {
    const literal = '[a-z]+(x)?.*^$|\\';
    const value = turn('literal', {
      user: { text: literal + literal + '[a-z]+', at: '' },
      answer: [{ itemKey: 'a', text: literal.slice(6) }],
    });
    expect(searchTimelineTurns([value], literal)[0]?.occurrences).toBe(2);
  });

  it('extracts once per immutable object across queries and reindexes it after a prepend', () => {
    let reads = 0;
    const value = turn('stream', { user: { get text() { reads++; return 'first second'; }, at: '' } });
    expect(searchTimelineTurns([value], 'first')).toHaveLength(1);
    expect(searchTimelineTurns([turn('older'), value], 'second')).toEqual([
      { turnId: 'stream', turnIndex: 1, occurrences: 1 },
    ]);
    expect(reads).toBe(1);
    const replacement = { ...value, user: { text: 'third', at: '' } };
    expect(searchTimelineTurns([replacement], 'first')).toEqual([]);
    expect(searchTimelineTurns([replacement], 'third')).toHaveLength(1);
  });

  it('returns no matches for blank queries or queries with no occurrence', () => {
    const turns = [turn('empty')];
    expect(searchTimelineTurns(turns, '  	 ')).toEqual([]);
    expect(searchTimelineTurns(turns, 'absent')).toEqual([]);
    expect(searchTimelineTurns([], 'query')).toEqual([]);
  });

  it('counts non-overlapping substring occurrences and sums occurrences across matched turns', () => {
    const matches = searchTimelineTurns([turn('a', { user: { text: 'aaaa', at: '' } }), turn('b', { answer: [{ itemKey: 'x', text: 'aa' }] })], 'aa');
    expect(matches).toEqual([{ turnIndex: 0, turnId: 'a', occurrences: 2 }, { turnIndex: 1, turnId: 'b', occurrences: 1 }]);
    expect(totalMatchCount(matches)).toBe(3);
    expect(totalMatchCount([])).toBe(0);
  });
});
