import { expect, it } from 'vitest';
import type { StoredEvent } from '@webdcc/protocol';
import { sessionStats } from './session-stats.js';

const event = (seq: number, kind: StoredEvent['kind'], data: unknown = {}, native?: unknown): StoredEvent => ({
  sessionId: 's', seq, turnId: 'turn', itemKey: String(seq), kind, data, native, at: '2026-12-06T00:00:00Z',
}) as StoredEvent;
it('counts work without treating ordinary durable activity as a usage invalidation', () => {
  expect(sessionStats([event(1, 'usage'), event(2, 'file.read'), event(3, 'command'), event(4, 'file.change'), event(5, 'tool.call')]))
    .toEqual({ text: '0 轮 · 4 步', usageSeq: 1 });
});
it.each([
  event(2, 'user.message'), event(3, 'turn.started'), event(4, 'turn.completed'), event(5, 'usage'),
  event(6, 'assistant.message', {}, { type: 'assistant' }), event(7, 'notice', {}, { type: 'system', subtype: 'compact_boundary' }),
  event(8, 'internal', {}, { type: 'request/context' }), event(9, 'internal', {}, { type: 'compaction/summary' }),
  ...['thread/compacted', 'thread/settings/updated', 'thread/tokenUsage/updated', 'provider-switch', 'context/budget'].map((nativeType, i) => event(i + 10, 'internal', { nativeType })),
])('keeps accounting and context refresh input $seq', input => {
  expect(sessionStats([event(1, 'usage'), input, event(100, 'file.read')]).usageSeq).toBe(input.seq);
});
