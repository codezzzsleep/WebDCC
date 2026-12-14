import { expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { prepareArtifactExtension, syncHostConfigSkills } from '../src/platform-extensions.js';
import { ClaudeAdapter } from '../../adapters/claude/src/adapter.js';
import { AntigravityAdapter } from '../../adapters/antigravity/src/adapter.js';
import { FakeAdapter } from '@webdcc/fake-adapter';
import type { CreateOpts } from '@webdcc/protocol';

it.each([
  ['0.169.0', false], ['0.171.99', false], ['0.172.0-rc.1', false], ['0.172.0', true],
  ['0.173.0', true], ['0.174.0', true], ['0.177.0', true], ['0.178.0-beta', false],
] as const)('checks the stable Codex version floor for optional platform extensions (%s)', async (version, supported) => {
  const ctx = await createTestApp();
  const adapter = new FakeAdapter({ id: 'codex' }); const launches: CreateOpts[] = [];
  adapter.probe = async () => ({ installed: true, version, compatible: true, auth: 'unknown' });
  const create = adapter.create.bind(adapter);
  adapter.create = async opts => { launches.push(opts); return create(opts); };
  ctx.manager.registerAdapter(adapter);
  try {
    const defaults = ctx.store.extensionSettings();
    ctx.store.saveExtensionSettings('default', defaults.revision, { codex: 'on', 'claude-code': 'inherit', dsh: 'inherit' });
    const workspace = ctx.store.createWorkspace('extensions', ctx.dataDir);
    const creating = ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex' });
    if (supported) {
      await creating; expect(launches).toHaveLength(1); expect(launches[0]?.artifactExtension?.root).toBeTruthy();
    } else {
      await expect(creating).rejects.toThrow('未验证平台扩展'); expect(launches).toEqual([]);
    }
  } finally { await ctx.close(); }
});

it('resolves defaults, workspace and session choices with compare-and-swap while preserving user native configuration', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx);
    const defaults = ctx.store.extensionSettings(); expect(defaults.effective.codex).toBe(false);
    ctx.store.saveExtensionSettings('default', defaults.revision, { codex: 'on', 'claude-code': 'on', dsh: 'inherit' });
    const workspace = ctx.store.extensionSettings(`workspace:${workspaceId}`);
    expect(workspace.effective).toMatchObject({ codex: true, 'claude-code': true, dsh: false });
    ctx.store.saveExtensionSettings(workspace.scope, workspace.revision, { codex: 'off', 'claude-code': 'inherit', dsh: 'inherit' });
    const session = ctx.store.extensionSettings(`session:${sessionId}`); expect(session.effective.codex).toBe(false);
    ctx.store.saveExtensionSettings(session.scope, session.revision, { codex: 'on', 'claude-code': 'inherit', dsh: 'inherit' });
    expect(ctx.store.extensionSettings(session.scope).effective.codex).toBe(true);
    expect(() => ctx.store.saveExtensionSettings(session.scope, session.revision, session.preferences)).toThrow('已变化');
    expect(() => ctx.store.saveExtensionSettings('default', ctx.store.extensionSettings().revision, { codex: 'on', 'claude-code': 'inherit', dsh: 'on' })).toThrow('实际Host');
    expect((await ctx.app.inject({ url: '/api/extensions' })).statusCode).toBe(401);
  } finally { await ctx.close(); }
});

it('provides an immutable official plugin/skill root and leaves Claude preset, tools, model and settings discovery intact', async () => {
  const ctx = await createTestApp();
  try {
    const extension = await prepareArtifactExtension(ctx.dataDir);
    expect(await prepareArtifactExtension(ctx.dataDir)).toEqual(extension);
    expect(await readFile(join(extension.root, 'skills/webdcc-artifacts/SKILL.md'), 'utf8')).toContain('deliverables/');
    const configSkill = await readFile(join(extension.root, 'skills/webdcc-config/SKILL.md'), 'utf8');
    expect(configSkill).toContain('WDCC_TOKEN');
    expect(configSkill).not.toContain('WDCC_PASSWORD');
    expect(await readFile(join(extension.root, '.agents/skills/webdcc-config/SKILL.md'), 'utf8')).toBe(configSkill);
    const opts = { sessionId: 'test', cwd: ctx.dataDir, providerId: null, model: 'opus', artifactExtension: extension };
    const spec = new ClaudeAdapter().buildLaunchSpec(opts);
    expect(spec.sdkOptions).toMatchObject({ plugins: [{ type: 'local', path: extension.root }], systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['user', 'project', 'local'], model: 'opus' });
    expect(spec.sdkOptions).not.toHaveProperty('allowedTools'); expect(spec.sdkOptions).not.toHaveProperty('strictMcpConfig');
    const agSpec = new AntigravityAdapter().buildLaunchSpec(opts);
    expect(agSpec.args).toContain('--add-dir');
    expect(agSpec.args).toContain(extension.root);
    const synced = await syncHostConfigSkills({ HOME: join(ctx.dataDir, 'fake-home') });
    expect(synced).toHaveLength(4);
    for (const file of synced) expect(await readFile(file, 'utf8')).toBe(configSkill);
    await writeFile(join(extension.root, 'skills/webdcc-artifacts/SKILL.md'), 'changed');
    await expect(prepareArtifactExtension(ctx.dataDir)).rejects.toThrow('副本已变化');
  } finally { await ctx.close(); }
});
