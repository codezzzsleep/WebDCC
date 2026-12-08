import type { EventData } from './events.js';
import { isValidEventData } from './validate.js';

export type CodexChildItemKind = 'reasoning' | 'plan' | 'tool.call' | 'file.read' | 'file.change';
export interface CodexChildItem {
  nativeTurnId: string;
  itemId: string;
  kind: CodexChildItemKind;
  data: EventData[CodexChildItemKind];
  incomplete?: boolean;
  truncated?: boolean;
  summaryParts?: { index: number; text: string }[];
}
const MAX_TEXT = 128 * 1024;
const tail = (value: string): string => {
  const start = Math.max(0, value.length - MAX_TEXT);
  return value.slice(start > 0 && /[\uDC00-\uDFFF]/.test(value[start]!) ? start + 1 : start);
};
function boundedData(data: CodexChildItem['data']): { data: CodexChildItem['data']; truncated: boolean } {
  const result = structuredClone(data); let truncated = false;
  if ('text' in result && typeof result.text === 'string' && result.text.length > MAX_TEXT) { result.text = tail(result.text); truncated = true; }
  if ('nativeContent' in result && Array.isArray(result.nativeContent)) result.nativeContent = result.nativeContent.map(part => {
    if (part.text.length > MAX_TEXT) { truncated = true; return { ...part, text: tail(part.text) }; }
    return part;
  });
  return { data: result, truncated };
}

/** Passive child observations never admit work or infer item completion from a turn. */
export function observeCodexChildItem(items: readonly CodexChildItem[], turns: Readonly<Record<string, { status: string }>>, value: unknown, phase: 'started' | 'delta' | 'completed'): CodexChildItem[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [...items];
  const input = value as Record<string, unknown>;
  if (typeof input['nativeTurnId'] !== 'string' || !input['nativeTurnId'] || typeof input['itemId'] !== 'string' || !input['itemId']) return [...items];
  const nativeTurnId = input['nativeTurnId']; const itemId = input['itemId'];
  const previous = items.find(item => item.nativeTurnId === nativeTurnId && item.itemId === itemId);
  if (previous !== undefined && previous.incomplete !== true) return [...items];
  if (phase !== 'completed' && turns[nativeTurnId] !== undefined && turns[nativeTurnId]!.status !== 'inProgress') return [...items];
  let next: CodexChildItem;
  if (phase === 'delta') {
    if (typeof input['text'] !== 'string' || !['summary', 'content', 'plan'].includes(String(input['field']))) return [...items];
    const plan = input['field'] === 'plan';
    if (!plan && (!Number.isSafeInteger(input['index']) || Number(input['index']) < 0 || Number(input['index']) >= 128)) return [...items];
    const kind = plan ? 'plan' : 'reasoning';
    if (previous !== undefined && previous.kind !== kind) return [...items];
    const data = structuredClone(previous?.data ?? (plan ? { items: [], text: '' } : { text: '', nativeContent: [] }));
    let full: string;
    let summaryParts = previous?.summaryParts;
    if (input['field'] === 'content') {
      const reasoning = data as EventData['reasoning'];
      const parts = reasoning.nativeContent ?? []; const index = Number(input['index']);
      const part = parts.find(entry => entry.index === index); full = (part?.text ?? '') + input['text'];
      reasoning.nativeContent = [...parts.filter(entry => entry.index !== index), { index, text: tail(full) }].sort((a, b) => a.index - b.index);
    } else {
      if (!('text' in data)) return [...items];
      if (input['field'] === 'summary') {
        const index = Number(input['index']);
        const part = summaryParts?.find(entry => entry.index === index);
        full = (part?.text ?? '') + input['text'];
        summaryParts = [...(summaryParts ?? []).filter(entry => entry.index !== index), { index, text: tail(full) }].sort((a, b) => a.index - b.index);
        const summaryText = summaryParts.map(entry => entry.text).join('\n');
        data.text = tail(summaryText);
        if (summaryText.length > MAX_TEXT) full = summaryText;
      } else { full = (data.text ?? '') + input['text']; data.text = tail(full); }
    }
    next = { nativeTurnId, itemId, kind, data, incomplete: true, ...(summaryParts === undefined ? {} : { summaryParts }), ...(previous?.truncated || full.length > MAX_TEXT ? { truncated: true } : {}) };
  } else {
    const kind = input['kind']; const data = input['data'];
    if (!['reasoning', 'plan', 'tool.call', 'file.read', 'file.change'].includes(String(kind)) || !isValidEventData(kind as CodexChildItemKind, data)) return [...items];
    if (phase === 'started' && previous !== undefined) return [...items];
    const bounded = boundedData(data as CodexChildItem['data']);
    const summary = kind === 'reasoning' && Array.isArray(input['summary']) ? input['summary'].flatMap((text, index) => typeof text === 'string' && index < 128 ? [{ index, text: tail(text) }] : []) : undefined;
    next = { nativeTurnId, itemId, kind: kind as CodexChildItemKind, data: bounded.data, ...(summary === undefined ? {} : { summaryParts: summary }),
      ...(phase === 'started' ? { incomplete: true } : {}), ...(bounded.truncated ? { truncated: true } : {}) };
  }
  const index = items.findIndex(item => item.nativeTurnId === nativeTurnId && item.itemId === itemId);
  if (index < 0) return [...items, next];
  return items.map((item, position) => position === index ? next : item);
}
