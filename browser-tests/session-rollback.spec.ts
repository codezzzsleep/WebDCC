import { chromium, expect as browserExpect } from '@playwright/test';
import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';
import { openDb } from '../packages/server/src/db.js';

it('a browser with higher cached history can read restored history without clearing its draft or site data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-history-rollback-'));
  const dbPath = join(root, 'test.db');
  const ctx = await createSourceTestApp({ dbPath }); const browser = await chromium.launch({ headless: true });
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const append = (text: string, key: string): void => {
      ctx.store.appendEvent({ sessionId, turnId: key, itemKey: `${key}-start`, kind: 'turn.started', data: {} });
      ctx.store.appendEvent({ sessionId, turnId: key, itemKey: `${key}-answer`, kind: 'assistant.message', data: { text, phase: 'final' } });
      ctx.store.appendEvent({ sessionId, turnId: key, itemKey: `${key}-end`, kind: 'turn.completed', data: { status: 'completed', durationMs: 1, answerItemKeys: [`${key}-answer`] } });
    };
    append('旧数据库中的回答', 'old'); append('已回退的后续回答', 'obsolete');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`);
    await browserExpect(page.getByText('已回退的后续回答', { exact: true })).toBeVisible();
    await page.getByTestId('composer-input').fill('保留我的草稿');
    await expect.poll(() => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('webdcc'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      try { return await new Promise<number>((resolve, reject) => { const request = db.transaction('events').objectStore('events').count(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); }
      finally { db.close(); }
    })).toBeGreaterThanOrEqual(6);
    const restored = openDb(dbPath);
    try {
      restored.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
      restored.prepare('UPDATE sessions SET last_seq = 0 WHERE id = ?').run(sessionId);
    } finally { restored.close(); }
    append('恢复数据库后的新回答', 'restored');
    await page.reload();
    await browserExpect(page.getByText('恢复数据库后的新回答', { exact: true })).toBeVisible();
    await browserExpect(page.getByText('已回退的后续回答', { exact: true })).toHaveCount(0);
    await browserExpect(page.getByTestId('composer-input')).toHaveValue('保留我的草稿');
  } finally { await browser.close(); await ctx.close(); await rm(root, { recursive: true, force: true }); }
});
