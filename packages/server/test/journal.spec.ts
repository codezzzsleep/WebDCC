import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import type { Command } from '@webdcc/protocol';
import { openDb } from '../src/db.js';
import { CommandJournal } from '../src/command-journal.js';
import { Store } from '../src/store.js';
import { FileStore } from '../src/files.js';
import { SessionManager } from '../src/manager.js';
import { CommandDispatcher } from '../src/dispatcher.js';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

function journalFixture() {
  const db = openDb(':memory:');
  const now = new Date().toISOString();
  db.prepare("INSERT INTO workspaces (id,name,path,created_at) VALUES ('w','test','/test',?)").run(now);
  for (const id of ['session', 'other']) {
    db.prepare("INSERT INTO sessions (id,workspace_id,agent,created_at,updated_at) VALUES (?,'w','codex',?,?)").run(id, now, now);
  }
  return { db, journal: new CommandJournal(db) };
}

it.each(['scoped', 'global'])('keeps interrupted steer admission out of ordinary draining and quarantines it on %s recovery', mode => {
  const { db, journal } = journalFixture();
  try {
    const steer = { text: 'only this turn', delivery: 'steer', expectedTurnId: 'parent' } as const;
    journal.claim({ op: 'send', clientCommandId: 'steer', sessionId: 'session', text: steer.text, intent: 'steer', expectedTurnId: 'parent' });
    journal.enqueue('steer', 'session', 'admission', steer);
    journal.enqueue('foreign', 'other', 'foreign-admission', steer);
    expect(journal.next('session')).toBeUndefined();
    expect(journal.beginInput('admission')).toBe(false);
    expect(journal.beginInput('admission', 'different')).toBe(false);
    journal.enqueue('ordinary', 'session', 'next', { text: 'later', delivery: 'queue' });
    expect(journal.next('session')?.commandId).toBe('ordinary');
    journal.recover(mode === 'scoped' ? ['session'] : undefined);
    expect(journal.get('steer')).toMatchObject({ state: 'uncertain', turnId: 'admission' });
    expect(journal.queue('session')).toMatchObject([{ state: 'uncertain', input: steer }, { state: 'queued' }]);
    expect(journal.queue('other')[0]?.state).toBe(mode === 'scoped' ? 'queued' : 'uncertain');
    expect(journal.next('session')).toBeUndefined();
    expect(journal.beginInput('admission', 'parent')).toBe(false);
    expect(db.prepare('SELECT count(*) AS count FROM native_input_ids').get()).toEqual({ count: 0 });
  } finally { db.close(); }
});

it('rolls back steer admission and its native identity together if persistence fails', () => {
  const { db, journal } = journalFixture();
  try {
    const steer = { text: 'update', delivery: 'steer', expectedTurnId: 'parent' } as const;
    journal.claim({ op: 'send', clientCommandId: 'steer', sessionId: 'session', text: steer.text, intent: 'steer', expectedTurnId: 'parent' });
    journal.acquire('steer');
    expect(() => journal.admitSteer('steer', 'session', 'admission', steer, 'parent', () => {
      expect(journal.nativeTargetTurn('admission')).toBe('parent');
      throw new Error('event write failed');
    })).toThrow('event write failed');
    expect(journal.queue('session')).toEqual([]);
    expect(journal.get('steer')).toMatchObject({ state: 'dispatching', turnId: null });
    expect(journal.nativeTargetTurn('admission')).toBeUndefined();
  } finally { db.close(); }
});

it('prunes only expired terminal receipts outside live queue, interaction and reconciliation references', () => {
  const { db, journal } = journalFixture();
  try {
    const states = ['received', 'queued', 'dispatching', 'native-accepted', 'uncertain', 'completed', 'failed', 'cancelled'] as const;
    const claim = (id: string, sessionId = 'session') => journal.claim({ op: 'send', clientCommandId: id, sessionId, text: id });
    for (const state of states) {
      claim(state);
      journal.acquire(state);
      journal.state(state, state, { receipt: state });
    }
    for (const id of ['parent', 'pending', 'interaction', 'preview']) {
      claim(id, id === 'preview' ? 'other' : 'session');
      if (id === 'parent' || id === 'pending') journal.enqueue(id, 'session', id, { text: id });
      if (id === 'parent') journal.inputState(id, 'completed');
      journal.state(id, 'completed', { receipt: id });
    }
    journal.admitSteer('steer', 'session', 'child', { text: 'update', delivery: 'steer', expectedTurnId: 'parent' }, 'parent', () => undefined);
    db.prepare(`INSERT INTO interactions (session_id,kind,id,group_id,state,revision,command_id,request)
      VALUES ('session','answer','question','question','uncertain',1,'interaction','{}')`).run();
    db.prepare(`INSERT INTO native_reconciliations (revision,session_id,native_id,observed_at,data) VALUES ('r','other','native',?,'{}')`).run(new Date().toISOString());
    db.prepare("UPDATE command_journal SET updated_at = '2000-01-01T00:00:00.000Z'").run();
    claim('recent'); journal.state('recent', 'completed', { receipt: 'recent' });
    expect(() => journal.pruneTerminal(-1)).toThrow(RangeError);
    expect(journal.pruneTerminal(7)).toBe(3);
    for (const id of ['completed', 'failed', 'cancelled']) expect(journal.get(id)).toBeUndefined();
    for (const id of [...states.slice(0, 5), 'recent', 'parent', 'pending', 'interaction', 'preview']) {
      expect(journal.get(id)?.result).toEqual({ receipt: id });
    }
    expect(db.prepare("SELECT 1 FROM app_settings WHERE key = 'command-execution:completed'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM app_settings WHERE key = 'command-execution:uncertain'").get()).toBeDefined();
    expect(journal.pruneTerminal()).toBe(0);
    journal.inputState('child', 'completed');
    db.exec("UPDATE native_reconciliations SET applied = 1; UPDATE interactions SET state = 'resolved'");
    expect(journal.pruneTerminal()).toBe(3);
    expect(journal.nativeTargetTurn('child')).toBe('parent');
  } finally { db.close(); }
});

it('NP-03 persists a native UUID independently of internal/watchdog command identifiers', async () => {
  const ctx = await createTestApp({ delayMs: 10 });
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    const adapter = ctx.manager.adapter('claude-code')!; const send = adapter.send.bind(adapter);
    let receivedId: string | undefined;
    adapter.send = async (id, input) => { receivedId = input.nativeRequestId; await send(id, input); };
    const commandId = 'watchdog:session:failed-turn:1';
    const sent = await ctx.manager.send(sessionId, { text: '  preserved text  ' }, commandId);
    expect(receivedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(receivedId).not.toBe(commandId);
    expect(ctx.store.journal.nativeRequestId(sent.turnId)).toBe(receivedId);
    expect(ctx.store.journal.nativeInput(sessionId, receivedId!)).toEqual({ commandId, turnId: sent.turnId });
    expect(ctx.store.journal.nativeInput('different-session', receivedId!)).toBeUndefined();
    expect(ctx.store.allEvents(sessionId).find(event => event.kind === 'user.message')?.data).toMatchObject({ clientCommandId: commandId, text: '  preserved text  ' });
  } finally { await ctx.close(); }
});

it('NP-03 concurrently accepts one command ID exactly once and returns 409 for a changed payload', async () => {
  const ctx = await createTestApp({ delayMs: 500 });
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const command = { op: 'send', sessionId, text: '并发的原文', clientCommandId: 'CONCURRENT' };
    const responses = await Promise.all(Array.from({ length: 20 }, () => ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command } })));
    expect(new Set(responses.map(response => response.body)).size).toBe(1);
    expect(ctx.store.allEvents(sessionId).filter(event => event.kind === 'user.message')).toHaveLength(1);
    expect(ctx.store.journal.queue(sessionId)).toHaveLength(1);
    const conflict = await ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command: { ...command, text: '不同正文' } } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ ok: false, code: 'command-conflict' });
  } finally { await ctx.close(); }
});

it('NP-03 retains ACKed text and attachments after SIGKILL and blocks blind replay of native-accepted input', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wdcc-journal-crash-'));
  const child = fork(join(import.meta.dirname, 'fixtures/queue-crash.ts'), [dataDir], { execArgv: ['--import', 'tsx'], env: { ...process.env, WDCC_TEST_HOOKS: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let errorOutput = '';
  child.stderr?.on('data', chunk => { errorOutput += String(chunk); });
  let db: ReturnType<typeof openDb> | undefined;
  let manager: SessionManager | undefined;
  try {
    const message = await Promise.race([once(child, 'message').then(([value]) => value as { sessionId: string; first: Command; fileId: string }), once(child, 'exit').then(() => { throw new Error(`Fixture exited: ${errorOutput}`); })]);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    db = openDb(join(dataDir, 'webdcc.db'));
    const store = new Store(db);
    manager = new SessionManager(store, { idleDisposeMin: 0 });
    const adapter = new FakeAdapter({ id: 'dsh' });
    let sends = 0;
    adapter.send = async () => { sends++; };
    manager.registerAdapter(adapter);
    const files = new FileStore(dataDir, store);
    const queue = store.journal.queue(message.sessionId);
    expect(queue.map(row => row.state)).toEqual(['uncertain', 'queued']);
    expect(queue[1]?.input.text).toBe('已确认的队列正文\r\n');
    expect(queue[1]?.input.images?.[0]?.fileId).toBe(message.fileId);
    expect((await files.readAll(message.fileId))?.buffer).toEqual(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nAAAAABJRU5ErkJggg==', 'base64'));
    expect(store.journal.get('CRASH-QUEUED')?.result).toMatchObject({ ok: true, value: { queued: true } });
    const dispatcher = new CommandDispatcher(store, manager, files);
    expect(await dispatcher.dispatch(message.first)).toMatchObject({ ok: false, code: 'uncertain' });
    expect(sends).toBe(0);
    store.journal.cancel(message.sessionId, 'CRASH-QUEUED');
    expect(store.journal.get('CRASH-QUEUED')?.state).toBe('cancelled');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await manager?.disposeAll();
    db?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
