import type { StoredEvent } from '@webdcc/protocol';

const accountingKinds = new Set(['user.message', 'turn.started', 'turn.completed', 'usage']);
const contextTypes = new Set(['assistant', 'result', 'system', 'request/context', 'compaction/summary']);
const contextMarkers = new Set(['thread/compacted', 'thread/settings/updated', 'thread/tokenUsage/updated', 'provider-switch', 'context/budget']);

/** Mirrors the durable inputs consumed by the server's usage/context projections. */
export function sessionStats(events: readonly StoredEvent[]): { text: string; usageSeq: number } {
  const turns = new Set<string>();
  let steps = 0; let usageSeq = 0;
  for (const event of events) {
    if (event.kind === 'user.message' && event.turnId !== null) turns.add(event.turnId);
    if (event.kind === 'command' || event.kind === 'tool.call' || event.kind === 'file.change' || event.kind === 'file.read') steps++;
    const native = event.native !== null && typeof event.native === 'object' ? event.native as Record<string, unknown> : undefined;
    const data = event.data as Record<string, unknown>;
    if (accountingKinds.has(event.kind) || contextTypes.has(String(native?.['type'])) || contextMarkers.has(String(data['nativeType']))) {
      usageSeq = Math.max(usageSeq, event.seq);
    }
  }
  return { text: `${turns.size} 轮 · ${steps} 步`, usageSeq };
}
