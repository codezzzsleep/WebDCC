import { expect, it, vi } from 'vitest';
import type { StoredEvent } from '@webdcc/protocol';
import { OlderEventHistory } from './older-event-history.js';

it.each(['fetch', 'persist'])('a reset invalidates an old history %s without publishing stale records', async phase => {
  const event: StoredEvent = { sessionId: 's', seq: 1, turnId: null, itemKey: 'old', kind: 'assistant.message', data: { text: 'old' }, at: new Date(0).toISOString() };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetch = vi.fn(async () => { if (phase === 'fetch') await gate; return { events: [event], hasMore: false }; });
  const persist = vi.fn(async () => { if (phase === 'persist') await gate; });
  const publish = vi.fn();
  const history = new OlderEventHistory({ before: () => 2, cached: async () => [], fetch, persist, publish, changed: () => undefined });
  const old = history.load('s');
  await vi.waitFor(() => expect(phase === 'fetch' ? fetch : persist).toHaveBeenCalledOnce());
  history.reset('s'); release();
  expect(await old).toBe(false); expect(publish).not.toHaveBeenCalled();
  expect(history.state('s')).toEqual({ phase: 'idle' });
  expect(await history.load('s')).toBe(true); expect(publish).toHaveBeenCalledOnce();
});
