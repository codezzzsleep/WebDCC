import { expect, it } from 'vitest';
import type { TraceFrame } from '@webdcc/protocol';
import { CodexAdapter } from '../src/adapter.js';

function nativeReplay() {
  const replay = CodexAdapter.replay('session', 'thread');
  let sequence = 0;
  return (method: string, params: Record<string, unknown>) => replay.feed({
    i: ++sequence, t: sequence, dir: 'in', ch: 'rpc', frame: { method, params: { threadId: 'thread', ...params } },
  } satisfies TraceFrame);
}

it.each(['steer', 'retry'])('retires abandoned reasoning at a confirmed native %s boundary', boundary => {
  const feed = nativeReplay();
  feed('turn/started', { turn: { id: 'turn' } });
  const item = { type: 'reasoning', id: 'old', summary: [], content: [] };
  feed('item/started', { turnId: 'turn', item });
  const params = boundary === 'steer'
    ? { turnId: 'turn', item: { type: 'userMessage', id: 'input', content: [{ type: 'text', text: 'Continue with this input' }] } }
    : { turnId: 'turn', willRetry: true, error: { message: 'Reconnecting... 1/5' } };
  const events = feed(boundary === 'steer' ? 'item/completed' : 'error', params);
  if (boundary === 'retry') events.push(...feed('item/started', { turnId: 'turn', item: { ...item, id: 'replacement' } }));
  expect(events).toContainEqual(expect.objectContaining({ type: 'item.complete', kind: 'reasoning', itemKey: 'old',
    nativeTurnId: 'turn', data: { text: '', incomplete: true }, native: expect.objectContaining({ turnId: 'turn' }) }));
  const visible = (events: ReturnType<typeof feed>) => events.filter(event => event.type === 'item.start' || event.type === 'item.update');
  expect(visible(feed('item/reasoning/summaryTextDelta', { turnId: 'turn', itemId: 'old', summaryIndex: 0, delta: 'late' }))).toEqual([]);
  expect(visible(feed('item/started', { turnId: 'turn', item }))).toEqual([]);
  expect(feed('item/started', { turnId: 'turn', item: { ...item, id: 'next' } }))
    .toContainEqual(expect.objectContaining({ type: 'item.start', itemKey: 'next', kind: 'reasoning' }));
  expect(feed('item/completed', { turnId: 'turn', item: { ...item, id: 'next' } }))
    .toContainEqual(expect.objectContaining({ type: 'item.complete', itemKey: 'next', data: { text: '' } }));
});

it('preserves observed summary and native content when a retry abandons the item', () => {
  const feed = nativeReplay();
  feed('turn/started', { turn: { id: 'turn' } });
  feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'old', summary: ['Observed summary'], content: ['Observed body'] } });
  feed('error', { turnId: 'turn', willRetry: true, error: { message: 'Reconnecting' } });
  expect(feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'replacement', summary: [], content: [] } }))
    .toContainEqual(expect.objectContaining({ itemKey: 'old', data: { text: 'Observed summary', nativeContent: [{ index: 0, text: 'Observed body' }], incomplete: true } }));
  expect(feed('item/completed', { turnId: 'turn', item: { type: 'reasoning', id: 'old', summary: ['Authoritative summary'], content: ['Authoritative body'] } }))
    .toContainEqual(expect.objectContaining({ itemKey: 'old', data: { text: 'Authoritative summary', nativeContent: [{ index: 0, text: 'Authoritative body' }] } }));
});

it('allows a reconnect to resume the same reasoning item without discarding streamed content', () => {
  const feed = nativeReplay();
  feed('turn/started', { turn: { id: 'turn' } });
  feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'same', summary: ['Before'], content: [] } });
  const retry = feed('error', { turnId: 'turn', willRetry: true, error: { message: 'Reconnecting' } });
  expect(retry.some(event => event.type === 'item.complete' && event.itemKey === 'same')).toBe(false);
  const tool = feed('item/completed', { turnId: 'turn', item: { type: 'commandExecution', id: 'previous-tool', command: 'true',
    cwd: '/tmp', processId: null, status: 'completed', commandActions: [], aggregatedOutput: '', exitCode: 0, durationMs: 1 } });
  expect(tool.some(event => event.type === 'item.complete' && event.itemKey === 'same')).toBe(false);
  expect(feed('item/reasoning/summaryTextDelta', { turnId: 'turn', itemId: 'same', summaryIndex: 0, delta: ' after' }))
    .toContainEqual(expect.objectContaining({ type: 'item.update', itemKey: 'same', data: { text: 'Before after' } }));
  expect(feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'other', summary: [], content: [] } }))
    .not.toContainEqual(expect.objectContaining({ type: 'item.complete', itemKey: 'same' }));
});

it('does not retire reasoning belonging to another native turn', () => {
  const feed = nativeReplay();
  feed('turn/started', { turn: { id: 'turn' } });
  feed('item/started', { turnId: 'turn', item: { type: 'reasoning', id: 'current', summary: [], content: [] } });
  const events = feed('error', { turnId: 'other-turn', willRetry: true, error: { message: 'Reconnecting' } });
  expect(events.some(event => event.type === 'item.complete' && event.itemKey === 'current')).toBe(false);
  expect(feed('item/reasoning/summaryTextDelta', { turnId: 'turn', itemId: 'current', summaryIndex: 0, delta: 'Still active' }))
    .toContainEqual(expect.objectContaining({ type: 'item.update', itemKey: 'current', data: { text: 'Still active' } }));
});
