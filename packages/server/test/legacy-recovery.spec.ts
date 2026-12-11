import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';

async function makeTestDirectory(): Promise<string> {
  const root = process.env['WDCC_TEST_DATA_ROOT'] ?? tmpdir();
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, 'wdcc-legacy-recovery-'));
}

async function createLegacySession(db: ReturnType<typeof openDb>, store: Store, directory: string, name: string): Promise<string> {
  const workspacePath = join(directory, name);
  await mkdir(workspacePath, { recursive: true });
  const workspace = store.createWorkspace(name, workspacePath);
  const session = store.createSession({ workspaceId: workspace.id, agent: 'codex', title: name });
  db.prepare('UPDATE sessions SET native_id = ? WHERE id = ?').run(`legacy-${name}`, session.id);
  return session.id;
}

function appendTurnStart(store: Store, sessionId: string, turnId: string): void {
  store.appendEvent({ sessionId, turnId, itemKey: `start-${turnId}`, kind: 'turn.started', data: {} });
}

function appendTurnCompletion(store: Store, sessionId: string, turnId: string): void {
  store.appendEvent({ sessionId, turnId, itemKey: `complete-${turnId}`, kind: 'turn.completed',
    data: { status: 'completed', durationMs: 1 } });
}

function recoveringManager(store: Store, directory: string, sends: { count: number }): SessionManager {
  const manager = new SessionManager(store, { idleDisposeMin: 0, watchdogDataDir: directory });
  const adapter = new FakeAdapter({ id: 'codex' });
  adapter.send = async () => { sends.count += 1; };
  manager.registerAdapter(adapter);
  return manager;
}

it('blocks a journal-free legacy turn after database restart without reading unrelated conversation bodies', async () => {
  const directory = await makeTestDirectory();
  const databasePath = join(directory, 'legacy.sqlite');
  const marker = 'UNRELATED_HISTORY_BODY_MARKER:';
  let db = openDb(databasePath);
  let store = new Store(db);
  const sessionId = await createLegacySession(db, store, directory, 'unfinished');
  const insert = db.prepare('INSERT INTO events(session_id,seq,turn_id,item_key,kind,data,at) VALUES(?,?,?,?,?,?,?)');
  const body = JSON.stringify({ text: marker + 'x'.repeat(8192) });
  db.transaction(() => {
    for (let seq = 1; seq <= 2000; seq += 1) {
      insert.run(sessionId, seq, 'older', `message-${seq}`, 'assistant.message', body, new Date(0).toISOString());
    }
  })();
  db.prepare('UPDATE sessions SET last_seq = ? WHERE id = ?').run(2000, sessionId);
  appendTurnStart(store, sessionId, 'autonomous-turn');
  expect(store.journal.queue(sessionId)).toEqual([]);
  db.close();

  db = openDb(databasePath);
  store = new Store(db);
  const parse = JSON.parse;
  let parsedHistoryBodies = 0;
  const parser = vi.spyOn(JSON, 'parse').mockImplementation((text, ...rest) => {
    if (text.includes(marker)) parsedHistoryBodies += 1;
    return parse(text, ...rest);
  });
  const allEvents = vi.spyOn(store, 'allEvents').mockImplementation(() => {
    throw new Error('legacy recovery must not hydrate the complete event history');
  });
  const sends = { count: 0 };
  const manager = recoveringManager(store, directory, sends);
  try {
    await expect(manager.send(sessionId, { text: 'do not duplicate the old turn' })).rejects.toMatchObject({ code: 'uncertain' });
    expect(sends.count).toBe(0);
    expect(parsedHistoryBodies).toBe(0);
    expect(allEvents).not.toHaveBeenCalled();
    expect(store.eventsOfKinds(sessionId, ['notice'])).toContainEqual(expect.objectContaining({
      itemKey: 'turn-uncertain-autonomous-turn',
      turnId: 'autonomous-turn',
    }));
  } finally {
    parser.mockRestore();
    allEvents.mockRestore();
    await manager.disposeAll();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('ignores matching completed rounds while blocking only the latest unfinished round', async () => {
  const directory = await makeTestDirectory();
  const databasePath = join(directory, 'rounds.sqlite');
  let db = openDb(databasePath);
  let store = new Store(db);
  const completedSessionId = await createLegacySession(db, store, directory, 'completed');
  appendTurnStart(store, completedSessionId, 'completed-turn');
  appendTurnCompletion(store, completedSessionId, 'completed-turn');

  const multiRoundSessionId = await createLegacySession(db, store, directory, 'multi-round');
  appendTurnStart(store, multiRoundSessionId, 'older-turn');
  appendTurnCompletion(store, multiRoundSessionId, 'older-turn');
  appendTurnStart(store, multiRoundSessionId, 'current-turn');
  db.close();

  db = openDb(databasePath);
  store = new Store(db);
  const sends = { count: 0 };
  const manager = recoveringManager(store, directory, sends);
  try {
    await expect(manager.send(completedSessionId, { text: 'new work is allowed' })).resolves.toBeDefined();
    expect(sends.count).toBe(1);
    await expect(manager.send(multiRoundSessionId, { text: 'current work is uncertain' })).rejects.toMatchObject({ code: 'uncertain' });
    expect(sends.count).toBe(1);
    expect(store.eventsOfKinds(multiRoundSessionId, ['notice'])).toContainEqual(expect.objectContaining({
      itemKey: 'turn-uncertain-current-turn',
      turnId: 'current-turn',
    }));
    expect(store.eventsOfKinds(multiRoundSessionId, ['notice']).some(event => event.itemKey === 'turn-uncertain-older-turn')).toBe(false);
  } finally {
    await manager.disposeAll();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves an existing uncertainty notice and journal recovery across repeated startup', async () => {
  const directory = await makeTestDirectory();
  const databasePath = join(directory, 'repeated-startup.sqlite');
  let db = openDb(databasePath);
  let store = new Store(db);
  const legacySessionId = await createLegacySession(db, store, directory, 'legacy-notice');
  appendTurnStart(store, legacySessionId, 'noticed-turn');
  store.appendEvent({ sessionId: legacySessionId, turnId: 'noticed-turn', itemKey: 'turn-uncertain-noticed-turn',
    kind: 'notice', data: { level: 'warning', text: '上次原生执行结果待核对', nativeType: 'command-uncertain' } });

  const journalSessionId = await createLegacySession(db, store, directory, 'journal');
  store.journal.claim({ op: 'send', clientCommandId: 'unfinished-journal', sessionId: journalSessionId, text: 'accepted input' });
  store.journal.acquire('unfinished-journal');
  appendTurnStart(store, journalSessionId, 'journal-turn');
  db.close();

  const sends = { count: 0 };
  db = openDb(databasePath);
  store = new Store(db);
  let manager = recoveringManager(store, directory, sends);
  await manager.disposeAll();
  db.close();

  db = openDb(databasePath);
  store = new Store(db);
  manager = recoveringManager(store, directory, sends);
  try {
    expect(store.journal.get('unfinished-journal')?.state).toBe('uncertain');
    expect(store.eventsOfKinds(legacySessionId, ['notice']).filter(event => event.itemKey === 'turn-uncertain-noticed-turn')).toHaveLength(1);
    expect(store.eventsOfKinds(journalSessionId, ['notice']).filter(event => event.itemKey === 'turn-uncertain-journal-turn')).toHaveLength(1);
    await expect(manager.send(journalSessionId, { text: 'must not resend' })).rejects.toMatchObject({ code: 'uncertain' });
    expect(sends.count).toBe(0);
  } finally {
    await manager.disposeAll();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
