import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import type { AdapterEvent } from '@webdcc/protocol';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';

const LIMIT = 65_536;
const large = 'prefix:' + '🙂汉字'.repeat(20_000) + ':suffix';
function evidence(name: string, value: unknown) {
  const root = process.env['REVIEW_EVIDENCE'];
  if (root) writeFileSync(join(root, name + '.json'), JSON.stringify(value, null, 2) + '\n');
}
async function fixture() {
  const db = openDb(':memory:'); const store = new Store(db);
  const manager = new SessionManager(store, { idleDisposeMin: 0 });
  const adapter = new FakeAdapter({ id: 'codex' });
  let emit!: (sessionId: string, event: AdapterEvent) => void;
  adapter.onEvent = callback => { emit = callback; };
  adapter.send = async () => undefined; adapter.dispose = async () => undefined;
  manager.registerAdapter(adapter);
  const updates: unknown[] = [];
  manager.setHooks({ onFeed() {}, onEvent() {}, onDelta() {}, onStatus() {}, onUpdate(_sid, _key, data) { updates.push(structuredClone(data)); } });
  const workspace = store.createWorkspace('isolated-preview-review', process.env['TMPDIR'] || tmpdir());
  const session = await manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
  const sent = await manager.send(session.id, { text: 'isolated review input' });
  const identity = manager.getRuntime(session.id)!.identity;
  const publish = (event: AdapterEvent) => emit(session.id, { ...event, runtime: identity });
  publish({ type: 'turn.start', nativeTurnId: 'review-native-turn' });
  return { db, store, manager, updates, sessionId: session.id, turnId: sent.turnId, publish, close: async () => { await manager.disposeAll(); db.close(); } };
}
function content(field: 'text' | 'outputTail', value: string) {
  return field === 'text' ? { text: value } : { command: 'isolated-print', status: 'running' as const, outputTail: value };
}
function valueOf(data: unknown, field: string): string {
  const payload = data as { data?: Record<string, unknown> };
  return String((payload.data ?? data as Record<string, unknown>)[field]);
}
function assertWindow(value: string) {
  expect(value.length).toBeLessThanOrEqual(LIMIT);
  expect(Buffer.byteLength(value)).toBeLessThanOrEqual(256 * 1024);
  expect(value.endsWith(':suffix')).toBe(true);
  expect(value.charCodeAt(0) < 0xdc00 || value.charCodeAt(0) > 0xdfff).toBe(true);
}

it.each(['text', 'outputTail'] as const)('start, append and reconnect snapshot bound %s without mutating original source', async field => {
  const ctx = await fixture();
  try {
    const data = content(field, large);
    ctx.publish({ type: 'item.start', itemKey: 'preview', kind: field === 'text' ? 'reasoning' : 'command', data });
    assertWindow(valueOf(ctx.updates.at(-1), field));
    assertWindow(valueOf(ctx.manager.hotSnapshot(ctx.sessionId).items[0]?.data, field));
    expect(valueOf(data, field)).toBe(large);
    ctx.publish({ type: 'item.delta', itemKey: 'preview', field: field === 'text' ? 'text' : 'output', append: '🙂汉字'.repeat(20_000) + ':suffix' });
    const snapshot = ctx.manager.hotSnapshot(ctx.sessionId);
    const live = valueOf(snapshot.items[0]?.data, field);
    evidence('start-append-snapshot-' + field, { originalUnits: large.length, liveUnits: live.length, liveBytes: Buffer.byteLength(live), firstUnit: live.charCodeAt(0), snapshotMetadata: snapshot.items[0]?.truncated });
    assertWindow(live);
    expect(snapshot.items[0]?.truncated?.[field]).toBeGreaterThan(0);
  } finally { await ctx.close(); }
});

it.each(['text', 'outputTail'] as const)('full item.update publishes bounded %s on the actual manager hook', async field => {
  const ctx = await fixture();
  try {
    ctx.publish({ type: 'item.start', itemKey: 'preview', kind: field === 'text' ? 'reasoning' : 'command', data: content(field, 'short') });
    const raw = content(field, large);
    ctx.publish({ type: 'item.update', itemKey: 'preview', data: raw });
    const transmitted = valueOf(ctx.updates.at(-1), field);
    const hot = valueOf(ctx.manager.hotSnapshot(ctx.sessionId).items[0]?.data, field);
    evidence('full-update-wire-' + field, { originalUnits: large.length, transmittedUnits: transmitted.length, snapshotUnits: hot.length, transmittedIsRaw: transmitted === large, snapshotTruncated: ctx.manager.hotSnapshot(ctx.sessionId).items[0]?.truncated });
    expect(valueOf(raw, field)).toBe(large);
    assertWindow(hot);
    assertWindow(transmitted);
  } finally { await ctx.close(); }
});

it('completed durable reasoning remains full after a truncated live preview', async () => {
  const ctx = await fixture();
  try {
    ctx.publish({ type: 'item.start', itemKey: 'preview', kind: 'reasoning', data: { text: large } });
    ctx.publish({ type: 'item.complete', itemKey: 'preview', kind: 'reasoning', data: { text: large } });
    const durable = ctx.store.allEvents(ctx.sessionId).find(event => event.itemKey === 'preview' && event.kind === 'reasoning');
    evidence('completed-durable-full', { originalUnits: large.length, durableUnits: (durable?.data as { text: string })?.text.length, hotItemsAfterComplete: ctx.manager.hotItems(ctx.sessionId).length });
    expect(durable?.data).toEqual({ text: large });
    expect(ctx.manager.hotItems(ctx.sessionId)).toHaveLength(0);
  } finally { await ctx.close(); }
});
