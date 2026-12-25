import { once, type EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from '@playwright/test';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import type * as db from '../packages/web/src/lib/db.js';

const browserOptions = { headless: true, executablePath: process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'] };

it('two tabs compare persisted metadata and reject stale checkpoint writers within the same transaction', async () => {
  const bundle = await build({ entryPoints: ['packages/web/src/lib/db.ts'], bundle: true, write: false, format: 'iife', globalName: 'feedLib' });
  const browser = await chromium.launch(browserOptions);
  try {
    const context = await browser.newContext();
    await context.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
    for (const page of [first, second]) {
      await page.goto('http://localhost/');
      await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    }
    const session = { id: 'shared', workspaceId: 'workspace', agent: 'codex', status: 'running', title: 'current', updatedAt: '2026-01-01',
      permissions: { requested: null, effective: null, phase: 'inherit' as const, revision: 6 },
      historyProjection: { revision: 4, excludedTurnIds: ['excluded'] } };
    const stale = { ...session, title: 'old', status: 'idle', updatedAt: '2027-01-01',
      permissions: { ...session.permissions, revision: 3 }, historyProjection: { revision: 2, excludedTurnIds: [] } };
    await first.evaluate(row => feedLib.cache.putFeedCheckpoint([row], 10, 'epoch-a'), session);
    await expect(second.evaluate(row => feedLib.cache.putFeedCheckpoint([row, { ...row, id: 'invalid', title: () => 0 } as unknown as typeof row],
      12, 'epoch-a'), stale)).rejects.toThrow(/clone/i);
    await second.evaluate(async row => {
      await feedLib.cache.putSession({ ...row, lastSeq: 20 });
      await feedLib.cache.putFeedCheckpoint([row], 8, 'epoch-a');
      await feedLib.cache.resetFeed('epoch-a');
    }, stale);
    const read = () => first.evaluate(() => feedLib.cache.getFeedCheckpoint());
    expect(await read()).toMatchObject({ feedSeq: 10, checkpoint: { formatVersion: 3, feedSeq: 10, epoch: 'epoch-a' },
      sessions: [{ ...session, lastSeq: 20 }] });
    await second.evaluate(row => feedLib.cache.putSession({ ...row, historyProjection: { revision: 7, excludedTurnIds: [] } }), stale);
    await first.evaluate(row => feedLib.cache.putFeedCheckpoint([{ ...row, title: 'new' }], 11, 'epoch-a'), stale);
    expect((await read()).sessions[0]).toMatchObject({ title: 'new', permissions: { revision: 6 }, historyProjection: { revision: 7 } });
    await second.evaluate(() => feedLib.cache.resetFeed('epoch-b'));
    await expect(first.evaluate(row => feedLib.cache.putFeedCheckpoint([row], 12, 'epoch-a'), stale)).rejects.toThrow('epoch changed');
    expect(await read()).toEqual({ sessions: [], feedSeq: 0, checkpoint: { formatVersion: 3, feedSeq: 0, epoch: 'epoch-b' } });
  } finally { await browser.close(); }
});

declare const feedLib: typeof db;

const readCache = `(async () => {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('webdcc', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try { return await new Promise((resolve, reject) => {
    const transaction = database.transaction(['sessions', 'meta'], 'readonly');
    const sessions = transaction.objectStore('sessions').getAll(); const sequence = transaction.objectStore('meta').get('feedSeq');
    transaction.oncomplete = () => resolve({ sessions: sessions.result, feedSeq: sequence.result ?? 0 }); transaction.onabort = () => reject(transaction.error);
  }); } finally { database.close(); }
})()`;

it('actual IndexedDB session abort and own Chromium SIGKILL cannot checkpoint feed metadata beyond its session state', async () => {
  const { createSourceTestApp } = await import('./helpers.js');
  const directory = await mkdtemp(join(tmpdir(), 'wdcc-feed-checkpoint-')); const profile = join(directory, 'isolated-browser'); const ctx = await createSourceTestApp();
  let context: BrowserContext | undefined; const evidence = process.env['WDCC_FEED_CHECKPOINT_EVIDENCE_DIR'];
  try {
    const workspace = ctx.store.createWorkspace('Feed cache checkpoint', ctx.dataDir); await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing listener'); const base = `http://127.0.0.1:${address.port}`;
    context = await chromium.launchPersistentContext(profile, browserOptions); const version = context.browser()!.version();
    await context.addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await context.addInitScript({ content: `(() => {
      localStorage.setItem('wdcc-test-abort-session-cache', '1'); window.__feedCacheAborts = [];
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(...args) {
        const request = Reflect.apply(original, this, args);
        if (this.name === 'sessions' && localStorage.getItem('wdcc-test-abort-session-cache') === '1') {
          window.__feedCacheAborts.push({ stores: Array.from(this.transaction.objectStoreNames), id: args[0]?.id }); this.transaction.abort();
        }
        return request;
      };
    })();` });
    const page = context.pages()[0]!; const frames: unknown[] = []; const hello: unknown[] = []; const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message)); page.on('websocket', socket => {
      socket.on('framereceived', frame => { const item = JSON.parse(String(frame.payload)) as { op?: string }; if (item.op === 'feed') frames.push(item); });
      socket.on('framesent', frame => { const item = JSON.parse(String(frame.payload)) as { op?: string }; if (item.op === 'hello') hello.push(item); });
    });
    await page.goto(base); await expect.poll(() => hello.length).toBeGreaterThan(0);
    const sessions: { id: string; agent: string; nativeId: string }[] = [];
    for (const agent of ['codex', 'claude-code', 'dsh'] as const) {
      const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent }); sessions.push({ id: session.id, agent: session.agent, nativeId: session.nativeId! });
      await expect.poll(() => page.locator(`a[href="/s/${session.id}"]`).count()).toBeGreaterThan(0);
    }
    await expect.poll(() => page.evaluate('window.__feedCacheAborts.length')).toBeGreaterThan(0);
    for (const session of sessions) {
      await ctx.manager.rename(session.id, `Current ${session.agent}`);
      await expect.poll(() => page.locator(`a[href="/s/${session.id}"]`).textContent()).toContain(`Current ${session.agent}`);
    }
    // Close only this fixture's server sockets and observe the actual
    // same-page reconnect replay while all session cache writes still fail.
    const oldHelloCount = hello.length; const oldFrameCount = frames.length;
    for (const socket of ctx.app.websocketServer.clients) socket.close(1012, 'fixture reconnect');
    await expect.poll(() => hello.length).toBeGreaterThan(oldHelloCount);
    await expect.poll(() => frames.length).toBeGreaterThan(oldFrameCount);
    expect((hello.at(-1) as { feedAfter: number }).feedAfter).toBe(0);
    for (const session of sessions) await expect.poll(() => page.locator(`a[href="/s/${session.id}"]`).textContent()).toContain(`Current ${session.agent}`);
    const beforeCache = await page.evaluate(readCache) as { sessions: { id: string }[]; feedSeq: number };
    expect(beforeCache.feedSeq).toBe(0); expect(beforeCache.sessions).toEqual([]);
    const before = { sessions, beforeCache, hello, frames, errors, version, samePageReplay: { oldHelloCount, oldFrameCount, replayedFrames: frames.length - oldFrameCount }, aborted: await page.evaluate('window.__feedCacheAborts'), owners: sessions.map(session => ctx.store.nativeOwners.get(session.id)), feed: ctx.store.feedSince(0, 500) };
    const first = context.browser()!; const protocol = await first.newBrowserCDPSession(); const processes = await protocol.send('SystemInfo.getProcessInfo') as { processInfo: { id: number; type: string }[] };
    const processInfo = processes.processInfo.find(item => item.type === 'browser'); if (processInfo === undefined) throw new Error('Missing browser PID');
    // Verify ownership before killing the exact browser created for this test.
    expect((await readFile(`/proc/${processInfo.id}/cmdline`, 'utf8')).includes(profile)).toBe(true);
    await page.evaluate(`localStorage.setItem('wdcc-test-abort-session-cache', '0')`);
    if (evidence !== undefined) { await writeFile(join(evidence, 'before-sigkill.json'), JSON.stringify({ ...before, processInfo, killSignal: 'SIGKILL', nativeBusinessCalls: 0, providerCalls: 0 }, null, 2)); await page.screenshot({ path: join(evidence, 'before-sigkill.png'), fullPage: true }); }
    const closed = once(context as unknown as EventEmitter, 'close'); process.kill(processInfo.id, 'SIGKILL'); await closed; context = undefined;
    context = await chromium.launchPersistentContext(profile, browserOptions);
    await context.addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const reopened = context.pages()[0]!; const restoredHello: { op?: string; feedAfter?: number }[] = [];
    reopened.on('websocket', socket => socket.on('framesent', frame => { const item = JSON.parse(String(frame.payload)) as { op?: string; feedAfter?: number }; if (item.op === 'hello') restoredHello.push(item); }));
    await reopened.goto(base); await expect.poll(() => restoredHello.length).toBeGreaterThan(0);
    const afterCache = await reopened.evaluate(readCache) as { sessions: { id: string }[]; feedSeq: number };
    const after = { afterCache, restoredHello, linkedSessions: await reopened.locator('a[href^="/s/"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))), owners: sessions.map(session => ctx.store.nativeOwners.get(session.id)) };
    if (evidence !== undefined) { await writeFile(join(evidence, 'after-sigkill.json'), JSON.stringify(after, null, 2)); await reopened.screenshot({ path: join(evidence, 'after-sigkill.png'), fullPage: true }); }
    // Check the restart boundary, not only the previously live in-memory UI.
    expect(restoredHello[0]?.feedAfter).toBe(0);
    for (const session of sessions) await expect.poll(() => reopened.locator(`a[href="/s/${session.id}"]`).count()).toBeGreaterThan(0);
    await expect.poll(async () => ((await reopened.evaluate(readCache)) as { sessions: unknown[] }).sessions.length).toBe(3);
    const finalCache = await reopened.evaluate(readCache) as { sessions: { id: string; agent: string; nativeId?: string; title: string; permissions?: unknown }[]; feedSeq: number };
    for (const session of sessions) {
      const cached = finalCache.sessions.find(value => value.id === session.id);
      expect(cached).toMatchObject({ id: session.id, agent: session.agent, title: `Current ${session.agent}` });
      const source = frames.filter((value): value is { sessionId: string; patch: Record<string, unknown> } => typeof value === 'object' && value !== null && 'sessionId' in value && value.sessionId === session.id && 'patch' in value);
      const permissions = source.findLast(value => value.patch['permissions'] !== undefined)?.patch['permissions'];
      expect(cached?.permissions).toEqual(permissions);
      // Native IDs remain the backend's original identities. This creation
      // feed does not transmit them; the cache must not fabricate one.
      expect(cached?.nativeId).toBeUndefined();
    }
    expect(sessions.every(session => ctx.store.journal.queue(session.id).length === 0)).toBe(true);
    expect(sessions.map(session => ctx.manager.getRuntime(session.id)?.identity)).toEqual(before.owners.map(owner => ({ ownerId: owner!.ownerId, generation: owner!.generation, hostId: owner!.hostId })));
    if (evidence !== undefined) await writeFile(join(evidence, 'passed.json'), JSON.stringify({ actualChromiumSIGKILL: true, version, finalCache, scopes: ['actual IndexedDB abort', 'actualSourceWS same-page reconnect', 'threecontrolledAgent transmitted metadata/permissions', 'persistentProfile reopen'], nativeIdScope: 'backend identities retained; creation feed does not transmit nativeId; provided nativeId replay is covered by controlled AppStore regression', newOfficialNativeCalls: 0, newPaidCalls: 0 }, null, 2));
  } finally { await context?.close().catch(() => undefined); await ctx.close(); await rm(directory, { recursive: true, force: true }); }
});
