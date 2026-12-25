import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { build } from 'esbuild';
import type { StoredEvent } from '../packages/protocol/src/events.js';
import type * as db from '../packages/web/src/lib/db.js';
import type * as inputPreparation from '../packages/web/src/lib/input-preparation-store.js';
import type * as uploadController from '../packages/web/src/lib/upload-controller.js';
import { expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const browserOptions = { headless: true, executablePath: process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'] };
declare const storageLib: typeof db & typeof inputPreparation & typeof uploadController;

async function withStorage(run: (page: Page) => Promise<void>): Promise<void> {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
    export { cache } from './packages/web/src/lib/db.ts';
    export { InputPreparationStore } from './packages/web/src/lib/input-preparation-store.ts';
    export { UploadController } from './packages/web/src/lib/upload-controller.ts';
  ` }, bundle: true, write: false, format: 'iife', globalName: 'storageLib' });
  const browser = await chromium.launch(browserOptions);
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    context.on('weberror', event => errors.push(event.error().message));
    await context.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await context.addInitScript({ content: `${bundle.outputFiles[0]!.text}\nglobalThis.storageLib = storageLib;` });
    await page.goto('http://localhost/');
    await run(page);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}

it('a rejected open, versionchange and delayed close leave the next outbox connection usable', () => withStorage(async page => {
  const result = await page.evaluate(async () => {
    const { cache } = storageLib;
    const open = indexedDB.open.bind(indexedDB);
    const connections: IDBDatabase[] = [];
    let fail = true;
    indexedDB.open = (name, version) => {
      if (fail) { fail = false; throw new DOMException('storage temporarily disabled', 'SecurityError'); }
      const request = open(name, version);
      request.addEventListener('success', () => connections.push(request.result));
      return request;
    };
    const error = await cache.getOutbox().then(() => null, (cause: Error) => cause.message);
    await cache.putOutbox({ clientCommandId: 'keep', command: {}, createdAt: 1, status: 'pending' });
    connections[0]!.dispatchEvent(new IDBVersionChangeEvent('versionchange', { oldVersion: 1 }));
    await cache.getOutbox();
    connections[0]!.dispatchEvent(new Event('close'));
    await cache.getOutbox();
    const afterLateClose = connections.length;
    connections[1]!.close();
    connections[1]!.dispatchEvent(new Event('close'));
    const rows = await cache.getOutbox();
    return { error, afterLateClose, opens: connections.length, rows };
  });
  expect(result).toMatchObject({ error: expect.stringContaining('恢复失败'), afterLateClose: 2, opens: 3, rows: [{ clientCommandId: 'keep' }] });
}));

it('a blocked preparation upgrade recovers and a second tab restores live uploads without writing', () => withStorage(async page => {
  const original = await page.evaluate(async () => {
    const request = indexedDB.open('preparation', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('drafts', { keyPath: 'sessionId' });
      request.result.createObjectStore('uploads', { keyPath: 'id' }).createIndex('bySession', 'sessionId');
    };
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    const store = new storageLib.InputPreparationStore('preparation');
    const blocked = await store.listUploads('A').then(() => null, (cause: Error) => cause.message);
    old.close();
    const states = ['uploading', 'completing'] as const;
    for (const state of states) {
      await store.putUpload({ id: state, sessionId: 'A', kind: 'file', name: 'file', mime: 'text/plain', size: 1,
        sha256: 'a'.repeat(64), blob: new Blob(['x']), state, updatedAt: 12, received: [] }, 0);
    }
    return blocked;
  });
  expect(original).toContain('阻止');
  const other = await page.context().newPage();
  await other.goto('http://localhost/');
  const restored = await other.evaluate(async () => {
    const store = new storageLib.InputPreparationStore('preparation');
    const uploads = new storageLib.UploadController({ store });
    return (await uploads.restore('A')).map(({ state, revision }) => ({ state, revision }));
  });
  expect(restored).toEqual([{ state: 'completing', revision: 1 }, { state: 'uploading', revision: 1 }]);
  expect(await page.evaluate(async () => {
    const store = new storageLib.InputPreparationStore('preparation');
    const task = await store.getUpload('uploading');
    return (await store.putUpload({ ...task!, state: 'completed', fileId: 'done' }, 1)).revision;
  })).toBe(2);
}));

it('outbox ordinals survive rewrites, rollback and reload alongside legacy rows and derived event sizes', () => withStorage(async page => {
  await page.evaluate(async () => {
    const { cache } = storageLib;
    const entry = { command: {}, createdAt: 1234, status: 'pending' as const };
    await cache.putDraft({ sessionId: 'A', text: 'keep', fileIds: [] });
    const request = indexedDB.open('webdcc', 1);
    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction(['outbox', 'events'], 'readwrite');
        tx.objectStore('outbox').add({ ...entry, clientCommandId: 'legacy' });
        tx.objectStore('events').add({ sessionId: 'A', seq: 1, data: '旧' });
        tx.oncomplete = () => { request.result.close(); resolve(); }; tx.onabort = () => reject(tx.error);
      };
    });
    await Promise.all(['z', 'a'].map(clientCommandId => cache.putOutbox({ ...entry, clientCommandId })));
    await cache.putOutbox({ ...entry, clientCommandId: 'z', status: 'failed' });
    await cache.putOutbox({ ...entry, clientCommandId: 'invalid', command: () => 0 }).then(
      () => { throw new Error('uncloneable command was accepted'); },
      (error: DOMException) => { if (error.name !== 'DataCloneError') throw error; });
    await cache.putOutbox({ ...entry, clientCommandId: 'b' });
    await cache.putEvents([{ sessionId: 'A', seq: 3, data: 'first' }, { sessionId: 'A', seq: 3, data: '最终' },
      { sessionId: 'B', seq: 2, data: 'other' }] as unknown as StoredEvent[]);
    await cache.putEvents([{ sessionId: 'A', seq: 1, data: 'changed' }] as unknown as StoredEvent[]);
    // Fail a later write in the same transaction, after the first session's
    // counter and event have already been queued.
    await cache.putEvents([{ sessionId: 'A', seq: 4, data: 'rolled back' },
      { sessionId: 'B', seq: 5, data: () => 0 }] as unknown as StoredEvent[]).then(
      () => { throw new Error('uncloneable event was accepted'); },
      (error: DOMException) => { if (error.name !== 'DataCloneError') throw error; });
  });
  await page.reload();
  const result = await page.evaluate(async () => {
    const { cache } = storageLib;
    const bytes = (await cache.getEvents('A')).reduce((n, row) => n + new TextEncoder().encode(JSON.stringify(row)).byteLength, 0);
    const accounting = await cache.getMeta('eventAccounting:A');
    await cache.resetSessionEvents('A');
    return { bytes, accounting, reset: await cache.getMeta('eventAccounting:A'), other: await cache.getMeta('eventAccounting:B'),
      draft: await cache.getDraft('A'), rows: (await cache.getOutbox()).map(row => [row.clientCommandId, row.enqueueOrdinal, row.status]) };
  });
  expect(result.rows).toEqual([['legacy', undefined, 'pending'], ['z', 1, 'failed'], ['a', 2, 'pending'], ['b', 3, 'pending']]);
  expect(result.accounting).toMatchObject({ count: 2, bytes: result.bytes });
  expect(result.reset).toBeUndefined();
  expect(result.other).toMatchObject({ count: 1 });
  expect(result.draft?.text).toBe('keep');
}));

it('watchdog waits for completion, ignores superseded responses and aborts on unmount', async () => {
  const bundle = await build({ stdin: { resolveDir: join(process.cwd(), 'packages/web'), contents: `
    import { createElement } from 'react';
    import { createRoot } from 'react-dom/client';
    import { useWatchdog } from './src/lib/watchdog.ts';
    const requests = [];
    // Intentionally allow a late response even after signal.abort().
    window.fetch = (url, { signal }) => new Promise(resolve => requests.push({ signal, resolve }));
    let state;
    function Probe() { state = useWatchdog(); return createElement('span', null, state.error ?? state.view?.label); }
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    window.probe = {
      signals: () => requests.map(request => request.signal.aborted),
      refresh: () => { void state.refresh(); },
      finish: (index, label) => requests[index].resolve(Response.json({ label })),
      mutate: () => state.setView({ label: 'mutation' }),
      unmount: () => root.unmount(),
    };
    root.render(createElement(Probe));
  ` }, bundle: true, write: false, format: 'iife' });
  const browser = await chromium.launch(browserOptions);
  try {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const signals = () => page.evaluate(() => probe.signals());
    await expect.poll(signals).toEqual([false]);
    await page.clock.fastForward(6000);
    expect(await signals()).toEqual([false]);
    await page.evaluate(() => { probe.refresh(); probe.finish(1, 'current'); });
    await browserExpect(page.locator('span')).toHaveText('current');
    await page.evaluate(() => probe.finish(0, 'stale'));
    await page.clock.fastForward(3000);
    expect(await signals()).toEqual([true, false, false]);
    await browserExpect(page.locator('span')).toHaveText('current');
    await page.evaluate(() => { probe.mutate(); probe.finish(2, 'before mutation'); });
    await page.clock.fastForward(3000);
    await browserExpect(page.locator('span')).toHaveText('mutation');
    await page.evaluate(() => { probe.unmount(); probe.finish(3, 'late'); });
    await page.clock.fastForward(6000);
    expect(await signals()).toEqual([true, false, true, true]);
  } finally { await browser.close(); }
});

declare const probe: { signals(): boolean[]; refresh(): void; finish(index: number, label: string): void; mutate(): void; unmount(): void };

it('aborted IndexedDB writes reconnect from the last committed event and recover the same history after reload', async () => {
  const { createSourceTestApp, observeSessionSnapshots } = await import('./helpers.js');
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('durable sync', ctx.dataDir);
    const adapter = ctx.manager.adapter('codex')!; adapter.send = async () => undefined;
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch(browserOptions); const page = await browser.newPage();
    const pageErrors: string[] = []; page.on('pageerror', error => pageErrors.push(error.message));
    const subscriptions: number[] = [];
    page.on('websocket', socket => socket.on('framesent', frame => {
      const message = JSON.parse(String(frame.payload)) as { op: string; subscribe?: { sessionId: string; afterSeq: number }[] };
      if (message.op === 'hello' || message.op === 'subscribe') for (const item of message.subscribe ?? []) {
        if (item.sessionId === session.id) subscriptions.push(item.afterSeq);
      }
    }));
    const snapshot = observeSessionSnapshots(page, session.id);
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    await expect.poll(snapshot).toBe(0);
    await page.evaluate(() => {
      const state = window as typeof window & { abortEventWrites: number; abortedEventWrites: number };
      state.abortEventWrites = 1; state.abortedEventWrites = 0;
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        const stores = typeof args[0] === 'string' ? [args[0]] : [...args[0]];
        if (this.name === 'webdcc' && args[1] === 'readwrite' && stores.includes('events') && state.abortEventWrites > 0) {
          state.abortEventWrites--; state.abortedEventWrites++;
          queueMicrotask(() => tx.abort());
        }
        return tx;
      };
    });
    await ctx.manager.send(session.id, { text: 'durable original input' }, 'durable-original');
    await browserExpect(page.getByTestId('user-message').getByText('durable original input', { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as typeof window & { abortedEventWrites: number }).abortedEventWrites)).toBe(1);
    const serverEvents = ctx.store.allEvents(session.id);
    const end = ctx.store.getSession(session.id)!.lastSeq;
    expect(serverEvents.map(event => event.seq)).toEqual([1, 2]);
    const beforeDisconnect = subscriptions.length;
    for (const socket of ctx.app.websocketServer.clients) socket.terminate();
    await browserExpect(page.getByText('网络断开，正在重连', { exact: false })).toBeVisible();
    await expect.poll(() => subscriptions.length).toBeGreaterThan(beforeDisconnect);
    expect(subscriptions.at(-1)).toBe(0);
    await expect.poll(snapshot).toBe(end);
    const readCache = async () => page.evaluate(async sessionId => {
      const request = indexedDB.open('webdcc', 1);
      const database = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try {
        const reading = database.transaction('events').objectStore('events').index('bySession').getAll(sessionId);
        return await new Promise<unknown[]>((resolve, reject) => { reading.onsuccess = () => resolve(reading.result); reading.onerror = () => reject(reading.error); });
      } finally { database.close(); }
    }, session.id);
    await expect.poll(readCache).toEqual(serverEvents);
    await page.reload(); await expect.poll(() => subscriptions.at(-1)).toBe(end);
    await browserExpect(page.getByTestId('user-message').getByText('durable original input', { exact: true })).toBeVisible();
    expect(await readCache()).toEqual(serverEvents);
    const evidenceDir = process.env['WDCC_SYNC_EVIDENCE_DIR'];
    if (evidenceDir !== undefined) {
      await page.screenshot({ path: join(evidenceDir, 'sync-browser-recovered.png'), fullPage: true });
      await writeFile(join(evidenceDir, 'sync-browser-recovery.json'), JSON.stringify({ subscriptions, end, serverEvents, cachedEvents: await readCache(), pageErrors }, null, 2));
    }
    expect(pageErrors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
