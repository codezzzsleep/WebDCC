import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactFileObservation } from '@webdcc/protocol';
import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
it.each(['codex', 'claude-code', 'dsh'])('binds observed %s artifact bytes to their actual source and rejects a stale continuation without sending or writing a draft', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, agent), other = await seedWorkspaceAndSession(ctx, agent);
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    const path = 'deliverables/需求 清单.md';
    await writeFile(join(workspace.path, path), 'version one');
    const saved = ctx.store.appendEvent({ sessionId, turnId: 'answer', itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text: `[Report](<${path}>)\n[Missing](deliverables/missing.md)` } });
    const events = ctx.store.allEvents(sessionId);
    const get = (sourceId = sessionId, filePath = path, seq = saved.seq) => ctx.app.inject({ url: `/api/sessions/${sourceId}/artifact-file?${new URLSearchParams({ path: filePath, seq: String(seq) })}`, headers: { cookie: ctx.cookie } });
    const response = await get();
    expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
    const state = response.json<ArtifactFileObservation>();
    expect(state).toMatchObject({ sessionId, workspaceId, seq: saved.seq, path, status: 'available', file: { content: 'version one', version: hash('version one'), size: 11 } });
    const absolutePath = join(workspace.path, path);
    const alternativePaths = [absolutePath, `./${path}`];
    for (const alternative of alternativePaths) {
      const observed = await get(sessionId, alternative);
      expect(observed.statusCode, alternative).toBe(200);
      expect(observed.json<ArtifactFileObservation>()).toMatchObject({ path: alternative, status: 'available', file: { path, content: 'version one', version: hash('version one') } });
    }
    expect((await get(sessionId, 'deliverables/missing.md')).json()).toMatchObject({ status: 'missing' });
    expect((await get(other.sessionId)).statusCode).toBe(404);
    expect((await get(sessionId, 'deliverables/not-delivered.md')).statusCode).toBe(404);
    expect((await get(sessionId, path, saved.seq + 1)).statusCode).toBe(404);
    expect((await ctx.app.inject({ url: `/api/sessions/${sessionId}/artifact-file?seq=${saved.seq}&path=${encodeURIComponent(path)}` })).statusCode).toBe(401);
    const post = (version: string, sourcePath = path) => ctx.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/artifact-file/continue`, headers: { cookie: ctx.cookie }, payload: { seq: saved.seq, path: sourcePath, version } });
    await writeFile(join(workspace.path, path), 'version two');
    expect((await post(state.file!.version!)).statusCode).toBe(409);
    expect((await get()).json<ArtifactFileObservation>().file?.version).toBe(hash('version two'));
    const continued = await post(hash('version two'));
    expect(continued.statusCode).toBe(200);
    expect(continued.json().text).toContain(hash('version two'));
    expect(continued.json().text).toContain(`来源消息：${saved.seq}`);
    expect(continued.json().text).toContain(JSON.stringify(join(workspace.path, path)));
    for (const alternative of alternativePaths) {
      expect((await post(hash('version two'), alternative)).statusCode).toBe(200);
    }
    expect(ctx.store.allEvents(sessionId)).toEqual(events);
    expect(ctx.store.getDraft(sessionId)?.text ?? '').toBe('');
  } finally { await ctx.close(); }
});

it('reports bounded reads and workspace escapes without inventing a version or returning outside bytes', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx), workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    await writeFile(join(workspace.path, 'deliverables/large.md'), 'x'.repeat(1024 * 1024 + 1));
    const outside = join(ctx.dataDir, 'outside.md'); await writeFile(outside, 'OUTSIDE-CONTENT');
    await symlink(outside, join(workspace.path, 'deliverables/escaped.md'));
    const saved = ctx.store.appendEvent({ sessionId, itemKey: 'answer', kind: 'assistant.message', data: { phase: 'final', text: '[Large](deliverables/large.md)\n[Escaped](deliverables/escaped.md)' } });
    const get = (path: string) => ctx.app.inject({ url: `/api/sessions/${sessionId}/artifact-file?seq=${saved.seq}&path=${encodeURIComponent(path)}`, headers: { cookie: ctx.cookie } });
    const large = (await get('deliverables/large.md')).json<ArtifactFileObservation>();
    expect(large).toMatchObject({ status: 'available', file: { truncated: true } });
    expect(large.file?.version).toBeUndefined();
    const continuation = await ctx.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/artifact-file/continue`, headers: { cookie: ctx.cookie }, payload: { seq: saved.seq, path: 'deliverables/large.md', version: hash('x') } });
    expect(continuation.statusCode).toBe(422);
    const escaped = await get('deliverables/escaped.md');
    expect(escaped.json()).toMatchObject({ status: 'unavailable' });
    expect(escaped.body).not.toContain('OUTSIDE-CONTENT');
    expect((await get('')).statusCode).toBe(404);
  } finally { await ctx.close(); }
});
