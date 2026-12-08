import type { StoredEvent } from './events.js';
import type { CodexSubagentView } from './subagents.js';
import { observeCodexSubagentCommand, validCodexCommandItem } from './codex-child-command.js';
import { observeCodexChildItem, type CodexChildItemKind } from './codex-child-item.js';
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const key = (turn: string, item: string): string => JSON.stringify([turn, item]);

/** Old accepted foreign-thread records may precede the structured child item
 * projection. Recover passive original start/final items only. Incremental raw
 * bytes have no universal durable replay cursor, so never append them a second
 * time to an existing structured stream. */
export function recoverCodexChildHistory(children: Map<string, CodexSubagentView>, events: readonly StoredEvent[]): void {
  const projected = new Map([...children].map(([id, child]) => [id, new Map([
    ...(child.commands ?? []).map(item => [key(item.nativeTurnId, item.itemId), item.incomplete !== true] as const),
    ...(child.items ?? []).map(item => [key(item.nativeTurnId, item.itemId), item.incomplete !== true] as const),
  ])]));
  for (const event of events) {
    if (event.kind !== 'internal' && event.kind !== 'unknown') continue;
    const native = object(event.native);
    const phase = native['method'] === 'item/started' ? 'started' : native['method'] === 'item/completed' ? 'completed' : undefined;
    if (phase === undefined) continue;
    const params = object(native['params']);
    const rawItem = params['item'];
    const threadId = params['threadId']; const turnId = params['turnId']; const item = object(rawItem); const itemId = item['id'];
    if (typeof threadId !== 'string' || typeof turnId !== 'string' || !turnId || typeof itemId !== 'string' || !itemId) continue;
    const child = children.get(threadId);
    const structured = projected.get(threadId)?.get(key(turnId, itemId));
    if (child === undefined || structured === true || structured === false && phase === 'started') continue;
    if (validCodexCommandItem(rawItem)) {
      child.commands = [...observeCodexSubagentCommand(child.commands ?? [], {}, { nativeTurnId: turnId, itemId, native: rawItem }, phase)];
      continue;
    }
    let kind: CodexChildItemKind; let data: unknown;
    if (item['type'] === 'reasoning' && Array.isArray(item['summary']) && item['summary'].every(part => typeof part === 'string')
      && Array.isArray(item['content']) && item['content'].every(part => typeof part === 'string')) {
      kind = 'reasoning'; data = { text: item['summary'].join('\n'), nativeContent: item['content'].map((text, index) => ({ index, text })) };
    } else if (item['type'] === 'plan' && typeof item['text'] === 'string') {
      kind = 'plan'; data = { text: item['text'], items: [] };
    } else if (item['type'] === 'mcpToolCall' || item['type'] === 'dynamicToolCall') {
      kind = 'tool.call'; data = { name: item['type'], input: item,
        status: item['status'] === 'inProgress' ? 'running' : item['status'] === 'completed' ? 'completed' : item['status'] === 'failed' ? 'failed' : 'unknown' };
    } else continue;
    child.items = observeCodexChildItem(child.items ?? [], {}, { nativeTurnId: turnId, itemId, kind, data,
      ...(kind === 'reasoning' ? { summary: item['summary'] } : {}) }, phase);
  }
}
