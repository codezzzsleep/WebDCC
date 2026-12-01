import { expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { prepareArtifactExtension } from '../src/platform-extensions.js';
import { ClaudeAdapter } from '../../adapters/claude/src/adapter.js';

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
    const opts = { sessionId: 'test', cwd: ctx.dataDir, providerId: null, model: 'opus', artifactExtension: extension };
    const spec = new ClaudeAdapter().buildLaunchSpec(opts);
    expect(spec.sdkOptions).toMatchObject({ plugins: [{ type: 'local', path: extension.root }], systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['user', 'project', 'local'], model: 'opus' });
    expect(spec.sdkOptions).not.toHaveProperty('allowedTools'); expect(spec.sdkOptions).not.toHaveProperty('strictMcpConfig');
    await writeFile(join(extension.root, 'skills/webdcc-artifacts/SKILL.md'), 'changed');
    await expect(prepareArtifactExtension(ctx.dataDir)).rejects.toThrow('副本已变化');
  } finally { await ctx.close(); }
});
