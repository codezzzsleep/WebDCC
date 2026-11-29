import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import type { SessionResources } from '@webdcc/protocol';

it.each(['codex', 'claude-code', 'dsh'])('indexes complete %s session references without loading bodies, activating native runtime or changing history', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, agent);
    const other = await seedWorkspaceAndSession(ctx, agent);
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    const common = { sessionId, turnId: 'original' };
    ctx.store.insertFile({ id: 'uploaded', name: 'spec.md', mime: 'text/markdown', size: 42, sha256: 'a'.repeat(64) });
    ctx.store.appendEvent({ ...common, itemKey: 'input', kind: 'user.message', data: { text: 'Read this file', contentParts: { version: 1, parts: [{ type: 'file', fileId: 'uploaded' }, { type: 'skill', skillId: 'native-skill', name: 'native-skill' }] } } });
    ctx.store.appendEvent({ ...common, itemKey: 'read', kind: 'file.read', data: { path: 'docs/spec.md', status: 'running' } });
    const read = ctx.store.appendEvent({ ...common, itemKey: 'read', kind: 'file.read', data: { path: 'docs/spec.md', status: 'completed' } });
    ctx.store.appendEvent({ ...common, itemKey: 'native-read', kind: 'command', data: { command: 'cat MEMORY.md .skills/test/SKILL.md', cwd: workspace.path, status: 'completed', outputTail: 'PRIVATE_BODY_NOT_IN_INDEX' }, native: { commandActions: [{ type: 'read', path: `${workspace.path}/MEMORY.md` }, { type: 'read', path: `${workspace.path}/.skills/test/SKILL.md` }] } });
    ctx.store.appendEvent({ ...common, itemKey: 'write', kind: 'file.change', data: { changes: [{ path: 'result.txt', kind: 'add', added: 1, removed: 0, diff: 'PRIVATE_PATCH_NOT_IN_INDEX' }], status: 'completed' } });
    ctx.store.appendEvent({ ...common, itemKey: 'failed', kind: 'file.change', data: { changes: [{ path: 'refused.txt', kind: 'add', added: 1, removed: 0 }], status: 'completed' }, native: { type: 'fileChange', status: 'declined' } });
    ctx.store.appendEvent({ ...common, itemKey: 'tool-denied', kind: 'file.read', data: { path: 'denied.md', status: 'completed' }, native: { message: { content: [{ type: 'tool_result', tool_use_id: 'denied', is_error: true }] } } });
    ctx.store.appendEvent({ ...common, itemKey: 'delete', kind: 'file.change', data: { changes: [{ path: 'removed.txt', kind: 'delete', added: 0, removed: 1 }], status: 'completed' } });
    ctx.store.appendEvent({ ...common, itemKey: 'reply', kind: 'assistant.message', data: { text: `[Report](${workspace.path}/report.md:12) [Site](https://example.test) [Image](<${workspace.path}/result image.png>)` } });
    for (let i = 0; i < 240; i++) ctx.store.appendEvent({ ...common, itemKey: `gap-${i}`, kind: 'command', data: { command: 'unclassified command', status: 'completed', outputTail: 'unrelated big output' } });
    ctx.store.appendEvent({ sessionId: other.sessionId, itemKey: 'foreign', kind: 'file.read', data: { path: 'foreign.md', status: 'completed' } });
    const events = ctx.store.allEvents(sessionId);
    const url = `/api/sessions/${sessionId}/resources`;
    expect((await ctx.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const response = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
    const result = response.json<SessionResources>();
    expect(result.sessionId).toBe(sessionId); expect(result.throughSeq).toBe(events.at(-1)!.seq);
    expect(result.inputs.filter(entry => entry.path === 'docs/spec.md')).toEqual([expect.objectContaining({ seq: read.seq, status: 'completed' })]);
    expect(result.inputs).toContainEqual(expect.objectContaining({ fileId: 'uploaded', name: 'spec.md', source: 'attachment' }));
    expect(result.inputs).toContainEqual(expect.objectContaining({ path: 'denied.md', status: 'failed' }));
    expect(result.outputs).toContainEqual(expect.objectContaining({ path: 'refused.txt', status: 'failed' }));
    expect(result.outputs).toContainEqual(expect.objectContaining({ path: 'removed.txt', status: 'deleted' }));
    expect(result.outputs).toContainEqual(expect.objectContaining({ path: 'report.md', source: 'reply-link', status: 'unknown' }));
    expect(result.outputs).toContainEqual(expect.objectContaining({ path: 'result image.png', source: 'reply-link' }));
    expect(result.memory).toEqual([expect.objectContaining({ path: 'MEMORY.md', source: 'read' })]);
    expect(result.skills).toContainEqual(expect.objectContaining({ name: 'test', path: '.skills/test/SKILL.md' }));
    expect(result.skills).toContainEqual(expect.objectContaining({ name: 'native-skill', source: 'skill-selection' }));
    expect(response.body).not.toMatch(/PRIVATE_BODY|PRIVATE_PATCH|foreign\.md|unrelated big output|example\.test/);
    expect(ctx.store.allEvents(sessionId)).toEqual(events);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/sessions/absent/resources', headers: { cookie: ctx.cookie } })).statusCode).toBe(404);
  } finally { await ctx.close(); }
});

it('honors conversation reset and exposes bounded coverage of distinct file paths', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx);
    const previous = ctx.store.appendEvent({ sessionId, itemKey: 'old', kind: 'file.read', data: { path: 'old.md' } });
    ctx.store.saveConversation(sessionId, { id: 'new-conversation', uuid: 'boundary', resetSeq: previous.seq });
    for (let i = 0; i < 205; i++) ctx.store.appendEvent({ sessionId, itemKey: `file-${i}`, kind: 'file.read', data: { path: `new-${i}.md`, status: 'completed' } });
    const result = ctx.store.sessionResources(sessionId);
    expect(result.resetSeq).toBe(previous.seq); expect(result.totals.inputs).toBe(205); expect(result.inputs).toHaveLength(200);
    expect(result.inputs[0]?.path).toBe('new-204.md'); expect(result.inputs.some(entry => entry.path === 'old.md')).toBe(false);
  } finally { await ctx.close(); }
});
