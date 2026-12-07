import { expect, it } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import type { AgentAdapter, CreateOpts } from '@webdcc/protocol';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

async function setup() {
  const ctx = await createTestApp(); const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
  let version = '0.172.0'; const resumes: CreateOpts[] = [];
  adapter.codexSubagentModels = async () => ({ version, models: [{ id: 'parent', label: 'Parent' }, { id: 'child', label: 'Child', reasoningEfforts: ['low', 'high'] }] });
  adapter.nativeState = async () => ({ turnActive: false, transport: 'live', thread: { status: { type: 'idle' } } });
  const resume = adapter.resume.bind(adapter); adapter.resume = async opts => { resumes.push(opts); await resume(opts); };
  ctx.manager.registerAdapter(adapter); const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
  return { ctx, adapter, sessionId, resumes, version(value: string) { version = value; } };
}

it.each(['0.172.0', '0.173.0'])('optional child defaults and private skill roots survive same-native resume on %s without sending or workspace edits', async version => {
  const h = await setup(); const { ctx, sessionId } = h;
  h.version(version);
  try {
    const original = ctx.store.getSession(sessionId)!;
    const before = await ctx.manager.codexSubagentSettings(sessionId);
    const settings = await ctx.manager.setCodexSubagentSettings(sessionId, { revision: before.revision, preferences: { model: 'child', reasoningEffort: 'high', catalogSkill: true } });
    expect(settings.preferences).toEqual({ model: 'child', reasoningEffort: 'high', catalogSkill: true });
    expect(ctx.store.getSession(sessionId)?.nativeId).toBe(original.nativeId);
    expect(ctx.store.getSession(sessionId)?.model).toBe(original.model);
    const launch = h.resumes.at(-1)!;
    expect(launch.codexSubagents).toMatchObject({ model: 'child', reasoningEffort: 'high', catalogSkill: true });
    const skill = join(launch.codexSubagents!.skillRoot!, 'webdcc-model-routing');
    expect(await readFile(join(skill, 'SKILL.md'), 'utf8')).toContain('spawn_agent');
    expect(JSON.parse(await readFile(join(skill, 'catalog.json'), 'utf8'))).toMatchObject({ nativeVersion: version, models: [{ id: 'parent' }, { id: 'child' }] });
    expect(await readdir(ctx.store.getWorkspace(original.workspaceId)!.path)).toEqual([]);
    expect(ctx.store.allEvents(sessionId).some(event => event.kind === 'user.message')).toBe(false);
    expect(ctx.store.journal.queue(sessionId)).toEqual([]);
    await ctx.manager.dispose(sessionId);
    await ctx.manager.connectNativeControls(sessionId, { commandId: 'cold-child-settings', action: { type: 'connect' } });
    expect(h.resumes.at(-1)?.codexSubagents?.model).toBe('child');
    expect(h.resumes.at(-1)?.codexSubagents?.skillRoot).not.toBe(launch.codexSubagents!.skillRoot);
  } finally { await ctx.close(); }
});

it('rejects stale catalogs, invented models/efforts, active native work and restores preferences after rejected startup', async () => {
  const h = await setup(); const { ctx, sessionId } = h;
  try {
    const s = await ctx.manager.codexSubagentSettings(sessionId);
    for (const preferences of [{ model: 'invented', catalogSkill: false }, { model: 'child', reasoningEffort: 'invented', catalogSkill: false }]) await expect(ctx.manager.setCodexSubagentSettings(sessionId, { revision: s.revision, preferences })).rejects.toMatchObject({ statusCode: 400 });
    await expect(ctx.manager.setCodexSubagentSettings(sessionId, { revision: 'stale', preferences: { catalogSkill: false } })).rejects.toMatchObject({ statusCode: 409 });
    h.adapter.nativeState = async () => ({ turnActive: true, transport: 'live', thread: { status: { type: 'active' } } });
    await expect(ctx.manager.setCodexSubagentSettings(sessionId, { revision: s.revision, preferences: { model: 'child', catalogSkill: false } })).rejects.toMatchObject({ statusCode: 409 });
    h.adapter.nativeState = async () => ({ turnActive: false, transport: 'live', thread: { status: { type: 'idle' } } });
    h.adapter.resume = async () => { throw new Error('native startup refused'); };
    await expect(ctx.manager.setCodexSubagentSettings(sessionId, { revision: s.revision, preferences: { model: 'child', catalogSkill: false } })).rejects.toThrow('native startup refused');
    expect(ctx.store.codexSubagentPreferences(sessionId)).toEqual({ catalogSkill: false });
  } finally { await ctx.close(); }
});

it('can remove unsupported optional settings after a native upgrade without launching an incompatible extension', async () => {
  const h = await setup(); const { ctx, sessionId } = h;
  try {
    ctx.store.saveCodexSubagentPreferences(sessionId, { model: 'child', catalogSkill: true });
    await ctx.manager.dispose(sessionId); h.version('0.169.0');
    const before = await ctx.manager.codexSubagentSettings(sessionId); expect(before.supported).toBe(false);
    const result = await ctx.manager.setCodexSubagentSettings(sessionId, { revision: before.revision, preferences: { catalogSkill: false } });
    expect(result.preferences).toEqual({ catalogSkill: false }); expect(h.resumes).toEqual([]);
  } finally { await ctx.close(); }
});
