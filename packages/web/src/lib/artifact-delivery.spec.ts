import { expect, it } from 'vitest';
import type { StoredEvent } from '@webdcc/protocol';
import { isArtifactDelivery } from './artifact-delivery.js';

function message(phase: string | undefined, nativePhase?: string): StoredEvent {
  return {
    sessionId: 'session', seq: 1, kind: 'assistant.message', itemKey: 'answer', turnId: 'turn', at: '2026-12-10T00:00:00.000Z',
    data: { text: '[Guide](deliverables/guide.md)', ...(phase === undefined ? {} : { phase }) },
    ...(nativePhase === undefined ? {} : { native: { phase: nativePhase } }),
  } as StoredEvent;
}

it('only enables delivery links for a final message or an answer key confirmed at turn completion', () => {
  expect(isArtifactDelivery(message('interim'), false)).toBe(false);
  expect(isArtifactDelivery(message('interim', 'final'), false)).toBe(false);
  expect(isArtifactDelivery(message(undefined, 'commentary'), false)).toBe(false);
  expect(isArtifactDelivery(message('final'), false)).toBe(true);
  expect(isArtifactDelivery(message(undefined, 'final_answer'), false)).toBe(true);
  // Some native adapters promote an initially interim item when turn.completed arrives.
  expect(isArtifactDelivery(message('interim'), true)).toBe(true);
});
