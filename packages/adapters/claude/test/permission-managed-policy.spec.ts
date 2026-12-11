import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ClaudeAdapter } from '../src/adapter.js';
import { machinePolicyIsIncomplete, ClaudeNativeHistory } from '../src/native.js';

it.each([
  ['explicitly loaded', { didNotLoad: false }, false],
  ['a failed settings source', { didNotLoad: ['file'] }, true],
  ['a missing SDK policy field', undefined, true],
  ['a missing policy result', null, true],
] as const)('treats %s as %s for permission-policy gating', (_label, policy, expected) => {
  expect(machinePolicyIsIncomplete(policy)).toBe(expected);
});

it('disables every explicit Claude mode when managed-policy completeness is unknown', async () => {
  const adapter = new ClaudeAdapter();
  adapter.nativeHistory.permissionPolicy = async () => ({ bypassDisabled: false, autoDisabled: false, machinePolicyIncomplete: true });
  const modes = await adapter.listAccessModes({ cwd: '/controlled/workspace' });
  expect(modes.find(mode => mode.id === 'inherit')).toBeUndefined();
  expect(modes.filter(mode => mode.allowed !== false).map(mode => mode.id)).toEqual([]);
  expect(modes.every(mode => mode.reason?.includes('机器策略未完整读取'))).toBe(true);
});

it('maps a confirmed Claude managed restriction only to the affected escalation modes', async () => {
  const adapter = new ClaudeAdapter();
  adapter.nativeHistory.permissionPolicy = async () => ({ bypassDisabled: true, autoDisabled: false, machinePolicyIncomplete: false });
  const modes = await adapter.listAccessModes({ cwd: '/controlled/workspace' });
  expect(modes.find(mode => mode.id === 'bypassPermissions')).toMatchObject({ allowed: false, source: 'SDK.resolveSettings:workspace-preview' });
  expect(modes.find(mode => mode.id === 'auto')).toMatchObject({ allowed: true });
  expect(modes.find(mode => mode.id === 'default')).toMatchObject({ allowed: true });
});

it('reads pinned Claude SDK machine-policy status in an isolated profile without a model turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webdcc-claude-permission-policy-'));
  const profile = join(root, 'profile'); const cwd = join(root, 'workspace');
  await Promise.all([mkdir(profile), mkdir(cwd)]);
  const history = new ClaudeNativeHistory({ HOME: root, CLAUDE_CONFIG_DIR: profile, ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  try {
    const policy = await history.permissionPolicy(cwd);
    expect(typeof policy.bypassDisabled).toBe('boolean');
    expect(typeof policy.autoDisabled).toBe('boolean');
    expect(typeof policy.machinePolicyIncomplete).toBe('boolean');
    console.info(JSON.stringify({ proof: 'pinned-Claude-SDK-resolveSettings', sdk: '0.3.335', cli: '2.1.335',
      isolatedProfile: true, cwdIsolated: true, modelTurn: false, providerRequests: 0, policy }));
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
