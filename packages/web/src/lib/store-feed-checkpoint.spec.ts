import { expect, it, vi } from 'vitest';
import type { SyncConnectionOptions } from './connection.js';
const mocks = vi.hoisted(() => ({ options: [] as SyncConnectionOptions[], resetFeed: vi.fn(), putSession: vi.fn(), setMeta: vi.fn(), putFeedCheckpoint: vi.fn(), getSessions: vi.fn(), getMeta: vi.fn(), getEvents: vi.fn().mockResolvedValue([]), session: vi.fn(), start: vi.fn() }));
vi.mock('./connection.js', () => ({ SyncConnection: class {
  constructor(options: SyncConnectionOptions) { mocks.options.push(options); } start = mocks.start; subscribe() {} unsubscribe() {} sendCommand() {}
} }));
vi.mock('./api.js', () => ({ api: { session: mocks.session, queue: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('./db.js', () => ({ cache: { resetFeed: mocks.resetFeed, putSession: mocks.putSession, setMeta: mocks.setMeta, putFeedCheckpoint: mocks.putFeedCheckpoint, getSessions: mocks.getSessions, getMeta: mocks.getMeta, getEvents: mocks.getEvents,
  getFeedCheckpoint: async () => ({ sessions: await mocks.getSessions(), feedSeq: await mocks.getMeta('feedSeq'), checkpoint: await mocks.getMeta('feedCheckpoint') }) } }));
import { AppStore } from './store.js';

it('a new server epoch replaces a higher feed cursor after an old cache write settles', async () => {
  let release!: () => void;
  mocks.putFeedCheckpoint.mockReset().mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; })).mockResolvedValue(undefined);
  mocks.resetFeed.mockReset().mockResolvedValue(undefined);
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  connection.onMessage({ op: 'feed', feedSeq: 100, sessionId: 'old', patch: { title: 'obsolete' } });
  await vi.waitFor(() => expect(mocks.putFeedCheckpoint).toHaveBeenCalledOnce());
  connection.onMessage({ op: 'feed-reset', epoch: 'new-server' });
  connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: 'current', patch: { title: 'restored database' } });
  expect(store.getSession('old')).toBeUndefined(); expect(store.getSession('current')?.title).toBe('restored database');
  expect(connection.getFeedAfter()).toBe(0); expect(connection.getFeedEpoch?.()).toBe('new-server');
  release();
  await vi.waitFor(() => expect(connection.getFeedAfter()).toBe(1));
  expect(mocks.resetFeed).toHaveBeenCalledWith('new-server');
  expect(mocks.putFeedCheckpoint).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'current' })], 1, 'new-server');
});

it('a failed feed reset cannot certify a new epoch checkpoint and a later feed retries it', async () => {
  mocks.putFeedCheckpoint.mockReset().mockResolvedValue(undefined);
  mocks.resetFeed.mockReset().mockRejectedValueOnce(new Error('blocked')).mockRejectedValueOnce(new Error('blocked')).mockResolvedValue(undefined);
  new AppStore(); const connection = mocks.options.at(-1)!;
  connection.onMessage({ op: 'feed-reset', epoch: 'new-server' });
  connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: 'current', patch: { title: 'restored' } });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(connection.getFeedAfter()).toBe(0); expect(mocks.putFeedCheckpoint).not.toHaveBeenCalled();
  connection.onMessage({ op: 'feed', feedSeq: 2, sessionId: 'current', patch: { title: 'updated' } });
  await vi.waitFor(() => expect(connection.getFeedAfter()).toBe(2));
});

it('a received feed patch cannot become the reconnect checkpoint before its session state commits', async () => {
  let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
  mocks.putSession.mockReturnValue(pending); mocks.setMeta.mockResolvedValue(undefined); mocks.putFeedCheckpoint.mockReturnValue(pending);
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  try {
    connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: 'original-session', patch: { created: true, agent: 'codex', workspaceId: 'original-workspace', title: 'original title' } });
    expect(store.getSession('original-session')?.title).toBe('original title');
    expect(connection.getFeedAfter()).toBe(0);
    release(); await new Promise(resolve => setTimeout(resolve, 0)); expect(connection.getFeedAfter()).toBe(1);
  } finally { release(); }
});

it.each(['legacy', 'old-order', 'valid', 'wrong-version', 'wrong-sequence', 'empty-cache', 'invalid-sequence'] as const)('%s cached checkpoint is trusted only with an atomic marker and available session state', async kind => {
  const sequence = kind === 'invalid-sequence' ? -10 : 10;
  const formatVersion = kind === 'wrong-version' ? 99 : kind === 'old-order' ? 2 : 3;
  const checkpoint = kind === 'legacy' ? undefined : { formatVersion, feedSeq: kind === 'wrong-sequence' ? 9 : sequence };
  mocks.getSessions.mockResolvedValue(kind === 'empty-cache' ? [] : [{ id: 'cached-session', workspaceId: 'original', agent: 'codex', title: 'original title', status: 'idle', updatedAt: '2026-11-17', lastUsedAt: '2026-11-18' }]);
  mocks.getMeta.mockImplementation(async key => key === 'feedSeq' ? sequence : checkpoint); mocks.putFeedCheckpoint.mockResolvedValue(undefined);
  vi.stubGlobal('document', { addEventListener: vi.fn(), visibilityState: 'visible' }); vi.stubGlobal('window', { addEventListener: vi.fn() });
  try {
    const store = new AppStore(); await store.init(); const connection = mocks.options.at(-1)!;
    expect(connection.getFeedAfter()).toBe(kind === 'valid' ? 10 : 0);
    if (kind !== 'empty-cache') expect(store.getSession('cached-session')?.title).toBe('original title');
    if (kind === 'old-order') expect(store.getSession('cached-session')?.lastUsedAt).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});

it('same-page replay after a failed checkpoint cannot roll back model/native identity and can persist the already received state', async () => {
  mocks.putFeedCheckpoint.mockRejectedValue(new Error('transaction failed'));
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  const first = { op: 'feed' as const, feedSeq: 1, sessionId: 'replay-session', patch: { created: true, agent: 'codex' as const, workspaceId: 'original', model: 'old-model', nativeId: 'old-native' } };
  connection.onMessage(first); await new Promise(resolve => setTimeout(resolve, 0));
  connection.onMessage({ ...first, feedSeq: 2, patch: { model: 'current-model', nativeId: 'current-native' } }); await new Promise(resolve => setTimeout(resolve, 0));
  expect(connection.getFeedAfter()).toBe(0); mocks.putFeedCheckpoint.mockResolvedValue(undefined);
  connection.onMessage(first); await new Promise(resolve => setTimeout(resolve, 0));
  expect(store.getSession('replay-session')).toMatchObject({ model: 'current-model', nativeId: 'current-native' });
  expect(connection.getFeedAfter()).toBe(2);
});

it.each(['codex', 'claude-code', 'dsh'] as const)('%s replay preserves current permissions and unread state while repairing its failed checkpoint', async agent => {
  mocks.putFeedCheckpoint.mockRejectedValue(new Error('transaction failed'));
  const store = new AppStore(); const connection = mocks.options.at(-1)!;
  const originalPermissions = { requested: null, effective: null, phase: 'inherit' as const, revision: 1 };
  const currentPermissions = { requested: null, effective: 'native-observation', phase: 'observed' as const, revision: 9, policy: { opaque: [false, 0, 'original'] } };
  connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: agent, patch: { created: true, agent, status: 'idle', model: 'old', nativeId: 'old-native', permissions: originalPermissions } });
  await new Promise(resolve => setTimeout(resolve, 0));
  const waiting = { op: 'feed' as const, feedSeq: 2, sessionId: agent, patch: { status: 'waiting' as const, model: 'old', nativeId: 'old-native', permissions: originalPermissions } };
  connection.onMessage(waiting); await new Promise(resolve => setTimeout(resolve, 0));
  connection.onMessage({ op: 'feed', feedSeq: 3, sessionId: agent, patch: { status: 'running', model: 'current', nativeId: 'current-native', permissions: currentPermissions } });
  await new Promise(resolve => setTimeout(resolve, 0)); expect(store.unread.get(agent)).toBe(1);
  mocks.putFeedCheckpoint.mockResolvedValue(undefined);
  for (let i = 0; i < 10; i++) connection.onMessage(waiting);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(store.getSession(agent)).toMatchObject({ agent, status: 'running', model: 'current', nativeId: 'current-native', permissions: currentPermissions });
  expect(store.unread.get(agent)).toBe(1); expect(connection.getFeedAfter()).toBe(3);
  expect(mocks.putFeedCheckpoint).toHaveBeenLastCalledWith([expect.objectContaining({ id: agent, nativeId: 'current-native', permissions: currentPermissions })], 3);
});

it('re-reads the open session detail after sparse feed replay discards an earlier hydration', async () => {
  mocks.getMeta.mockReset().mockResolvedValue(undefined);
  mocks.resetFeed.mockReset().mockResolvedValue(undefined);
  mocks.putFeedCheckpoint.mockReset().mockResolvedValue(undefined);
  mocks.session.mockReset().mockResolvedValue({
    id: 'open-session', workspaceId: 'workspace', agent: 'codex', status: 'idle',
    title: 'Current title', nativeId: 'current-native', lastSeq: 0,
  });
  const store = new AppStore();
  const connection = mocks.options.at(-1)!;
  store.setCurrentSession('open-session');
  await store.ensureSession('open-session');
  expect(store.getSession('open-session')?.nativeId).toBe('current-native');

  connection.onMessage({ op: 'feed-reset', epoch: 'new-feed' });
  connection.onMessage({ op: 'feed', feedSeq: 1, sessionId: 'open-session', patch: { status: 'idle', agent: 'codex' } });

  await vi.waitFor(() => expect(store.getSession('open-session')).toMatchObject({
    nativeId: 'current-native', title: 'Current title',
  }));
  expect(mocks.session).toHaveBeenCalledTimes(2);
});
