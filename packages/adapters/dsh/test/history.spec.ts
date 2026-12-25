import { expect, it, vi } from 'vitest';
import { DshHistoryBridge, type DshOpening } from '../src/history.js';
import { DshAdapter } from '../src/adapter.js';
import type { DshHistoryRecord, DshPage } from '../src/contracts.js';

const record = (seq: number): DshHistoryRecord => ({ type: 'event', event: { type: 'user/message', seq, time: 1000 + seq, data: { content: [{ type: 'text', text: `message ${seq}` }], source: { kind: 'user' } } } });
const opening = (records: DshHistoryRecord[], hasMore = false): DshOpening => ({ type: 'snapshot', header: { id: 'native' }, cursor: records.at(-1)?.event.seq ?? -1, records, hasMore });

it('NP-10 pins the native opening cut, fills the whole outage, then publishes buffered live events', async () => {
  let resolvePage!: (page: DshPage) => void;
  const page = vi.fn(() => new Promise<DshPage>(resolve => { resolvePage = resolve; }));
  const seen: number[] = [];
  let ready = 0;
  const bridge = new DshHistoryBridge('native', page, record => seen.push(record.event.seq), () => { ready++; }, error => { throw error; });
  bridge.opening(opening([record(0), record(1)]));
  expect(bridge.lastSeq).toBe(1);
  bridge.invalidate();
  bridge.opening(opening([record(4), record(5)], true));
  bridge.event(record(6));
  expect(seen).toEqual([0, 1]);
  expect(page).toHaveBeenCalledWith({ address: { kind: 'session', sessionId: 'native' }, throughSeq: 5, beforeSeq: 4, maxMessages: 200 });
  resolvePage({ cursor: 5, hasMore: false, records: [record(0), record(1), record(2), record(3)] });
  await vi.waitFor(() => expect(ready).toBe(2));
  expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6]);
  bridge.event(record(5));
  expect(seen).toHaveLength(7);
  expect(bridge.lastSeq).toBe(6);
});

it('NP-10 retains the old waterline after a failed page and retries the missing range', async () => {
  let failed = true;
  const errors: Error[] = [];
  const seen: number[] = [];
  const bridge = new DshHistoryBridge('native', async request => {
    if (failed) throw new Error('offline');
    if (request.throughSeq === undefined) throw new Error('missing recovery cut');
    return { cursor: request.throughSeq, records: [record(0), record(1), record(2)], hasMore: false };
  }, record => seen.push(record.event.seq), () => undefined, error => errors.push(error));
  bridge.opening(opening([record(0)]));
  bridge.opening(opening([record(3)], true));
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  bridge.event(record(4));
  expect(seen).toEqual([0]);
  expect(bridge.lastSeq).toBe(0);
  failed = false;
  bridge.opening(opening([record(3), record(4)], true));
  await vi.waitFor(() => expect(bridge.lastSeq).toBe(4));
  expect(seen).toEqual([0, 1, 2, 3, 4]);
});

it('NP-10 ignores pages completing after disposal or a newer opening', async () => {
  let resolvePage!: (page: DshPage) => void;
  const seen: number[] = [];
  const bridge = new DshHistoryBridge('native', () => new Promise(resolve => { resolvePage = resolve; }), record => seen.push(record.event.seq), () => undefined, error => { throw error; });
  bridge.opening(opening([record(3)], true));
  bridge.invalidate();
  bridge.opening(opening([record(0)]));
  resolvePage({ cursor: 3, records: [record(0), record(1), record(2)], hasMore: false });
  await Promise.resolve();
  expect(seen).toEqual([0]);
  expect(bridge.lastSeq).toBe(0);
});

it('NP-10 rejects changed Host/session identity and non-progressing pages without advancing', async () => {
  const errors: Error[] = [];
  const seen: number[] = [];
  const bridge = new DshHistoryBridge('native', async () => ({ cursor: 4, hasMore: true, records: [record(4)] }), record => seen.push(record.event.seq), () => undefined, error => errors.push(error));
  bridge.opening({ ...opening([record(0)]), header: { id: 'other' } });
  expect(errors[0]?.message).toContain('身份');
  bridge.opening(opening([record(4)], true));
  await vi.waitFor(() => expect(errors).toHaveLength(2));
  expect(bridge.lastSeq).toBe(-1);
  expect(seen).toEqual([]);
});

it('NP-10 rolls back the covered cursor if the durable consumer rejects the batch', () => {
  const errors: Error[] = [];
  const bridge = new DshHistoryBridge('native', async () => { throw new Error('unexpected page'); }, () => undefined, () => { throw new Error('disk full'); }, error => errors.push(error));
  bridge.opening(opening([record(0)]));
  expect(errors[0]?.message).toBe('disk full');
  expect(bridge.lastSeq).toBe(-1);
});

it('installs the opening before draining a mixed suffix and stops at the first live gap', async () => {
  const seen: (number | string)[] = [], fail = vi.fn();
  const bridge = new DshHistoryBridge('native', async () => ({ cursor: 1, records: [record(0)], hasMore: false }),
    entry => seen.push(entry.event.seq), () => seen.push('baseline'), fail);
  bridge.opening(opening([record(1)], true));
  bridge.live({ type: 'start' }, () => seen.push('start'));
  bridge.event(record(2));
  bridge.live({ type: 'end' }, () => seen.push('end'));
  bridge.event(record(4));
  bridge.live({}, () => seen.push('stale'));
  await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
  expect(seen).toEqual([0, 1, 'baseline', 'start', 2, 'end']);
  expect(bridge.lastSeq).toBe(2);
  expect(bridge.isReady).toBe(false);
  bridge.opening(opening([record(3), record(4)]));
  expect(seen.slice(-3)).toEqual([3, 4, 'baseline']);
});

it.each(['count', 'bytes'])('invalidates an overflowing %s backlog before its outstanding page returns', async limit => {
  const fail = vi.fn(), publish = vi.fn();
  const bridge = new DshHistoryBridge('native', async () => ({ cursor: 1, records: [record(0)], hasMore: false }), publish, vi.fn(), fail);
  bridge.opening(opening([record(1)], true));
  if (limit === 'bytes') bridge.live({ text: '字'.repeat(3_000_000) }, publish);
  else for (let i = 0; i <= 10_000; i++) bridge.event(record(i + 2));
  await Promise.resolve();
  expect(fail).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
  expect(bridge.lastSeq).toBe(-1);
  expect(bridge.isReady).toBe(false);
});

it('rejects a page from another cut even if its record sequence fits', async () => {
  const fail = vi.fn(), publish = vi.fn();
  const bridge = new DshHistoryBridge('native', async () => ({ cursor: 2, records: [record(0)], hasMore: false }), publish, vi.fn(), fail);
  bridge.opening(opening([record(1)], true));
  await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
  expect(publish).not.toHaveBeenCalled();
});

it('reopens only the observation pair on a gap or terminal frame and fences disposed owners', async () => {
  const replay = DshAdapter.replay('local', 'native');
  let id = 0;
  const openStream = vi.fn((endpoint: string) => endpoint + ++id);
  const closeStream = vi.fn(), rpc = vi.fn();
  Object.assign(replay.adapter, { client: { isConnected: true, openStream, closeStream, rpc } });
  const feed = (frame: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:session/follow', frame });
  feed({ value: opening([record(0)]) });
  feed({ value: record(2) });
  await Promise.resolve();
  expect(openStream.mock.calls.map(([endpoint]) => endpoint)).toEqual(['session/follow', 'session/observeProjections']);
  const ended = { type: 'end', streamId: 'session/follow1' };
  expect(feed(ended)).toContainEqual(expect.objectContaining({ type: 'transport.closed', activeWork: true }));
  expect(feed(ended).some(event => event.type === 'transport.closed')).toBe(false);
  await Promise.resolve();
  expect(closeStream).toHaveBeenCalledWith('session/observeProjections2');
  expect(openStream).toHaveBeenCalledTimes(4);
  expect(feed({ type: 'error', streamId: 'session/observeProjections4' })).toContainEqual(expect.objectContaining({ type: 'transport.closed' }));
  await replay.adapter.dispose('local');
  expect(openStream).toHaveBeenCalledTimes(4);
  expect(rpc).not.toHaveBeenCalled();
});

it('bounds repeated observation failures without a successful live suffix', async () => {
  const replay = DshAdapter.replay('local', 'native');
  let id = 0;
  const openStream = vi.fn(() => String(++id));
  Object.assign(replay.adapter, { client: { isConnected: true, openStream, closeStream: vi.fn() } });
  const events = vi.fn();
  replay.adapter.onEvent(events);
  const feed = (frame: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'mux:session/follow', frame });
  feed({ value: opening([record(0)]) });
  feed({ value: record(2) });
  for (const streamId of ['1', '3', '5']) {
    await Promise.resolve();
    feed({ type: 'error', streamId });
  }
  await Promise.resolve();
  expect(openStream).toHaveBeenCalledTimes(6);
  expect(events).toHaveBeenLastCalledWith('local', expect.objectContaining({ type: 'transport.closed', reason: expect.stringContaining('停止自动重连') }));
});
