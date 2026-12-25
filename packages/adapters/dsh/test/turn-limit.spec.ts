import { describe, expect, it, vi } from 'vitest';
import type { TraceFrame } from '@webdcc/protocol';
import { DshAdapter } from '../src/adapter.js';

function nativeEnd(kind: string): TraceFrame {
  return { i: 42, t: 35_000, dir: 'in', ch: 'mux:session/follow', frame: {
    value: { type: 'event', event: { type: 'turn/end', seq: 42, time: 1794774032717, data: { turn: 2, reason: { kind } } } },
  } };
}

function mux(value: unknown): TraceFrame {
  return { i: 1, t: 0, dir: 'in', ch: 'mux:$events', frame: { type: 'item', value } };
}

function toolEvent(seq: number, type: string, data: unknown): TraceFrame {
  return mux({ type: 'event', event: { type, seq, time: seq, data } });
}

describe('native DSH termination reasons', () => {
  it.each(['{"file_path":', '[]', 'null', null, undefined])('keeps invalid tool input %j incomplete even with a later result', raw => {
    const replay = DshAdapter.replay();
    const events = replay.feed(toolEvent(1, 'tool/call', { callId: 'write', name: 'write', arguments: raw }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'item.complete', kind: 'tool.call', itemKey: 'tool-write',
      data: { name: 'write', input: raw, status: 'unknown', incomplete: true } }));
    const later = replay.feed(toolEvent(2, 'tool/result', { message: { toolCallId: 'write', isError: false } }));
    expect([...events, ...later].some(e => e.type === 'item.start' || e.type === 'item.complete' && e.kind === 'file.change')).toBe(false);
    expect(later.some(e => e.type === 'item.complete' && e.itemKey === 'tool-write')).toBe(false);
  });

  it('retires only unfinished tools once and preserves the max-tokens warning and failed status', () => {
    const replay = DshAdapter.replay();
    replay.feed(toolEvent(1, 'tool/call', { callId: 'done', name: 'read', arguments: '{"file_path":"done"}' }));
    replay.feed(toolEvent(2, 'tool/result', { message: { toolCallId: 'done', isError: false } }));
    replay.feed(toolEvent(3, 'tool/call', { callId: 'pending', name: 'bash', arguments: '{"command":"pwd"}' }));
    const end = replay.feed(nativeEnd('max-tokens'));
    expect(end.filter(e => e.type === 'item.complete' && e.kind === 'tool.call')).toEqual([
      expect.objectContaining({ itemKey: 'tool-pending', data: { name: 'bash', input: { command: 'pwd' }, status: 'unknown', incomplete: true } }),
    ]);
    expect(end).toContainEqual(expect.objectContaining({ kind: 'notice', data: expect.objectContaining({ level: 'warning', nativeType: 'turn/end:max-tokens' }) }));
    expect(end.at(-1)).toMatchObject({ type: 'turn.end', status: 'failed' });
    expect(replay.feed(toolEvent(43, 'turn/end', { reason: { kind: 'completed' } })).some(e => e.type === 'item.complete' && e.kind === 'tool.call')).toBe(false);
  });

  it('retains the captured max-tokens cause and never fabricates task/tool success', () => {
    const frame = nativeEnd('max-tokens');
    const events = DshAdapter.replay().feed(frame);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn.end', status: 'failed', native: {
      type: 'turn/end', seq: 42, time: 1794774032717, data: { turn: 2, reason: { kind: 'max-tokens' } },
    } }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'item.complete', kind: 'notice',
      data: expect.objectContaining({ level: 'warning', nativeType: 'turn/end:max-tokens', text: expect.stringContaining('未完成') }),
    }));
    expect(events.some(event => event.type === 'turn.end' && event.status === 'completed')).toBe(false);
    expect(events.some(event => event.type === 'item.complete' && ['file.change', 'tool.call', 'assistant.message'].includes(event.kind))).toBe(false);
  });

  it.each([['completed', 'completed'], ['interrupted', 'interrupted'], ['failed', 'failed'], ['error', 'failed']])(
    'preserves the native %s termination', (kind, status) => {
      const events = DshAdapter.replay().feed(nativeEnd(kind));
      expect(events).toContainEqual(expect.objectContaining({ type: 'turn.end', status }));
      expect(events.some(event => event.type === 'item.complete' && event.kind === 'notice')).toBe(false);
    },
  );
});

it('reserves one approval across concurrent replies, interruption and a lost acknowledgement', async () => {
  const replay = DshAdapter.replay('local');
  replay.feed(mux({ type: 'ready', clientId: 'client' }));
  replay.feed(mux({ type: 'waterfall', event: 'approval/request', eventId: 'a', request: { callId: 'c', toolName: 'bash' } }));
  let reject!: (error: Error) => void;
  const rpc = vi.fn(() => new Promise((_, fail) => { reject = fail; }));
  Object.assign(replay.adapter, { client: { connect: async () => undefined, rpc } });
  const respond = () => replay.adapter.respond('local', { approvalId: 'a', optionId: 'rejected' });
  const first = respond();
  await expect(respond()).rejects.toMatchObject({ statusCode: 409 });
  await replay.adapter.cancelPending('local');
  reject(new Error('connection lost'));
  await expect(first).rejects.toThrow('connection lost');
  await expect(respond()).rejects.toMatchObject({ code: 'uncertain' });
  await replay.adapter.cancelPending('local');
  expect(rpc).toHaveBeenCalledOnce();
  expect(replay.feed(toolEvent(1, 'approval/decided', { eventId: 'a', outcome: 'rejected' })))
    .toContainEqual(expect.objectContaining({ kind: 'approval.resolved', data: { approvalId: 'a', optionId: 'rejected', by: 'unknown' } }));
});

it('does not complete a slash command after its session has been disposed', async () => {
  const replay = DshAdapter.replay('local');
  const events = vi.fn();
  replay.adapter.onEvent(events);
  const rpc = vi.fn(async () => {
    await replay.adapter.dispose('local');
    return { result: { kind: 'success', text: 'stale' } };
  });
  Object.assign(replay.adapter, { client: { connect: async () => undefined, rpc } });
  await expect(replay.adapter.send('local', { text: '/help' })).rejects.toMatchObject({ code: 'uncertain' });
  expect(rpc).toHaveBeenCalledOnce();
  expect(events).not.toHaveBeenCalled();
});

it('releases question waits on native settlement and shutdown, and detaches disposed trace sinks', async () => {
  const replay = DshAdapter.replay('local');
  const settled = vi.fn(), shutdown = vi.fn(), close = vi.fn(async () => undefined);
  const pending = new Map([
    ['answered', { kind: 'question', waitClosers: new Set([settled]) }],
    ['waiting', { kind: 'question', waitClosers: new Set([shutdown]) }],
  ]);
  const sessions = (replay.adapter as unknown as { sessions: Map<string, object> }).sessions;
  Object.assign(sessions.get('local')!, { pending });
  const traceSinks = new Map([['local', vi.fn()]]);
  Object.assign(replay.adapter, { client: { close }, traceSinks });
  replay.feed(toolEvent(1, 'user-questions/answered', { eventId: 'answered' }));
  expect(settled).toHaveBeenCalledOnce();
  expect(shutdown).not.toHaveBeenCalled();
  await replay.adapter.shutdown();
  expect(shutdown).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  await replay.adapter.dispose('local');
  expect(traceSinks.has('local')).toBe(false);
});
