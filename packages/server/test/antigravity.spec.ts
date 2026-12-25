import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { AntigravityAdapter } from '../../adapters/antigravity/src/adapter.js';
import { isCommand } from '@webdcc/protocol';
import { CapabilityRegistry } from '../src/capability-registry.js';
import { createTestApp, type TestApp } from './helpers.js';

let ctx: TestApp;
const fixture = fileURLToPath(new URL('../../adapters/antigravity/test/fixtures/acp.mjs', import.meta.url));
beforeAll(async () => {
  ctx = await createTestApp();
  ctx.manager.registerAdapter(new AntigravityAdapter({ command: process.execPath, args: [fixture] }));
});
afterAll(async () => { await ctx.close(); });

describe('Antigravity through WebDCC API and durable event store (controlled ACP)', () => {
  it('advertises the fourth runtime, its native catalog and honest capability acceptance', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/api/meta', headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json().agents.antigravity).toMatchObject({ adapterKind: 'real', installed: true, version: '1.5.29', auth: 'ok', compatible: true });
    const catalog = await ctx.app.inject({ method: 'GET', url: '/api/models?agent=antigravity', headers: { cookie: ctx.cookie } });
    expect(catalog.json().models).toEqual(['native-default', 'native-other']);
    const capabilities = await new CapabilityRegistry(ctx.store, ctx.manager).snapshot();
    expect(capabilities.runtimes.find(runtime => runtime.agent === 'antigravity')).toMatchObject({ compatibility: 'compatible' });
    expect(capabilities.capabilities.filter(capability => capability.agent === 'antigravity').every(capability => !capability.structuredVerified)).toBe(true);
  });
  it('accepts the create command and stores native output once under replayed send commands', async () => {
    const workspace = ctx.store.createWorkspace('Antigravity workspace', ctx.dataDir);
    const command = { op: 'create-session', workspaceId: workspace.id, agent: 'antigravity', providerId: null, clientCommandId: 'antigravity-create' };
    expect(isCommand(command)).toBe(true);
    const create = await ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command } });
    expect(create.statusCode).toBe(200);
    await expect.poll(() => ctx.store.listSessions().filter(session => session.workspaceId === workspace.id && session.agent === 'antigravity').length).toBe(1);
    const session = ctx.store.listSessions().find(session => session.workspaceId === workspace.id && session.agent === 'antigravity')!;
    const send = { op: 'send', sessionId: session.id, text: '原文\nexact trailing  ', clientCommandId: 'antigravity-send' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await ctx.app.inject({ method: 'POST', url: '/api/commands', headers: { cookie: ctx.cookie }, payload: { command: send } });
      expect(response.statusCode).toBe(200);
    }
    await expect.poll(() => ctx.store.allEvents(session.id).some(event => event.kind === 'turn.completed'), { timeout: 5000 }).toBe(true);
    expect(ctx.store.getSession(session.id)).toMatchObject({ agent: 'antigravity', status: 'idle' });
    expect(ctx.store.getSession(session.id)?.nativeId).toMatch(/^native-/);
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'user.message')).toHaveLength(1);
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'assistant.message').map(event => event.data)).toEqual(expect.arrayContaining([expect.objectContaining({ text: send.text })]));
    expect(ctx.store.allEvents(session.id).filter(event => event.kind === 'turn.completed')).toHaveLength(1);
  });
});
