/** 65,536 UTF-16 units occupy at most 256 KiB when encoded as UTF-8. */
export const LIVE_FIELD_LIMIT = 65_536;
export type StreamTruncation = Partial<Record<'text' | 'outputTail', number>>;
interface StreamingItem { data: unknown; truncated?: StreamTruncation }

/** Only the disposable live projection is bounded; journal/native data stays intact. */
export function boundStreamingItem(item: StreamingItem): void {
  if (item.data === null || typeof item.data !== 'object') return;
  const data = { ...item.data } as Record<string, unknown>;
  for (const field of ['text', 'outputTail'] as const) {
    const value = data[field];
    if (typeof value !== 'string' || value.length <= LIVE_FIELD_LIMIT) continue;
    let start = value.length - LIVE_FIELD_LIMIT;
    const code = value.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start++;
    data[field] = value.slice(start);
    item.truncated = { ...item.truncated, [field]: (item.truncated?.[field] ?? 0) + start };
  }
  item.data = data;
}

export function appendStreamingItem(item: StreamingItem, field: 'text' | 'output', append: string): void {
  const key = field === 'text' ? 'text' : 'outputTail';
  const data = item.data !== null && typeof item.data === 'object' ? item.data as Record<string, unknown> : {};
  item.data = { ...data, [key]: (typeof data[key] === 'string' ? data[key] : '') + append };
  boundStreamingItem(item);
}

/** A native full final remains authoritative; this bounds an adapter's draft only. */
export function liveTextTail(value: string): { text: string; omitted: number } {
  if (value.length <= LIVE_FIELD_LIMIT) return { text: value, omitted: 0 };
  let start = value.length - LIVE_FIELD_LIMIT;
  const code = value.charCodeAt(start); if (code >= 0xdc00 && code <= 0xdfff) start++;
  return { text: value.slice(start), omitted: start };
}
