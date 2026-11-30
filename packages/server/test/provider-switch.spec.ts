import { expect, it, vi } from 'vitest';
import type { AgentId, CreateOpts, NativeActionRequest } from '@webdcc/protocol';
import { createTestApp } from './helpers.js';
import { nativeForkFixture } from './fixtures/native-fork-runtime.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.js';
import { InteractionRecorder } from '../src/interaction-recorder.js';

async function setup(agent: AgentId = 'codex', dbPath?: string) {
  const ctx = await createTestApp({}, undefined, {}, { dbPath });
  const workspace = ctx.store.createWorkspace('Provider transition', dbPath === undefined ? ctx.dataDir : dirname(dbPath));
  const fixture = nativeForkFixture(agent, workspace.path); ctx.manager.registerAdapter(fixture.adapter);
  const protocol = agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
  const providers = [];
  for (const name of ['Source', 'Target']) {
    const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie },
      payload: { name, baseUrl: 'http://provider.invalid/v1', protocols: [protocol], models: ['fixture'], apiKey: `private-${name}-credential` } });
    expect(response.statusCode).toBe(200); providers.push(response.json<{ id: string }>());
  }
  const source = ctx.store.createSession({ workspaceId: workspace.id, agent, providerId: providers[0]!.id, model: 'fixture',
    accessMode: fixture.adapter.accessModes()[0]!.id, title: 'Keep conversation' });
  ctx.store.updateSession(source.id, { nativeId: 'native-source' });
  const originalEvent = ctx.store.appendEvent({ sessionId: source.id, turnId: null, itemKey: 'original', kind: 'assistant.message', data: { text: 'Original history' } });
  ctx.store.setDraft(source.id, 'unsent draft🐈', []);
  await ctx.manager.connectNativeControls(source.id, { commandId: 'connect-source', action: { type: 'connect' } });
  const switcher = vi.fn(async (_id: string, opts: CreateOpts) => ({ sourceNativeId: 'native-source', nativeId: agent === 'codex' ? 'native-target' : 'native-source', model: opts.model!, ...(agent === 'codex' ? { accessMode: 'inherit' } : {}) }));
  fixture.adapter.switchProvider = switcher;
  const snapshot = await ctx.manager.nativeControls(source.id);
  const request: NativeActionRequest = { commandId: 'switch-provider-once', revision: snapshot.revision,
    action: { type: 'provider-switch', providerId: providers[1]!.id, model: 'fixture', sourceNativeId: 'native-source' } };
  const url = `/api/sessions/${source.id}/native/actions`, headers = { cookie: ctx.cookie };
  return { ctx, source: ctx.store.getSession(source.id)!, providers, fixture, switcher, request, url, headers, originalEvent };
}

it.each<AgentId>(['codex', 'claude-code'])('%s switches within the same Web conversation exactly once, retaining source history and draft', async agent => {
  const { ctx, source, providers, fixture, switcher, request, url, headers, originalEvent } = await setup(agent);
  try {
    const replies = await Promise.all(Array.from({ length: 12 }, () => ctx.app.inject({ method: 'POST', url, headers, payload: request })));
    expect(replies.every(reply => reply.statusCode === 200)).toBe(true); expect(switcher).toHaveBeenCalledTimes(1);
    expect(switcher.mock.calls[0]![1]).toMatchObject({ providerId: providers[1]!.id, provider: { apiKey: 'private-Target-credential' }, model: 'fixture' });
    const expectedNative = agent === 'codex' ? 'native-target' : source.nativeId;
    expect(ctx.store.getSession(source.id)).toMatchObject({ id: source.id, providerId: providers[1]!.id, nativeId: expectedNative, title: source.title });
    expect(ctx.store.listSessions(true)).toHaveLength(1);
    expect(ctx.store.allEvents(source.id)).toContainEqual(originalEvent); expect(ctx.store.getDraft(source.id).text).toBe('unsent draft🐈');
    expect(ctx.store.nativeActions.get(request.commandId, source.id)).toMatchObject({ state: 'completed', reference: { id: expectedNative } });
    expect(ctx.store.allEvents(source.id).filter(event => event.itemKey === `provider-switch:${request.commandId}`)).toHaveLength(1);
    const repeat = await ctx.app.inject({ method: 'POST', url, headers, payload: request }); expect(repeat.json().receipt.state).toBe('completed');
    expect(switcher).toHaveBeenCalledTimes(1); expect(fixture.sends).toHaveLength(0);
    if (agent === 'codex') {
      expect(ctx.manager.getRuntime(source.id)).toBeUndefined();
      await ctx.manager.send(source.id, { text: 'new input only' }, 'next-provider-message');
      expect(fixture.resumes.at(-1)).toMatchObject({ nativeId: 'native-target', providerId: providers[1]!.id });
      expect(fixture.sends).toHaveLength(1);
    }
    expect(JSON.stringify(repeat.json())).not.toContain('credential');
  } finally { await ctx.close(); }
});

it.each(['completed', 'uncertain'])('retains the %s receipt and binding through server reconstruction without redispatch', async outcome => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-provider-restart-'));
  const dbPath = join(root, 'state.db'), setupResult = await setup('codex', dbPath);
  const { ctx, source, switcher, request, url, headers } = setupResult;
  let closed = false;
  try {
    if (outcome === 'uncertain') switcher.mockRejectedValue(new Error('native transport lost'));
    await ctx.app.inject({ method: 'POST', url, headers, payload: request });
    const before = ctx.store.getSession(source.id)!;
    await ctx.close(); closed = true;
    const restarted = await createTestApp({}, undefined, {}, { dbPath });
    try {
      expect(restarted.store.getSession(source.id)?.nativeId).toBe(before.nativeId);
      expect(restarted.store.nativeActions.get(request.commandId, source.id)).toMatchObject({ state: outcome });
      const response = await restarted.app.inject({ method: 'POST', url, headers: { cookie: restarted.cookie }, payload: request });
      expect(response.json().receipt.state).toBe(outcome);
      expect(switcher).toHaveBeenCalledTimes(1);
      if (outcome === 'uncertain') await expect(restarted.manager.send(source.id, { text: 'do not send after restart' }, 'restart-new-input')).rejects.toThrow('切换结果待确认');
    } finally { await restarted.close(); }
  } finally { if (!closed) await ctx.close(); await rm(root, { recursive: true, force: true }); }
});

it.each(['native-outcome-unconfirmed', 'dispatcher-exited'])('recovers a legacy unbound switch with error %s on restart', async error => {
  const root = await mkdtemp(join(tmpdir(), 'wdcc-provider-restart-'));
  const dbPath = join(root, 'state.db');
  const { ctx, source, switcher, request, url, headers, originalEvent } = await setup('codex', dbPath);
  let closed = false;
  try {
    const response = await ctx.app.inject({ method: 'POST', url, headers, payload: { ...request, revision: 'stale' } });
    expect(response.statusCode).toBe(409);
    expect(switcher).not.toHaveBeenCalled();
    await ctx.close(); closed = true;

    const db = openDb(dbPath);
    try {
      const seeded = db.prepare("UPDATE native_actions SET state = 'uncertain', error = ? WHERE command_id = ? AND runtime_key IS NULL AND native_id IS NULL")
        .run(error, request.commandId);
      expect(seeded.changes).toBe(1);
    } finally { db.close(); }

    const restarted = await createTestApp({}, undefined, {}, { dbPath });
    const fixture = nativeForkFixture('codex', root);
    restarted.manager.registerAdapter(fixture.adapter);
    try {
      const receipt = await restarted.app.inject({ method: 'GET', url: `${url}/${request.commandId}`, headers: { cookie: restarted.cookie } });
      expect(receipt.statusCode).toBe(200);
      expect(receipt.json()).toMatchObject({ state: 'failed', error: 'recovered-before-dispatch' });
      expect(restarted.store.allEvents(source.id)).toContainEqual(originalEvent);
      expect(restarted.store.getDraft(source.id).text).toBe('unsent draft🐈');
      await restarted.manager.send(source.id, { text: 'continue the original session' }, 'after-legacy-unlock');
      expect(fixture.resumes.at(-1)).toMatchObject({ providerId: source.providerId, nativeId: source.nativeId });
      expect(fixture.sends).toHaveLength(1);
    } finally { await restarted.close(); }
  } finally { if (!closed) await ctx.close(); await rm(root, { recursive: true, force: true }); }
});

it('rechecks a child input after async readiness when a Provider switch has just been claimed', async () => {
  const { ctx, source, fixture, request } = await setup();
  const sendChild = vi.fn(async () => undefined); fixture.adapter.sendSubagent = sendChild;
  try {
    const child = ctx.manager.sendSubagent(source.id, 'child', 'do not race the switch').catch((error: unknown) => error);
    const changing = ctx.manager.executeNativeControl(source.id, request);
    expect(await child).toMatchObject({ message: expect.stringContaining('切换结果待确认') });
    await changing; expect(sendChild).not.toHaveBeenCalled();
  } finally { await ctx.close(); }
});

it.each([false, true])('keeps diagnostic history bound to the source until a successful publish; failed=%s', async fail => {
  const { ctx, source, switcher, request, url, headers, providers } = await setup();
  const recorder = new InteractionRecorder(ctx.dataDir); await recorder.init();
  (ctx.manager as unknown as { options: { recorder: InteractionRecorder } }).options.recorder = recorder;
  recorder.bind({ sessionId: source.id, agent: 'codex', workspaceId: source.workspaceId, cwd: ctx.dataDir, nativeId: source.nativeId, providerId: source.providerId, model: source.model });
  switcher.mockImplementationOnce(async () => {
    expect(recorder.context(source.id)).toMatchObject({ nativeId: source.nativeId, providerId: source.providerId });
    if (fail) throw new Error('native fork outcome lost');
    return { sourceNativeId: source.nativeId!, nativeId: 'native-target', model: 'fixture', accessMode: 'inherit' };
  });
  try {
    await ctx.app.inject({ method: 'POST', url, headers, payload: request });
    expect(recorder.context(source.id)).toMatchObject({ nativeId: fail ? source.nativeId : 'native-target', providerId: fail ? source.providerId : providers[1]!.id });
  } finally { await recorder.flush(); await ctx.close(); }
});

it('does not roll back through a retired Claude owner when switching loses ownership', async () => {
  const { ctx, source, switcher, request, url, headers } = await setup('claude-code');
  try {
    switcher.mockImplementationOnce(async (_id, opts) => { await ctx.manager.dispose(source.id); return { sourceNativeId: source.nativeId!, nativeId: source.nativeId!, model: opts.model! }; });
    expect((await ctx.app.inject({ method: 'POST', url, headers, payload: request })).statusCode).toBeGreaterThanOrEqual(400);
    expect(switcher).toHaveBeenCalledTimes(1); expect(ctx.store.getSession(source.id)?.providerId).toBe(source.providerId);
    expect(ctx.store.nativeActions.get(request.commandId, source.id)?.state).toBe('uncertain');
  } finally { await ctx.close(); }
});

it.each(['queued', 'running', 'approval', 'stale-source', 'stale-revision', 'incompatible', 'native-goal', 'native-active', 'native-lost'])('rejects %s before dispatch and leaves binding and draft intact', async failure => {
  const { ctx, source, fixture, switcher, request, url, headers } = await setup();
  try {
    if (failure === 'queued') ctx.store.journal.enqueue('queued', source.id, 'queued-turn', { text: 'do not migrate' });
    if (failure === 'running') ctx.manager.getRuntime(source.id)!.turnId = 'active';
    if (failure === 'approval') ctx.store.appendEvent({ sessionId: source.id, turnId: null, itemKey: 'approval', kind: 'approval.request', data: { approvalId: 'pending', title: 'Do not dismiss', options: [{ id: 'allow', label: 'Allow' }] } });
    if (failure === 'stale-source') request.action['sourceNativeId'] = 'different';
    if (failure === 'stale-revision') request.revision = 'stale';
    if (failure === 'incompatible') request.action['providerId'] = 'missing';
    if (failure.startsWith('native-')) {
      fixture.adapter.nativeState = () => ({ nativeId: source.nativeId, turnActive: false,
        ...(failure === 'native-goal' ? { goal: { status: 'active' } } : failure === 'native-active' ? { thread: { status: { type: 'active' } } } : { transport: 'lost' }) });
      request.revision = (await ctx.manager.nativeControls(source.id)).revision;
    }
    const response = await ctx.app.inject({ method: 'POST', url, headers, payload: request });
    expect(response.statusCode).toBeGreaterThanOrEqual(400); expect(switcher).not.toHaveBeenCalled();
    expect(ctx.store.getSession(source.id)?.providerId).toBe(source.providerId); expect(ctx.store.getDraft(source.id).text).toBe('unsent draft🐈');
    expect(ctx.store.nativeActions.get(request.commandId, source.id)?.state).toBe('failed');
  } finally { await ctx.close(); }
});

it.each([
  { code: 'native-state-changed', statusCode: 409 },
  { code: undefined, statusCode: 503 },
])('settles a failed native preflight read ($statusCode) and allows a send and a new switch', async failure => {
  const { ctx, source, providers, fixture, switcher, request, url, headers, originalEvent } = await setup();
  try {
    vi.spyOn(fixture.adapter, 'nativeState').mockImplementationOnce(async () => {
      throw Object.assign(new Error('native state read failed'), failure);
    });
    const response = await ctx.app.inject({ method: 'POST', url, headers, payload: request });
    expect(response.statusCode).toBe(failure.statusCode);
    expect(switcher).not.toHaveBeenCalled();
    const receipt = await ctx.app.inject({ method: 'GET', url: `${url}/${request.commandId}`, headers });
    expect(receipt.json()).toMatchObject({ state: 'failed', error: 'rejected-before-dispatch' });
    expect(ctx.store.getSession(source.id)).toMatchObject({ providerId: source.providerId, nativeId: source.nativeId });
    expect(ctx.store.allEvents(source.id)).toContainEqual(originalEvent);
    expect(ctx.store.getDraft(source.id).text).toBe('unsent draft🐈');

    await ctx.manager.send(source.id, { text: 'continue before retrying' }, 'send-after-preflight');
    expect(fixture.sends).toHaveLength(1);
    await vi.waitFor(() => expect(ctx.manager.getRuntime(source.id)?.turnId).toBeNull(), { timeout: 5_000 });

    const snapshot = await ctx.manager.nativeControls(source.id);
    const retry = await ctx.app.inject({ method: 'POST', url, headers, payload: { ...request, commandId: 'retry-after-preflight', revision: snapshot.revision } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().receipt.state).toBe('completed');
    expect(switcher).toHaveBeenCalledTimes(1);
    expect(ctx.store.getSession(source.id)?.providerId).toBe(providers[1]!.id);
  } finally { await ctx.close(); }
});

it('preserves an uncertain native fork and blocks a new command from repeating it', async () => {
  const { ctx, source, switcher, request, url, headers } = await setup();
  try {
    switcher.mockRejectedValue(new Error('lost native return'));
    expect((await ctx.app.inject({ method: 'POST', url, headers, payload: request })).statusCode).toBeGreaterThanOrEqual(400);
    expect(ctx.store.nativeActions.get(request.commandId, source.id)?.state).toBe('uncertain');
    expect((await ctx.app.inject({ method: 'POST', url, headers, payload: { ...request, commandId: 'new-command-cannot-repeat' } })).statusCode).toBe(409);
    expect(switcher).toHaveBeenCalledTimes(1); expect(ctx.store.getSession(source.id)?.nativeId).toBe(source.nativeId);
    await expect(ctx.manager.send(source.id, { text: 'another device must not send' }, 'other-device-send')).rejects.toThrow('切换结果待确认');
    await expect(ctx.manager.setModel(source.id, 'other-model')).rejects.toThrow('切换结果待确认');
    const native = vi.spyOn(ctx.manager.adapter('codex')!, 'executeNativeControl');
    await expect(ctx.manager.executeNativeControl(source.id, { commandId: 'other-control-cannot-compact', revision: request.revision, action: { type: 'compact' } })).rejects.toThrow('切换结果待确认');
    expect(native).not.toHaveBeenCalled();
    await expect(ctx.manager.executeSlashControl(source.id, { commandId: 'other-slash-cannot-compact', revision: request.revision!, line: '/compact' })).rejects.toThrow('切换结果待确认');
    await expect(ctx.manager.sendSubagent(source.id, 'child', 'do not send')).rejects.toThrow('切换结果待确认');
    await expect(ctx.manager.setReasoningEffort(source.id, 'high')).rejects.toThrow('切换结果待确认');
    await expect(ctx.manager.setAccessMode(source.id, 'inherit')).rejects.toThrow('切换结果待确认');
    expect(ctx.store.journal.queue(source.id)).toHaveLength(0);
  } finally { await ctx.close(); }
});

it.each<AgentId>(['codex', 'claude-code'])('%s rolls back binding and receipt together when publication fails', async agent => {
  const { ctx, source, switcher, request, url, headers } = await setup(agent);
  try {
    const append = ctx.store.appendEvent.bind(ctx.store);
    vi.spyOn(ctx.store, 'appendEvent').mockImplementation(input => {
      if (input.itemKey === `provider-switch:${request.commandId}`) throw new Error('storage failure after feed');
      return append(input);
    });
    expect((await ctx.app.inject({ method: 'POST', url, headers, payload: request })).statusCode).toBeGreaterThanOrEqual(400);
    expect(ctx.store.getSession(source.id)?.providerId).toBe(source.providerId);
    expect(ctx.store.nativeActions.get(request.commandId, source.id)?.state).toBe('uncertain');
    expect(ctx.store.allEvents(source.id).some(event => event.itemKey === `provider-switch:${request.commandId}`)).toBe(false);
    expect(switcher).toHaveBeenCalledTimes(agent === 'claude-code' ? 2 : 1);
    if (agent === 'claude-code') expect(switcher.mock.calls[1]![1].providerId).toBe(source.providerId);
  } finally { await ctx.close(); }
});
