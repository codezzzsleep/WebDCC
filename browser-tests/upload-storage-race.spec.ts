import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';

it('two real IndexedDB stores cannot let a delayed old upload response overwrite a newer completion', async () => {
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
    const result = await page.evaluate(async () => {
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
      let releaseChunk!: () => void, markChunkStarted!: () => void, serverCompleted = false;
      const chunkStarted = new Promise<void>(resolve => { markChunkStarted = resolve; });
      const delayedChunk = new Promise<void>(resolve => { releaseChunk = resolve; });
      const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      const firstFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === '/api/uploads') return json({ uploadId, chunkSize: 100, received: [] });
        if (url.endsWith('/chunks/0')) { markChunkStarted(); await delayedChunk; return json({ uploadId, received: [0], size: 10 }); }
        if (url.endsWith('/complete')) return json({ error: 'upload already completed' }, 404);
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
      return { completed, firstResult, final };
    });
    expect(result.completed).toMatchObject({ state: 'completed', fileId: 'durable-file-id' });
    expect(result.firstResult).toMatchObject({ state: 'completed', fileId: 'durable-file-id' });
    expect(result.final).toMatchObject({ state: 'completed', fileId: 'durable-file-id' });
  } finally {
    await browser?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);
