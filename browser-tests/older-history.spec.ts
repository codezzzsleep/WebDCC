import { chromium, expect as browserExpect, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import { expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdapterEvent, CreateOpts, StoredEvent } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp, observeSessionSnapshots } from './helpers.js';
import { seedWorkspaceAndSession, type TestApp } from '../packages/server/test/helpers.js';

async function seedHistory(ctx: TestApp): Promise<{ sessionId: string; events: StoredEvent[] }> {
  const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
  for (let turn = 1; turn <= 200; turn++) {
    const identity = { nativeSessionId: `native-${sessionId}`, nativeTurnId: `native-turn-${turn}`, nativeItemId: `native-item-${turn}` };
    const common = { sessionId, turnId: `turn-${turn}`, native: identity };
    ctx.store.appendEvent({ ...common, itemKey: `start-${turn}`, kind: 'turn.started', data: {} });
    ctx.store.appendEvent({ ...common, itemKey: `user-${turn}`, kind: 'user.message', data: { text: `History input ${turn}`, clientCommandId: `original-${turn}` } });
    ctx.store.appendEvent({ ...common, itemKey: `end-${turn}`, kind: 'turn.completed', data: { status: 'completed' } });
  }
  return { sessionId, events: ctx.store.allEvents(sessionId) };
}

async function readCache(page: Page, sessionId: string): Promise<StoredEvent[]> {
  return page.evaluate(async id => {
    const opening = indexedDB.open('webdcc', 1);
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error);
    });
    try {
      const reading = database.transaction('events').objectStore('events').index('bySession').getAll(id);
      return await new Promise<StoredEvent[]>((resolve, reject) => {
        reading.onsuccess = () => resolve(reading.result); reading.onerror = () => reject(reading.error);
      });
    } finally { database.close(); }
  }, sessionId);
}
async function scrollToHistory(page: Page, previousFirstSeq?: number): Promise<void> {
  const timeline = page.getByTestId('timeline');
  await timeline.hover();
  await page.mouse.wheel(0, -100_000);
  if (previousFirstSeq !== undefined) {
    // seedHistory has three events per turn. Once the last page commits, the
    // formerly first turn stays at its original inset, even for a partial turn.
    const index = Math.floor((previousFirstSeq - 1) / 3);
    await expect.poll(() => timeline.evaluate((area, index) => {
      const row = area.querySelector(`[data-index="${index}"]`);
      if (!row || area.scrollTop === 0) return false;
      const inset = row.getBoundingClientRect().top - area.getBoundingClientRect().top - area.clientTop;
      return Math.abs(inset - parseFloat(getComputedStyle(area).paddingTop)) < 2;
    }, index)).toBe(true);
    // The user can now scroll into the newly loaded page.
    await page.mouse.wheel(0, -100_000);
  }
  await expect.poll(() => timeline.evaluate(element => element.scrollTop)).toBe(0);
}

it('real IndexedDB abort retains the pagination boundary and visible retry restores the identical HTTP history', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, events } = await seedHistory(ctx);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    const errors: string[] = []; const requests: number[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === `/api/sessions/${sessionId}/events`) requests.push(Number(url.searchParams.get('before')));
    });
    const snapshot = observeSessionSnapshots(page, sessionId);
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await expect.poll(snapshot).toBe(600);
    await expect.poll(() => readCache(page, sessionId)).toEqual(events.slice(400));
    await browserExpect(page.getByText('History input 200', { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const state = window as typeof window & { remainingOlderAborts: number; olderAborts: number; remainingReadAborts: number; readAborts: number };
      state.remainingOlderAborts = 1; state.olderAborts = 0; state.remainingReadAborts = 1; state.readAborts = 0;
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        const names = typeof args[0] === 'string' ? [args[0]] : [...args[0]];
        if (this.name === 'webdcc' && args[1] === 'readwrite' && names.includes('events') && state.remainingOlderAborts > 0) {
          state.remainingOlderAborts--; state.olderAborts++; queueMicrotask(() => tx.abort());
        }
        if (this.name === 'webdcc' && args[1] !== 'readwrite' && names.includes('events') && state.remainingReadAborts > 0) {
          state.remainingReadAborts--; state.readAborts++; queueMicrotask(() => tx.abort());
        }
        return tx;
      };
    });
    await scrollToHistory(page);
    await browserExpect(page.getByTestId('older-history-recovery')).toBeVisible();
    expect(await page.evaluate(() => {
      const state = window as typeof window & { olderAborts: number; readAborts: number };
      return { reads: state.readAborts, writes: state.olderAborts };
    })).toEqual({ reads: 1, writes: 1 });
    expect(await readCache(page, sessionId)).toEqual(events.slice(400));
    expect(requests).toEqual([601, 401]);
    const evidence = process.env['WDCC_OLDER_HISTORY_EVIDENCE_DIR'];
    if (evidence !== undefined) await page.screenshot({ path: join(evidence, 'older-history-aborted.png'), fullPage: true });
    await scrollToHistory(page);
    // An error requires the explicit recovery action, rather than a scroll loop.
    expect(requests).toEqual([601, 401]);
    await page.getByRole('button', { name: '重新加载历史', exact: true }).click();
    await expect.poll(() => readCache(page, sessionId)).toEqual(events.slice(200));
    expect(requests).toEqual([601, 401, 401]);
    await browserExpect(page.getByTestId('older-history-recovery')).toHaveCount(0);
    await page.reload(); await expect.poll(snapshot).toBe(600);
    await browserExpect(page.getByText('History input 200', { exact: true })).toBeVisible();
    expect(await readCache(page, sessionId)).toEqual(events.slice(200));
    await scrollToHistory(page, 201); await expect.poll(() => readCache(page, sessionId)).toEqual(events);
    await browserExpect(page.getByText('History input 1', { exact: true })).toBeVisible();
    expect(requests).toEqual([601, 401, 401, 201]);
    expect(ctx.store.allEvents(sessionId)).toEqual(events); expect(ctx.store.journal.queue(sessionId)).toEqual([]);
    expect(errors).toEqual([]);
    if (evidence !== undefined) {
      await page.screenshot({ path: join(evidence, 'older-history-recovered.png'), fullPage: true });
      await writeFile(join(evidence, 'older-history-browser-retry.json'), JSON.stringify({ source: 'controlled StoredEvent/real HTTP+WS+Chromium+IndexedDB', requests,
        abortedTransactions: { reads: 1, writes: 1 }, serverEvents: events, cachedEvents: await readCache(page, sessionId), pageErrors: errors, newNativeCalls: 0, newProviderCalls: 0 }, null, 2));
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it('a reloaded browser recovers older committed events offline without another history request', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, events } = await seedHistory(ctx);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const snapshot = observeSessionSnapshots(page, sessionId);
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await expect.poll(snapshot).toBe(600);
    await expect.poll(() => readCache(page, sessionId)).toEqual(events.slice(400));
    await browserExpect(page.getByText('History input 200', { exact: true })).toBeVisible();
    // Seed previously committed pages using an actual completed transaction.
    // Reload closes the previous document and its database connection.
    await page.evaluate(async older => {
      const opening = indexedDB.open('webdcc', 1);
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error);
      });
      try {
        const tx = database.transaction('events', 'readwrite');
        const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
        for (const event of older) tx.objectStore('events').put(event);
        await done;
      } finally { database.close(); }
    }, events.slice(0, 400));
    await page.reload(); await expect.poll(snapshot).toBe(600);
    await browserExpect(page.getByText('History input 200', { exact: true })).toBeVisible();
    await page.context().setOffline(true);
    let attemptedHistory = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === `/api/sessions/${sessionId}/events`) attemptedHistory++; });
    await scrollToHistory(page, 101);
    await browserExpect(page.getByText('History input 1', { exact: true })).toBeVisible();
    expect(attemptedHistory).toBe(0); expect(await readCache(page, sessionId)).toEqual(events); expect(errors).toEqual([]);
    const evidence = process.env['WDCC_OLDER_HISTORY_EVIDENCE_DIR'];
    if (evidence !== undefined) {
      await page.screenshot({ path: join(evidence, 'older-history-offline.png'), fullPage: true });
      await writeFile(join(evidence, 'older-history-browser-offline.json'), JSON.stringify({ databaseReopened: true, offline: true, attemptedHistory,
        serverEvents: events, cachedEvents: await readCache(page, sessionId), pageErrors: errors, newNativeCalls: 0, newProviderCalls: 0 }, null, 2));
    }
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);

it('shows the full-session tokens on cold open, paging, refresh and reconnection', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    let receive!: (sessionId: string, event: AdapterEvent) => void;
    let createOptions!: CreateOpts;
    const adapter = new FakeAdapter({ id: 'codex' });
    const create = adapter.create.bind(adapter);
    adapter.onEvent = callback => { receive = callback; };
    adapter.create = async options => { createOptions = options; return create(options); };
    adapter.send = async () => undefined;
    ctx.manager.registerAdapter(adapter);
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const append = (turnId: string, inputTokens: number, outputTokens: number) =>
      ctx.store.appendEvent({ sessionId, turnId, itemKey: 'terminal', kind: 'turn.completed',
        data: { status: 'completed', usage: { inputTokens, outputTokens } } });
    ctx.store.appendEvent({ sessionId, turnId: 'old', itemKey: 'input', kind: 'user.message', data: { text: 'Original token history' } });
    append('old', 12000, 25);
    for (let index = 0; index < 70; index++) {
      const common = { sessionId, turnId: `recent-${index}` };
      ctx.store.appendEvent({ ...common, itemKey: 'start', kind: 'turn.started', data: {} });
      ctx.store.appendEvent({ ...common, itemKey: 'input', kind: 'user.message', data: { text: `Recent input ${index}` } });
      append(common.turnId, 300, 20);
    }
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    let serverSocket: WebSocketRoute | undefined;
    await page.routeWebSocket('**/api/ws', route => { serverSocket = route.connectToServer(); });
    const requests: number[] = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === `/api/sessions/${sessionId}/events`) requests.push(Number(url.searchParams.get('before')));
    });
    const usageUrl = `**/api/sessions/${sessionId}/usage`;
    await page.route(usageUrl, async route => { await route.fulfill({ status: 503 }); }, { times: 1 });
    await page.goto(`${base}/s/${sessionId}`);
    const tokens = page.getByTestId('session-token-count');
    const retry = page.getByRole('button', { name: '重试读取用量' });
    await browserExpect(retry).toBeVisible();
    await browserExpect(tokens).toHaveCount(0);
    await retry.click();
    await browserExpect(tokens).toHaveText('累计 34,425 tok');
    expect(requests).toEqual([213]);
    await browserExpect(page.getByText('Original token history', { exact: true })).toHaveCount(0);
    await scrollToHistory(page);
    await browserExpect(page.getByText('Original token history', { exact: true })).toBeVisible();
    await browserExpect(tokens).toHaveText('累计 34,425 tok');
    await page.reload();
    await browserExpect(tokens).toHaveText('累计 34,425 tok');
    expect(requests).toEqual([213, 13]);
    expect(serverSocket).toBeDefined();
    await serverSocket?.close();
    await browserExpect(tokens).toHaveText('已观测 34,425 tok（截至上次同步）');
    append('arrived-offline', 650, 25);
    await browserExpect(tokens).toHaveText('累计 35,100 tok');

    await ctx.manager.send(sessionId, { text: 'New live token usage' });
    const nativeTurnId = 'live-turn';
    receive(sessionId, { runtime: createOptions.runtime, type: 'turn.start', nativeTurnId });
    receive(sessionId, { runtime: createOptions.runtime, type: 'item.complete', kind: 'usage', nativeTurnId, itemKey: 'response-usage',
      data: { inputTokens: 326, outputTokens: 7, scope: 'attempt' } });
    receive(sessionId, { runtime: createOptions.runtime, type: 'turn.end', status: 'completed', nativeTurnId });
    await browserExpect(tokens).toHaveText('累计 35,433 tok');
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
