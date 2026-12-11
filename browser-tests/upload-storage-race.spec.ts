import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { InputPreparationStore } from '../packages/web/src/lib/input-preparation-store.js';
import type { UploadController } from '../packages/web/src/lib/upload-controller.js';

it.each(['chunk', 'complete'] as const)('two real IndexedDB stores fence a delayed old %s response after a newer completion without WebLocks', async delayedStep => {
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>upload race</title>'); });
  let browser: Browser | undefined;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test origin failed to listen');
  try {
    const bundle = await build({ stdin: { contents: `
      export { InputPreparationStore } from './packages/web/src/lib/input-preparation-store.ts';
      export { UploadController } from './packages/web/src/lib/upload-controller.ts';
    `, resolveDir: process.cwd(), sourcefile: 'upload-race-browser-entry.ts' }, bundle: true, format: 'iife', globalName: 'UploadRaceLib', platform: 'browser', target: 'es2022', write: false });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const result = await page.evaluate(async delayedStep => {
      Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
      const { InputPreparationStore, UploadController } = (window as unknown as { UploadRaceLib: {
        InputPreparationStore: new (name: string) => { getUpload(id: string): Promise<{ state: string; fileId?: string } | undefined>; close(): Promise<void> };
        UploadController: new (options: Record<string, unknown>) => {
          create(sessionId: string, file: File, kind: 'file'): Promise<{ id: string }>;
          resume(id: string): Promise<{ state: string; fileId?: string }>;
          restore(sessionId: string): Promise<unknown>;
        };
      } }).UploadRaceLib;
      const dbName = `upload-race-${crypto.randomUUID()}`;
      const firstStore = new InputPreparationStore(dbName), secondStore = new InputPreparationStore(dbName);
      const uploadId = '11111111-1111-4111-8111-111111111111';
      let releaseChunk!: () => void, markChunkStarted!: () => void, serverCompleted = false, oldCompletions = 0;
      const chunkStarted = new Promise<void>(resolve => { markChunkStarted = resolve; });
      const delayedChunk = new Promise<void>(resolve => { releaseChunk = resolve; });
      const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      const firstFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === '/api/uploads') return json({ uploadId, chunkSize: 100, received: [] });
        if (url.endsWith('/chunks/0')) {
          if (delayedStep === 'chunk') { markChunkStarted(); await delayedChunk; }
          return json({ uploadId, received: [0], size: 10 });
        }
        if (url.endsWith('/complete')) {
          oldCompletions++;
          if (delayedStep === 'complete') { markChunkStarted(); await delayedChunk; }
          return json({ error: 'upload already completed' }, 404);
        }
        if (url.endsWith(`/${uploadId}`)) return serverCompleted ? json({ error: 'upload not found' }, 404) : json({ uploadId, received: [0], size: 10 });
        throw new Error(`Unexpected first-controller request: ${url}`);
      };
      const secondFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === '/api/uploads') return json({ uploadId, chunkSize: 100, received: [0] });
        if (url.endsWith('/chunks/0')) return json({ uploadId, received: [0], size: 10 });
        if (url.endsWith('/complete')) { serverCompleted = true; return json({ fileId: 'durable-file-id' }); }
        if (url.endsWith(`/${uploadId}`)) return json({ uploadId, received: [0], size: 10 });
        throw new Error(`Unexpected second-controller request: ${url}`);
      };
      const digest = async (): Promise<string> => 'a'.repeat(64);
      const first = new UploadController({ store: firstStore, digest, fetch: firstFetch });
      const task = await first.create('session-A', new File(['exactbytes'], 'proof.txt', { type: 'text/plain' }), 'file');
      const firstRun = first.resume(task.id);
      await chunkStarted;

      const second = new UploadController({ store: secondStore, digest, fetch: secondFetch });
      await second.restore('session-A');
      await second.resume(task.id);
      const completed = await secondStore.getUpload(task.id);
      releaseChunk();
      const firstResult = await firstRun;
      const final = await firstStore.getUpload(task.id);
      await firstStore.close(); await secondStore.close();
      await new Promise<void>(resolve => { const request = indexedDB.deleteDatabase(dbName); request.onsuccess = request.onerror = request.onblocked = () => resolve(); });
      return { completed, firstResult, final, oldCompletions, hasLocks: navigator.locks !== undefined };
    }, delayedStep);
    expect(result.completed).toMatchObject({ state: 'completed', fileId: 'durable-file-id' });
    expect(result.firstResult).toMatchObject({ state: 'completed', fileId: 'durable-file-id' });
    expect(result.final).toMatchObject({ state: 'completed', fileId: 'durable-file-id' });
    expect(result.oldCompletions).toBe(delayedStep === 'chunk' ? 0 : 1);
    expect(result.hasLocks).toBe(false);
  } finally {
    await browser?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);

it('upgrades legacy upload revisions atomically, fences stale hydration, and preserves identity after refresh', async () => {
  const server = createServer((_request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>upload recovery</title>'); });
  let browser: Browser | undefined;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test origin failed to listen');
  try {
    const bundle = await build({ stdin: { contents: `
      export { InputPreparationStore } from './packages/web/src/lib/input-preparation-store.ts';
      export { UploadController } from './packages/web/src/lib/upload-controller.ts';
    `, resolveDir: process.cwd(), sourcefile: 'upload-recovery-browser-entry.ts' }, bundle: true, format: 'iife', globalName: 'UploadRaceLib', platform: 'browser', target: 'es2022', write: false });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const result = await page.evaluate(async () => {
      Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
      const lib = (window as unknown as { UploadRaceLib: { InputPreparationStore: typeof InputPreparationStore; UploadController: typeof UploadController } }).UploadRaceLib;
      const dbName = `upload-legacy-${crypto.randomUUID()}`;
      const first = new lib.InputPreparationStore(dbName), second = new lib.InputPreparationStore(dbName);
      const uploads = new lib.UploadController({ store: first, digest: async () => 'a'.repeat(64) });
      const task = await uploads.create('session-A', new File(['exact\r\nbytes'], 'legacy.txt', { type: 'text/plain' }), 'file');
      // Seed the actual pre-CAS on-disk record without a schema/version migration.
      const legacy = { ...task }; delete legacy.revision;
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('uploads', 'readwrite'); tx.objectStore('uploads').put(legacy);
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      });
      database.close();
      const initial = (await first.getUpload(task.id))!;
      const outcomes = await Promise.allSettled([
        first.putUpload({ ...initial, state: 'uploading' }, 0),
        second.putUpload({ ...initial, state: 'paused' }, 0),
      ]);
      const conflict = outcomes.find(value => value.status === 'rejected');
      const revisionOne = (await first.getUpload(task.id))!;
      const uploading = await first.putUpload({ ...revisionOne, state: 'uploading' }, revisionOne.revision!);
      const blobText = await uploading.blob!.text();
      // Hold an old query result while the independent connection commits completion.
      const snapshot = await first.listUploads('session-A');
      let release!: () => void, began!: () => void;
      const started = new Promise<void>(resolve => { began = resolve; });
      first.listUploads = async () => { began(); return new Promise(resolve => { release = () => resolve(snapshot); }); };
      const restoring = new lib.UploadController({ store: first });
      const hydration = restoring.restore('session-A'); await started;
      const completed = await second.putUpload({ ...uploading, state: 'completed', fileId: 'legacy-file', blob: undefined }, uploading.revision!);
      release(); await hydration;
      const hydrated = restoring.get(task.id), final = await first.getUpload(task.id);
      await first.close(); await second.close();
      return { dbName, taskId: task.id, initialRevision: initial.revision, successes: outcomes.filter(value => value.status === 'fulfilled').length,
        conflictRevision: conflict?.status === 'rejected' ? conflict.reason.current?.revision : undefined,
        revisionOne: revisionOne.revision, blobText, completed, hydrated, final, hasLocks: navigator.locks !== undefined };
    });
    expect(result.initialRevision).toBeUndefined();
    expect(result.successes).toBe(1); expect(result.conflictRevision).toBe(1); expect(result.revisionOne).toBe(1);
    expect(result.blobText).toBe('exact\r\nbytes'); expect(result.hasLocks).toBe(false);
    expect(result.completed).toMatchObject({ id: result.taskId, state: 'completed', fileId: 'legacy-file', revision: 3 });
    expect(result.hydrated).toEqual(result.completed); expect(result.final).toEqual(result.completed);
    await page.reload(); await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const refreshed = await page.evaluate(async ({ dbName, taskId }) => {
      Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
      const lib = (window as unknown as { UploadRaceLib: { InputPreparationStore: typeof InputPreparationStore; UploadController: typeof UploadController } }).UploadRaceLib;
      const store = new lib.InputPreparationStore(dbName), uploads = new lib.UploadController({ store });
      await uploads.restore('session-A'); const task = uploads.get(taskId);
      await store.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(dbName); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
      });
      return task;
    }, result);
    expect(refreshed).toMatchObject({ id: result.taskId, sessionId: 'session-A', state: 'completed', fileId: 'legacy-file', name: 'legacy.txt', revision: 4 });
    expect(refreshed?.blob).toBeUndefined();
  } finally {
    await browser?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);
