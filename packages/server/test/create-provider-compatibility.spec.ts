import { expect, it } from 'vitest';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { createTestApp } from './helpers.js';

it.each([
  { agent: 'claude-code', protocols: ['openai-responses'] },
  { agent: 'codex', protocols: ['anthropic-messages'] },
  { agent: 'dsh', protocols: ['openai-responses'] },
])('rejects incompatible $agent creation before persisting or launching', async ({ agent, protocols }) => {
  const ctx = await createTestApp();
  try {
    let creates = 0;
    const adapter = new FakeAdapter({ id: agent }); const create = adapter.create.bind(adapter);
    adapter.create = async options => { creates++; return create(options); }; ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('creation protocols', ctx.dataDir);
    const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie }, payload: { name: 'single protocol', baseUrl: 'https://fixture.invalid/v1', protocols, models: ['test-model'], apiKey: 'controlled-key' } });
    expect(response.statusCode).toBe(200); const providerId = response.json().id as string;
    const result = await ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command: { op: 'create-session', clientCommandId: `incompatible-${agent}`, workspaceId: workspace.id, agent, providerId, model: 'test-model' } } });
    expect(result.json()).toMatchObject({ ok: false, code: 'bad-request', error: expect.stringContaining('所需协议') }); expect(creates).toBe(0); expect(ctx.store.listSessions()).toHaveLength(0);
  } finally { await ctx.close(); }
});

it('rejects missing Provider identity with a clear error before a session exists', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('missing provider', ctx.dataDir);
    await expect(ctx.manager.createSession({ workspaceId: workspace.id, agent: 'codex', providerId: 'not-found' })).rejects.toThrow('Provider');
    expect(ctx.store.listSessions()).toHaveLength(0);
  } finally { await ctx.close(); }
});

it.each(['codex', 'claude-code', 'dsh'])('retains native null Provider creation for %s', async agent => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('native provider', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent, providerId: null });
    expect(session.agent).toBe(agent); expect(session.providerId).toBeNull();
  } finally { await ctx.close(); }
});

it.each([{ agent: 'codex', protocols: ['openai-responses'] }, { agent: 'claude-code', protocols: ['anthropic-messages'] }])('passes compatible $agent Provider configuration to its actual launch', async ({ agent, protocols }) => {
  const ctx = await createTestApp();
  try {
    const adapter = new FakeAdapter({ id: agent }); const create = adapter.create.bind(adapter); let seen: unknown;
    adapter.create = async options => { seen = options.provider; return create(options); }; ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('compatible provider', ctx.dataDir);
    const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie }, payload: { name: 'compatible', baseUrl: 'https://fixture.invalid', protocols, models: ['model'], apiKey: 'controlled-key' } });
    const providerId = response.json().id as string;
    await ctx.manager.createSession({ workspaceId: workspace.id, agent, providerId });
    expect(seen).toMatchObject({ id: providerId, protocols });
  } finally { await ctx.close(); }
});
