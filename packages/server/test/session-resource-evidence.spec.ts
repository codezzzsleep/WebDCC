import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import type { SessionResources } from '@webdcc/protocol';

// Names and call shapes from a captured Claude session; no private bodies.
const capturedSkills = ['webdcc-artifacts', 'deep-research', 'design', 'design-sync', 'dataviz', 'update-config', 'verify', 'debug', 'code-review', 'simplify', 'batch', 'fewer-permission-prompts', 'doctor', 'loop', 'claude-api', 'workflow-authoring', 'run', 'run-skill-generator', 'plugin-authoring'];

it('recovers the captured 19 available Claude skills and two actual invocations without claiming 19 loaded bodies', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.updateSession(sessionId, { nativeId: 'native-main' });
    const common = { sessionId, turnId: 'captured' };
    ctx.store.appendEvent({ ...common, itemKey: 'init', kind: 'internal', data: { nativeType: 'system/init' }, native: { type: 'system', subtype: 'init', session_id: 'native-main', skills: capturedSkills, memory_paths: { auto: '/native/project/memory/' }, apiKeySource: 'PRIVATE_CONFIG', content: 'PRIVATE_BODY' } });
    for (const skill of ['webdcc-artifacts', 'claude-api']) {
      ctx.store.appendEvent({ ...common, itemKey: skill, kind: 'tool.call', data: { name: 'Skill', input: { skill, args: 'PRIVATE_ARGS' }, status: 'running' } });
      ctx.store.appendEvent({ ...common, itemKey: skill, kind: 'tool.call', data: { name: 'Skill', input: { skill, args: 'PRIVATE_ARGS' }, status: 'completed', output: 'PRIVATE_BODY' } });
    }
    const before = ctx.store.allEvents(sessionId);
    const response = await ctx.app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/resources`, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    const result = response.json<SessionResources>();
    expect(result.context?.skills).toMatchObject({ total: 19, complete: true, nativeId: 'native-main' });
    expect(result.context?.skills?.entries.map(entry => entry.name)).toEqual(capturedSkills);
    expect(result.totals.skills).toBe(2);
    expect(result.skills).toEqual(expect.arrayContaining(['webdcc-artifacts', 'claude-api'].map(name => expect.objectContaining({ name, source: 'skill-invocation', status: 'completed' }))));
    expect(result.memory).toEqual([]);
    expect(result.context?.memoryLocations).toEqual([expect.objectContaining({ name: 'auto', reference: '/native/project/memory/' })]);
    expect(response.body).not.toMatch(/PRIVATE_|loaded/);
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await ctx.close(); }
});

it('preserves failures, distinguishes child evidence and excludes foreign-session and pre-reset observations', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    const other = await seedWorkspaceAndSession(ctx, 'claude-code');
    const old = ctx.store.appendEvent({ sessionId, itemKey: 'old', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'old' }, status: 'completed' } });
    ctx.store.saveConversation(sessionId, { id: 'reset', uuid: 'boundary', resetSeq: old.seq });
    ctx.store.appendEvent({ sessionId: other.sessionId, itemKey: 'foreign', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'foreign' }, status: 'completed' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'child', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'child' }, status: 'completed' }, native: { parent_tool_use_id: 'parent' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'failed', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'verify' }, status: 'running' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'failed', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'verify' }, status: 'failed' } });
    const result = ctx.store.sessionResources(sessionId);
    expect(result.skills).toEqual([expect.objectContaining({ name: 'verify', status: 'failed' }), expect.objectContaining({ name: 'child', status: 'completed', scope: 'subagent', parentToolUseId: 'parent' })]);
    expect(result.context?.skills).toBeUndefined();
  } finally { await ctx.close(); }
});

it('retains the same skill used by parent and child and prevents child init from replacing the parent catalog', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.updateSession(sessionId, { nativeId: 'main' });
    const init = { type: 'system', subtype: 'init', session_id: 'main' };
    ctx.store.appendEvent({ sessionId, itemKey: 'main-init', kind: 'internal', data: { nativeType: 'system/init' }, native: { ...init, skills: ['main-only'] } });
    ctx.store.appendEvent({ sessionId, itemKey: 'child-init', kind: 'internal', data: { nativeType: 'system/init' }, native: { ...init, parent_tool_use_id: 'child', skills: ['child-only'] } });
    for (const parent of [null, 'child']) {
      ctx.store.appendEvent({ sessionId, itemKey: `call-${parent}`, kind: 'tool.call', data: { name: 'Skill', input: { skill: 'shared' }, status: 'completed' }, native: { parent_tool_use_id: parent } });
      ctx.store.appendEvent({ sessionId, itemKey: `read-${parent}`, kind: 'file.read', data: { path: '/memory/shared.md', status: 'completed' }, native: { parent_tool_use_id: parent } });
    }
    const result = ctx.store.sessionResources(sessionId);
    expect(result.context?.skills?.entries).toEqual([{ name: 'main-only' }]);
    expect(result.totals.skills).toBe(2); expect(result.skills.filter(entry => entry.scope === 'subagent')).toHaveLength(1);
    expect(result.totals.memory).toBe(2); expect(result.memory.filter(entry => entry.scope === 'subagent')).toHaveLength(1);
  } finally { await ctx.close(); }
});

it('keeps native memory recall references distinct from configured directories and local file reads', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.appendEvent({ sessionId, itemKey: 'recall', kind: 'unknown', data: { nativeType: 'system/memory_recall' }, native: {
      type: 'system', subtype: 'memory_recall', mode: 'synthesize', session_id: 'main',
      memories: [{ path: '/native/memory/decisions.txt', scope: 'personal', content: 'PRIVATE_MEMORY' }, { path: '<synthesis:/native/memory/>', content: 'PRIVATE_MEMORY' }, { path: 'https://PRIVATE_USER:PRIVATE_PASSWORD@organization.example/memory?token=PRIVATE_TOKEN#PRIVATE_HASH', scope: 'organization', content: 'PRIVATE_MEMORY' }],
    } });
    const result = ctx.store.sessionResources(sessionId);
    expect(result.totals.memory).toBe(3);
    expect(result.memory).toContainEqual(expect.objectContaining({ path: '/native/memory/decisions.txt', source: 'memory-recall' }));
    for (const reference of ['<synthesis:/native/memory/>', 'https://organization.example/memory']) {
      const entry = result.memory.find(item => item.reference === reference);
      expect(entry).toBeDefined(); expect(entry?.path).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
    expect(result.context?.memoryLocations).toEqual([]);
  } finally { await ctx.close(); }
});

it('records Codex native memory citations without parsing assistant claims or treating instruction files as memory', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.appendEvent({ sessionId, itemKey: 'claim', kind: 'assistant.message', data: { text: 'I loaded every memory file' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'instructions', kind: 'file.read', data: { path: 'AGENTS.md', status: 'completed' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'citation', kind: 'assistant.message', data: { text: 'Summary' }, native: { type: 'agentMessage', memoryCitation: { entries: [{ path: '/native/memories/MEMORY.md', lineStart: 1, lineEnd: 5, note: 'PRIVATE_NOTE' }], threadIds: ['PRIVATE_THREAD'] } } });
    const result = ctx.store.sessionResources(sessionId);
    expect(result.memory).toEqual([expect.objectContaining({ path: '/native/memories/MEMORY.md', source: 'memory-citation' })]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|I loaded/);
  } finally { await ctx.close(); }
});

it('distinguishes a complete empty catalog from unknown and invalidates missing or replaced native snapshots', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.updateSession(sessionId, { nativeId: 'selected' });
    expect(ctx.store.sessionResources(sessionId).context?.skills).toBeUndefined();
    const init = (id: string, native: Record<string, unknown>) => ctx.store.appendEvent({ sessionId, itemKey: id, kind: 'internal', data: { nativeType: 'system/init' }, native: { type: 'system', subtype: 'init', session_id: 'selected', ...native } });
    init('empty', { skills: [] });
    expect(ctx.store.sessionResources(sessionId).context?.skills).toMatchObject({ total: 0, complete: true, entries: [] });
    init('missing', {});
    expect(ctx.store.sessionResources(sessionId).context?.skills).toBeUndefined();
    init('partial', { skills: ['valid', { invalid: true }] });
    expect(ctx.store.sessionResources(sessionId).context?.skills).toMatchObject({ total: 1, complete: false });
    ctx.store.updateSession(sessionId, { nativeId: 'replacement' });
    expect(ctx.store.sessionResources(sessionId).context?.skills).toBeUndefined();
    const boundary = init('reset', { session_id: 'replacement', skills: capturedSkills });
    ctx.store.saveConversation(sessionId, { id: 'reset', uuid: 'boundary', resetSeq: boundary.seq });
    expect(ctx.store.sessionResources(sessionId).context?.skills).toBeUndefined();
  } finally { await ctx.close(); }
});
