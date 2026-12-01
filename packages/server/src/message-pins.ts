import { messagePinKey, type MessagePin, type MessagePins } from '@webdcc/protocol';
import type { Db } from './db.js';

type SavedPin = { turnId: string | null; itemKey: string; kind: MessagePin['kind']; pinnedAt: string };
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const settingsKey = (sessionId: string): string => `message-pins:${sessionId}`;
function read(db: Db, sessionId: string): SavedPin[] {
  if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) return fail(404, '会话不存在');
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(settingsKey(sessionId)) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as SavedPin[] : [];
}

/** Read only each pinned message's latest saved observation, never full history. */
export function readMessagePins(db: Db, sessionId: string): MessagePins {
  const pins = read(db, sessionId);
  const query = db.prepare(`SELECT seq, substr(COALESCE(json_extract(data, '$.text'), ''), 1, 240) AS text,
    length(COALESCE(json_extract(data, '$.text'), '')) > 240 AS truncated FROM events
    WHERE session_id = ? AND turn_id = ? AND item_key = ? AND kind = ? ORDER BY seq DESC LIMIT 1`);
  const entries = pins.flatMap(pin => {
    const row = query.get(sessionId, pin.turnId ?? '', pin.itemKey, pin.kind) as { seq: number; text: string; truncated: number } | undefined;
    return row ? [{ ...pin, ...row, key: messagePinKey(pin), truncated: !!row.truncated }] : [];
  });
  return { sessionId, entries };
}

export function setMessagePin(db: Db, sessionId: string, seq: number, pinned: boolean): MessagePins {
  if (!Number.isSafeInteger(seq) || seq < 1) return fail(400, '消息序号无效');
  return db.transaction(() => {
    const pins = read(db, sessionId);
    const row = db.prepare('SELECT turn_id, item_key, kind FROM events WHERE session_id = ? AND seq = ?').get(sessionId, seq) as
      { turn_id: string; item_key: string; kind: MessagePin['kind'] } | undefined;
    if (!row) return fail(404, '此会话中没有这条已保存消息');
    if (row.kind !== 'user.message' && row.kind !== 'assistant.message') return fail(400, '只能置顶用户消息或 Agent 回答');
    const source = { turnId: row.turn_id || null, itemKey: row.item_key, kind: row.kind };
    const key = messagePinKey(source), exists = pins.some(pin => messagePinKey(pin) === key);
    if (pinned && !exists && pins.length >= 100) return fail(409, '最多保留 100 条置顶，请先取消部分置顶');
    const next = pinned ? exists ? pins : [...pins, { ...source, pinnedAt: new Date().toISOString() }] : pins.filter(pin => messagePinKey(pin) !== key);
    db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(settingsKey(sessionId), JSON.stringify(next));
    return readMessagePins(db, sessionId);
  }).immediate();
}
