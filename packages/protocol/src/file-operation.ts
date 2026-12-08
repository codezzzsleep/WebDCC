import type { EventData, StoredEvent } from './events.js';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Codex's explicit refusal means no command or proposed patch was applied.
 * Read the original item so older successful-looking rows remain recoverable. */
export function nativeOperationDeclined(event: Pick<StoredEvent, 'kind' | 'native'>): boolean {
  const native = record(event.native);
  return native['status'] === 'declined' && (event.kind === 'command' && native['type'] === 'commandExecution'
    || event.kind === 'file.change' && native['type'] === 'fileChange');
}

/** Read older events from their own native tool result; never use a sibling
 * failed result in the same SDK message as evidence for this operation. */
export function failedFileOperation(event: StoredEvent): boolean {
  if (event.kind !== 'file.read' && event.kind !== 'file.change' && event.kind !== 'turn.diff') return false;
  if (nativeOperationDeclined(event)) return true;
  if (record(event.data)['status'] === 'failed') return true;
  const native = record(event.native);
  if (native['type'] === 'tool/result' && record(record(native['data'])['message'])['isError'] === true) return true;
  const content = record(native['message'])['content'];
  return Array.isArray(content) && content.map(record).some(block => block['type'] === 'tool_result'
    && event.itemKey === `tool-${String(block['tool_use_id'])}` && block['is_error'] === true);
}

export function fileOperationError(event: StoredEvent): string | undefined {
  const data = record(event.data);
  if (typeof data['error'] === 'string') return data['error'];
  if (!failedFileOperation(event)) return undefined;
  const native = record(event.native);
  const dsh = record(record(native['data'])['message'])['content'];
  if (Array.isArray(dsh)) return dsh.map(part => String(record(part)['text'] ?? '')).join('');
  const content = record(native['message'])['content'];
  const block = Array.isArray(content) ? content.map(record).find(part => event.itemKey === `tool-${String(part['tool_use_id'])}`) : undefined;
  if (typeof block?.['content'] === 'string') return block['content'];
  return undefined;
}

/** Recover native rename identity for older projections without changing the
 * retained event or treating missing text diffs as a save failure. */
export function nativeFileChanges(event: Pick<StoredEvent, 'kind' | 'data' | 'native' | 'itemKey'>): EventData['file.change']['changes'] {
  if (event.kind !== 'file.change' && event.kind !== 'turn.diff') return [];
  const changes = (event.data as EventData['file.change']).changes ?? [];
  const source = record(event.native);
  if (event.kind === 'turn.diff' && typeof source['diff'] === 'string') {
    const renames = new Map<string, string>(); let from: string | undefined;
    for (const line of source['diff'].split('\n')) {
      if (line.startsWith('diff --git ')) from = undefined;
      else if (line.startsWith('rename from ')) from = line.slice('rename from '.length);
      else if (line.startsWith('rename to ') && from !== undefined) renames.set(line.slice('rename to '.length), from);
    }
    return changes.map(change => change.previousPath !== undefined || !renames.has(change.path) ? change : { ...change, previousPath: renames.get(change.path)! });
  }
  const original = source['type'] === 'fileChange' ? source : record(record(source['params'])['item']);
  const item = original['type'] === 'fileChange' ? original
    : Array.isArray(source['items']) ? source['items'].map(record).find(candidate => candidate['type'] === 'fileChange' && candidate['id'] === event.itemKey) ?? {} : {};
  const native = Array.isArray(item['changes']) ? item['changes'].map(record) : [];
  return changes.map(change => {
    const raw = native.find(candidate => candidate['path'] === (change.previousPath ?? change.path)
      || record(candidate['kind'])['move_path'] === change.path);
    const kind = record(raw?.['kind']); const target = kind['move_path'];
    const moved = kind['type'] === 'update' && typeof target === 'string' && target !== '' && typeof raw?.['path'] === 'string' && target !== raw['path'];
    return { ...change, ...(moved ? { path: target as string, previousPath: raw?.['path'] as string } : {}),
      ...(change.diff === undefined && change.diffFileId === undefined && change.note === undefined ? { note: '原生未提供可显示的文本差异' } : {}) };
  });
}
