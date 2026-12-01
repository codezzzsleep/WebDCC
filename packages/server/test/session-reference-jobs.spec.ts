import { createHash } from 'node:crypto';
import { readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { SessionReferenceJobs } from '../src/session-reference-jobs.js';

it('copies only a small index without reading any history, then streams over16MiB with exact snapshot identities and redaction', async () => {
  const ctx = await createTestApp(); const jobs = new SessionReferenceJobs(ctx.store);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.updateSession(sessionId, { nativeId: 'native-source-identity' });
    ctx.store.nativeEvents.addSecret('private-reference-secret');
    ctx.store.appendEvent({ sessionId, turnId: 'old-turn', itemKey: 'early', kind: 'user.message', data: { text: 'EARLY-SOURCE-CONTEXT' } });
    for (let i = 0; i < 18; i++) ctx.store.appendEvent({ sessionId, turnId: 'old-turn', itemKey: `command-${i}`, kind: 'command', data: {
      command: `original-command-${i}`, outputTail: 'x'.repeat(1024 * 1024), status: 'failed', exitCode: 1,
    } });
    ctx.store.appendEvent({ sessionId, turnId: 'old-turn', itemKey: 'last', kind: 'assistant.message', data: { text: 'LATEST-SNAPSHOT-CONTEXT private-reference-secret', incomplete: true } });
    const throughSeq = ctx.store.getSession(sessionId)!.lastSeq;
    const legacy = await ctx.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/reference`, headers: { cookie: ctx.cookie }, payload: {} });
    expect(legacy.statusCode).toBe(413);
    const all = vi.spyOn(ctx.store, 'allEvents').mockImplementation(() => { throw new Error('whole history must not be read'); });
    const pages = vi.spyOn(ctx.store, 'listEvents').mockImplementation(() => { throw new Error('copy must not read even one history page'); });
    const nativeIdentity = await ctx.app.inject({ url: `/api/sessions/${sessionId}/reference`, headers: { cookie: ctx.cookie } });
    expect(nativeIdentity.statusCode).toBe(200); expect(nativeIdentity.json().nativeId).toBe('native-source-identity');
    const link = await jobs.prepare(sessionId);
    expect(await jobs.prepare(sessionId)).toEqual(link);
    expect(all).not.toHaveBeenCalled(); expect(pages).not.toHaveBeenCalled();
    const index = await readFile(link.indexPath, 'utf8'); expect(Buffer.byteLength(index)).toBeLessThan(2048); expect(JSON.parse(index).status).toBe('preparing');
    pages.mockRestore();
    ctx.store.appendEvent({ sessionId, turnId: 'later-turn', itemKey: 'later', kind: 'assistant.message', data: { text: 'AFTER-COPY-EXCLUDED' } });
    jobs.start(link.id); await jobs.close();
    const ready = JSON.parse(await readFile(link.indexPath, 'utf8')) as { status: string; nativeId: string; throughSeq: number; record: { absolutePath: string; bytes: number; sha256: string; eventCount: number } };
    expect(ready.status).toBe('ready'); expect(ready.nativeId).toBe('native-source-identity'); expect(ready.throughSeq).toBe(throughSeq);
    const bytes = await readFile(ready.record.absolutePath); const text = bytes.toString();
    expect(bytes.length).toBeGreaterThan(16 * 1024 * 1024); expect(ready.record.bytes).toBe(bytes.length);
    expect(ready.record.sha256).toBe(createHash('sha256').update(bytes).digest('hex')); expect(ready.record.eventCount).toBe(throughSeq);
    expect(text).toContain('EARLY-SOURCE-CONTEXT'); expect(text).toContain('LATEST-SNAPSHOT-CONTEXT'); expect(text).toContain('original-command-17');
    expect(text).toContain('"status": "failed"'); expect(text).toContain('"incomplete": true');
    expect(text).not.toContain('private-reference-secret'); expect(text).not.toContain('AFTER-COPY-EXCLUDED');
    expect(all).not.toHaveBeenCalled(); all.mockRestore();
  } finally { await jobs.close(); await ctx.close(); }
}, 30_000);

it('starts preparation only after the lightweight HTTP response and publishes a readable ready index', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'original', kind: 'user.message', data: { text: 'original readable context' } });
    const endpoint = `/api/sessions/${sessionId}/reference/link`;
    expect((await ctx.app.inject({ method: 'POST', url: endpoint, payload: {} })).statusCode).toBe(401);
    const response = await ctx.app.inject({ method: 'POST', url: endpoint, payload: {}, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store'); expect(response.body.length).toBeLessThan(2048);
    const link = response.json<{ indexPath: string }>();
    await expect.poll(async () => JSON.parse(await readFile(link.indexPath, 'utf8')).status).toBe('ready');
    const ready = JSON.parse(await readFile(link.indexPath, 'utf8'));
    expect(await readFile(ready.record.absolutePath, 'utf8')).toContain('original readable context');
  } finally { await ctx.close(); }
});

it('reuses a completed unchanged snapshot without reading or hashing history again', async () => {
  const ctx = await createTestApp(); const jobs = new SessionReferenceJobs(ctx.store);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'dsh');
    ctx.store.appendEvent({ sessionId, turnId: 'original', itemKey: 'input', kind: 'user.message', data: { text: 'saved source' } });
    const link = await jobs.prepare(sessionId); jobs.start(link.id);
    await expect.poll(async () => JSON.parse(await readFile(link.indexPath, 'utf8')).status).toBe('ready');
    const pages = vi.spyOn(ctx.store, 'listEvents').mockImplementation(() => { throw new Error('repeat copy must reuse ready record'); });
    expect(await jobs.prepare(sessionId)).toEqual(link); expect(pages).not.toHaveBeenCalled(); pages.mockRestore();
    ctx.store.appendEvent({ sessionId, turnId: 'later', itemKey: 'next', kind: 'assistant.message', data: { text: 'new record' } });
    const next = await jobs.prepare(sessionId); expect(next.throughSeq).toBe(link.throughSeq + 1); expect(next.id).not.toBe(link.id);
  } finally { await jobs.close(); await ctx.close(); }
});

it('records preparation errors and rejects linked directories before copying an index', async () => {
  const ctx = await createTestApp(); const jobs = new SessionReferenceJobs(ctx.store);
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx);
    ctx.store.appendEvent({ sessionId, turnId: 'original', itemKey: 'input', kind: 'user.message', data: { text: 'context to prepare' } });
    const link = await jobs.prepare(sessionId);
    const pages = vi.spyOn(ctx.store, 'listEvents').mockImplementation(() => { throw new Error('original export read failure'); });
    jobs.start(link.id); await jobs.close(); pages.mockRestore();
    const index = JSON.parse(await readFile(link.indexPath, 'utf8'));
    expect(index.status).toBe('failed'); expect(index.error).toContain('original export read failure'); expect(index).not.toHaveProperty('record');
    const other = await seedWorkspaceAndSession(ctx); const root = ctx.store.getWorkspace(other.workspaceId)!.path;
    await symlink(ctx.store.getWorkspace(workspaceId)!.path, join(root, '.webdcc'));
    const fresh = new SessionReferenceJobs(ctx.store);
    await expect(fresh.prepare(other.sessionId)).rejects.toThrow(); await fresh.close();
    expect(await readdir(root)).toEqual(['.webdcc']);
  } finally { await jobs.close(); await ctx.close(); }
});
