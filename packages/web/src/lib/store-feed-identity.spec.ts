import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@webdcc/protocol';
import type { SyncConnectionOptions } from './connection.js';

const mocks = vi.hoisted(() => ({ options: [] as SyncConnectionOptions[], detail: vi.fn(), events: vi.fn(),
  getEvents: vi.fn(), getMeta: vi.fn(), putEvents: vi.fn(), subscribe: vi.fn() }));
vi.mock('./connection.js', () => ({ SyncConnection: class {
  constructor(options: SyncConnectionOptions) { mocks.options.push(options); }
  subscribe = mocks.subscribe; unsubscribe = vi.fn();
} }));
vi.mock('./api.js', () => ({ api: { queue: vi.fn().mockResolvedValue({ inputs: [], revision: 0 }), session: mocks.detail, events: mocks.events } }));
vi.mock('./db.js', () => ({ cache: { getEvents: mocks.getEvents, getMeta: mocks.getMeta, putEvents: mocks.putEvents,
  putSession: vi.fn().mockResolvedValue(undefined), setMeta: vi.fn().mockResolvedValue(undefined) } }));
import { AppStore } from './store.js';

beforeEach(() => {
  vi.useFakeTimers(); mocks.options.length = 0;
  mocks.detail.mockReset().mockResolvedValue({ id: 's', lastSeq: 0 });
  mocks.events.mockReset().mockResolvedValue({ events: [], hasMore: false });
  mocks.getEvents.mockReset().mockResolvedValue([]); mocks.getMeta.mockReset().mockResolvedValue(undefined);
  mocks.putEvents.mockReset().mockResolvedValue(undefined); mocks.subscribe.mockClear();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('keeps the server agent when a feed patch creates the session while its detail is still loading', async () => {
  let release!: (detail: unknown) => void;
  mocks.detail.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const store = new AppStore();
  const feed = (message: ServerMessage): void => { mocks.options.at(-1)!.onMessage(message); };
  const loading = store.ensureSession('s');
  await vi.advanceTimersByTimeAsync(0);
  // Provider 切换这类补丁不带 agent，详情到达前只能先造一个身份未知的会话。
  feed({ op: 'feed', feedSeq: 1, sessionId: 's', patch: { providerId: 'p1', model: 'fixture', nativeId: 'native-source' } });
  release({ id: 's', workspaceId: 'w', agent: 'codex', providerId: 'p1', model: 'fixture', status: 'idle', lastSeq: 0, updatedAt: new Date(0).toISOString() });
  await loading;
  expect(store.getSession('s')?.agent).toBe('codex');
  expect(store.getSession('s')?.workspaceId).toBe('w');
  expect(store.getSession('s')?.providerId).toBe('p1');
});
