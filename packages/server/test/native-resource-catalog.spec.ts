import { expect, it } from 'vitest';
import type { AgentAdapter, SessionNativeResourceSnapshot } from '@webdcc/protocol';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { createTestApp } from './helpers.js';
import { nativeResourceCatalog } from '../src/native-resource-catalog.js';

const catalogs = (cwd: string) => ({
  codex: { skills: { available: true, value: { data: [{ cwd, skills: [{ name: 'codex-visible', path: '/skills/one/SKILL.md', enabled: true, description: 'PRIVATE_DESCRIPTION' }, { name: 'codex-disabled', path: '/skills/two/SKILL.md', enabled: false }], errors: [] }] } }, mcp: { available: true, value: { data: [{ name: 'codex-reference', authStatus: 'oAuth', tools: { lookup: { description: 'PRIVATE_SCHEMA' } }, config: { token: 'PRIVATE_TOKEN' } }], nextCursor: null } } },
  'claude-code': { mcp: [{ name: 'claude-reference', status: 'connected', tools: [{ name: 'lookup', description: 'PRIVATE_SCHEMA' }], config: { url: 'https://example.invalid/?secret=PRIVATE_TOKEN' } }], commands: [{ name: 'not-proof-of-a-skill' }] },
  dsh: { skills: { skills: [{ name: 'dsh-visible', description: 'PRIVATE_DESCRIPTION', modelInvocable: true }, { name: 'dsh-user-only', description: 'PRIVATE_DESCRIPTION', modelInvocable: false }] }, mcp: [{ name: 'unverified-host-level' }] },
});

it.each(['codex', 'claude-code', 'dsh'] as const)('reads %s resource metadata only after explicit connection, without sending a turn', async agent => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('resources', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent });
    ctx.store.updateSession(session.id, { nativeId: 'native' });
    const adapter: AgentAdapter = new FakeAdapter({ id: agent });
    let reads = 0, sends = 0;
    adapter.nativeState = () => ({ nativeId: 'native', turnActive: false });
    adapter.nativeCatalog = async () => { reads++; return catalogs(workspace.path)[agent]; };
    adapter.send = async () => { sends++; };
    ctx.manager.registerAdapter(adapter);
    const url = `/api/sessions/${session.id}/resources/native`, headers = { cookie: ctx.cookie };
    expect((await ctx.app.inject({ url })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url, headers })).statusCode).toBe(409);
    expect(ctx.manager.getRuntime(session.id)).toBeUndefined(); expect(reads).toBe(0);
    await ctx.app.inject({ url: `/api/sessions/${session.id}/resources`, headers });
    expect(ctx.manager.getRuntime(session.id)).toBeUndefined(); expect(reads).toBe(0);
    await ctx.manager.connectNativeControls(session.id, { commandId: `connect-${agent}`, action: { type: 'connect' } });
    const before = reads;
    const response = await ctx.app.inject({ url, headers });
    expect(response.statusCode).toBe(200);
    const result = response.json<SessionNativeResourceSnapshot>();
    expect(result).toMatchObject({ sessionId: session.id, agent, nativeId: 'native', runtime: expect.any(Object), observedAt: expect.any(String) });
    if (agent === 'dsh') { expect(result.skills?.total).toBe(2); expect(result.mcp).toBeUndefined(); }
    else expect(result.mcp).toMatchObject({ total: 1, complete: true, entries: [expect.objectContaining({ toolCount: 1 })] });
    if (agent === 'claude-code') expect(result.skills).toBeUndefined();
    expect(reads).toBe(before + 1); expect(sends).toBe(0);
    expect(response.body).not.toMatch(/PRIVATE_|unverified-host-level|not-proof-of-a-skill/);
  } finally { await ctx.close(); }
});

it('does not convert failed, missing, partial, paginated or another cwd catalog into a complete empty inventory', () => {
  expect(nativeResourceCatalog('codex', { skills: { available: false }, mcp: { available: false } }, '/cwd')).toEqual({});
  expect(nativeResourceCatalog('dsh', { skills: { unavailable: true } }, '/cwd')).toEqual({});
  const catalog = catalogs('/cwd').codex;
  expect(nativeResourceCatalog('codex', catalog, '/different').skills).toBeUndefined();
  expect(nativeResourceCatalog('codex', { ...catalog, mcp: { available: true, value: { data: [], nextCursor: 'another-page' } } }, '/cwd').mcp).toMatchObject({ total: 0, complete: false });
  expect(nativeResourceCatalog('codex', { mcp: { available: true, value: { data: [], nextCursor: null } } }, '/cwd').mcp).toMatchObject({ total: 0, complete: true });
  expect(nativeResourceCatalog('codex', { skills: { available: true, value: { data: [{ cwd: '/cwd', skills: [], errors: [{ message: 'PRIVATE_ERROR' }] }] } } }, '/cwd').skills).toMatchObject({ total: 0, complete: false });
  expect(nativeResourceCatalog('claude-code', { mcp: [{ invalid: true }] }, '/cwd').mcp).toMatchObject({ total: 0, complete: false });
});

it('bounds catalog entries while preserving a known complete total', () => {
  const result = nativeResourceCatalog('claude-code', { mcp: Array.from({ length: 205 }, (_, i) => ({ name: `server-${i}` })) }, '/cwd');
  expect(result.mcp?.total).toBe(205); expect(result.mcp?.entries).toHaveLength(200); expect(result.mcp?.complete).toBe(true);
});
