import type { StoredEvent } from '@webdcc/protocol';

/** A file link is a delivery only when the stored turn identity confirms the
 * answer, or the native message itself marks a final answer. */
export function isArtifactDelivery(event: StoredEvent, answerKey: boolean): boolean {
  if (event.kind !== 'assistant.message') return false;
  if (answerKey) return true;
  const data = event.data as { phase?: unknown };
  const nativePhase = event.native !== null && typeof event.native === 'object' && !Array.isArray(event.native)
    ? (event.native as Record<string, unknown>)['phase'] : undefined;
  return data.phase === 'final' || data.phase === 'final_answer' || nativePhase === 'final' || nativePhase === 'final_answer';
}
