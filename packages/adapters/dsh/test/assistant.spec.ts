import { expect, it } from 'vitest';
import { DshAssistantBridge, expandDshAssistantStream, failedDshAttemptDetails } from '../src/assistant.js';
import { DshAdapter } from '../src/adapter.js';
const stream = [
  { type: 'chunk', time: 10, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
  { type: 'text-chunks', time0: 11, index: 0, dt: [1], texts: ['prefix ', 'rest'] },
];

it('preserves partial tool arguments from compact runs without claiming execution', () => {
  const fragments = [{ type: 'tool-call-chunks', time0: 0, index: 0, dt: [1], id: 'edit', name: 'write', args: ['{"file_', 'path":"part'] }];
  expect(failedDshAttemptDetails(fragments)).toContain('{"file_path":"part');
  const replay = DshAdapter.replay('local');
  const feed = (value: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:session/follow', frame: { value } });
  const baseline = feed({ type: 'snapshot', header: { id: 'native' }, cursor: -1, records: [], hasMore: false,
    assistantStream: { revision: 10, activeAttempt: { attemptId: 'a', startedAfterSeq: -1, turn: 1, step: 1, nextIndex: 2, stream: fragments } } });
  expect(baseline.some(e => e.type === 'item.start')).toBe(false);
  const end = feed({ type: 'event', event: { type: 'turn/end', seq: 0, time: 1, data: { reason: { kind: 'max-tokens' } } } });
  expect(end).toContainEqual(expect.objectContaining({ kind: 'tool.call', itemKey: 'tool-edit',
    data: { name: 'write', input: '{"file_path":"part', status: 'unknown', incomplete: true } }));
  expect(end.some(e => e.type === 'item.complete' && e.kind === 'file.change')).toBe(false);
});

it('keys usage by attempt and dense frame index across live delivery and repeated openings', () => {
  const replay = DshAdapter.replay('local');
  const usage = { type: 'usage', usage: { inputTokens: 7, outputTokens: 9 } };
  const keys = (value: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:session/follow', frame: { value } })
    .flatMap(event => event.type === 'item.complete' && event.kind === 'usage' ? [event.itemKey] : []);
  keys({ type: 'assistant-stream', frame: { type: 'start', attemptId: 'a', revision: 1, startedAfterSeq: -1, turn: 1, step: 1 } });
  const live = keys({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a', revision: 2, index: 0, chunk: usage } });
  const opening = { type: 'snapshot', header: { id: 'native' }, cursor: -1, records: [], hasMore: false,
    assistantStream: { revision: 3, activeAttempt: { attemptId: 'a', startedAfterSeq: -1, turn: 1, step: 1, nextIndex: 2,
      stream: [1, 2].map(time => ({ type: 'chunk', time, chunk: usage })) } } };
  expect(live).toEqual(['usage-attempt-a-0']);
  expect(keys(opening)).toEqual([...live, 'usage-attempt-a-1']);
  expect(keys(opening)).toEqual([...live, 'usage-attempt-a-1']);
});
it('compact baselines preserve exact chunk boundaries and reject incomplete native cuts', () => {
  expect(expandDshAssistantStream(stream)).toEqual([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'prefix ' }, { type: 'text-delta', index: 0, text: 'rest' }]);
  const bridge = new DshAssistantBridge();
  bridge.baseline({ revision: 10, activeAttempt: { attemptId: 'attempt', startedAfterSeq: 0, turn: 1, step: 1, nextIndex: 3, stream } });
  expect(bridge.accept({ type: 'chunk', attemptId: 'attempt', revision: 11, index: 3 })).toBe('chunk');
  expect(bridge.accept({ type: 'chunk', attemptId: 'attempt', revision: 11, index: 3 })).toBe('ignored');
  expect(bridge.accept({ type: 'chunk', attemptId: 'other', revision: 12, index: 4 })).toBe('ignored');
  expect(bridge.accept({ type: 'chunk', attemptId: 'attempt', revision: 12, index: 5 })).toBe('rebaseline');
  expect(bridge.accept({ type: 'chunk', attemptId: 'attempt', revision: 14, index: 4 })).toBe('rebaseline');
  expect(() => bridge.baseline({ revision: 10, activeAttempt: { attemptId: 'attempt', startedAfterSeq: 0, turn: 1, step: 1, nextIndex: 4, stream } })).toThrow('dense index');
  expect(() => expandDshAssistantStream([{ type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['a', 'b'] }])).toThrow('run');
});
it('a live durable settlement waits for its exact indexed native end before becoming final', () => {
  const replay = DshAdapter.replay('local');
  const feed = (value: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:$events', frame: { value } });
  feed({ type: 'snapshot', header: { id: 'native' }, cursor: -1, records: [], hasMore: false,
    assistantStream: { revision: 10, activeAttempt: { attemptId: 'attempt', startedAfterSeq: -1, turn: 1, step: 1, nextIndex: 3, stream } } });
  const event = { type: 'assistant/message', seq: 0, time: 1000, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'prefix rest' }] } } };
  expect(feed({ type: 'event', event }).filter(event => event.type === 'item.complete' && event.kind === 'assistant.message')).toHaveLength(0);
  expect(feed({ type: 'assistant-stream', frame: { type: 'end', attemptId: 'attempt', revision: 11, index: 3, outcome: { kind: 'committed', seq: 0, eventType: 'assistant/message' } } })).toContainEqual(expect.objectContaining({ type: 'item.complete', kind: 'assistant.message', data: { text: 'prefix rest' } }));
});
it('abandoning a later attempt cannot cancel the previous durable message', () => {
  const replay = DshAdapter.replay('local');
  const feed = (value: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:$events', frame: { value } });
  feed({ type: 'snapshot', header: { id: 'native' }, cursor: -1, records: [], hasMore: false,
    assistantStream: { revision: 10, activeAttempt: { attemptId: 'successful', startedAfterSeq: -1, turn: 1, step: 1, nextIndex: 3, stream } } });
  feed({ type: 'event', event: { type: 'assistant/message', seq: 0, time: 1000, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'prefix rest' }] } } } });
  feed({ type: 'assistant-stream', frame: { type: 'end', attemptId: 'successful', revision: 11, index: 3, outcome: { kind: 'committed', seq: 0, eventType: 'assistant/message' } } });
  feed({ type: 'assistant-stream', frame: { type: 'start', attemptId: 'failed', revision: 12, startedAfterSeq: 0, turn: 1, step: 2 } });
  feed({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'failed', revision: 13, index: 0, chunk: { type: 'text-delta', index: 0, text: 'partial' } } });
  const end = feed({ type: 'assistant-stream', frame: { type: 'end', attemptId: 'failed', revision: 14, index: 1, outcome: { kind: 'abandoned' } } });
  expect(end.filter(event => event.type === 'item.cancel').map(event => event.type === 'item.cancel' && event.itemKey)).toEqual(['msg-attempt-failed-0']);
});
it('a reconnected active attempt replaces the prefix then appends its dense suffix once', () => {
  const replay = DshAdapter.replay('local');
  const feed = (value: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:$events', frame: { value } });
  const opening = { type: 'snapshot', header: { id: 'native' }, cursor: -1, records: [], hasMore: false,
    assistantStream: { revision: 10, activeAttempt: { attemptId: 'attempt', startedAfterSeq: -1, turn: 1, step: 1, nextIndex: 3, stream } } };
  const first = feed(opening);
  expect(first).toContainEqual(expect.objectContaining({ type: 'item.start', itemKey: 'msg-attempt-attempt-0' }));
  expect(first.filter(event => event.type === 'item.delta').map(event => event.type === 'item.delta' && event.append)).toEqual(['prefix ', 'rest']);
  const replacement = feed(opening);
  expect(replacement.filter(event => event.type === 'item.delta')).toHaveLength(2);
  const suffix = feed({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt', revision: 11, index: 3, chunk: { type: 'text-delta', index: 0, text: ' suffix' } } });
  expect(suffix).toContainEqual({ type: 'item.delta', itemKey: 'msg-attempt-attempt-0', field: 'text', append: ' suffix' });
  expect(feed({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt', revision: 11, index: 3, chunk: { type: 'text-delta', index: 0, text: ' duplicate' } } }).filter(event => event.type === 'item.delta')).toHaveLength(0);
  expect(feed({ type: 'assistant-stream', frame: { type: 'end', attemptId: 'attempt', revision: 12, index: 4, outcome: { kind: 'abandoned' } } })).toContainEqual({ type: 'item.cancel', itemKey: 'msg-attempt-attempt-0' });
});
