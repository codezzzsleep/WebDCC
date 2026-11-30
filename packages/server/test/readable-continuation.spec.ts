import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import type { AgentAdapter, NativeActionRequest } from '@webdcc/protocol';
import { FakeAdapter } from '@webdcc/fake-adapter';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { preparePortableReference } from '../src/session-reference.js';

it('indexes a long readable history with original tool identities and failures while preserving source records', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    for (let i = 0; i < 28; i++) ctx.store.appendEvent({ sessionId, turnId: 'original-turn', itemKey: `original-${i}`, kind: 'tool.call',
      data: { name: 'Read', status: 'completed', input: { path: '/original/proof' }, output: `EXACT_OUTPUT_${i}\n${'中文'.repeat(2500)}` } });
    ctx.store.appendEvent({ sessionId, turnId: 'failed-turn', itemKey: 'failed-native-cipher', kind: 'error', data: { message: 'invalid_encrypted_content' } });
    const before = ctx.store.allEvents(sessionId);
    const reference = await preparePortableReference(ctx.store, sessionId);
    expect(reference.pages.length).toBeGreaterThan(1);
    const bytes = await readFile(reference.absolutePath);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(reference.sha256);
    const text = (await Promise.all(reference.pages.map(async page => {
      const bytes = await readFile(page.path); expect(createHash('sha256').update(bytes).digest('hex')).toBe(page.sha256);
      expect(bytes.length).toBe(page.bytes); return bytes.toString('utf8');
    }))).join('\n');
    for (let i = 0; i < 28; i++) expect(text).toContain(`EXACT_OUTPUT_${i}`);
    expect(text).toContain('original-27'); expect(text).toContain('failed-turn'); expect(text).toContain('invalid_encrypted_content');
    expect(text).not.toContain('本地保存记录存在序号缺口');
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await ctx.close(); }
});

it('creates an idempotent fresh-native draft on the selected Provider with no replay or model input', async () => {
  const ctx = await createTestApp(); const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' }); let sends = 0;
  adapter.send = async () => { sends++; }; ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.appendEvent({ sessionId, turnId: 'failed-input', itemKey: 'cipher-failure', kind: 'error', data: { message: 'invalid_encrypted_content' } });
    const source = ctx.store.getSession(sessionId)!, before = ctx.store.allEvents(sessionId);
    const provider = (await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie }, payload: { name: 'Destination', baseUrl: 'https://fixture.invalid/v1', protocols: ['openai-responses'], models: ['destination'], apiKey: 'fixture-key' } })).json();
    const request: NativeActionRequest = { commandId: 'readable-once', action: { type: 'readable-continuation', sourceNativeId: source.nativeId, providerId: provider.id, model: 'destination' } };
    const results = await Promise.all(Array.from({ length: 8 }, () => ctx.manager.readableContinuation(sessionId, request)));
    const linkedId = results.map(result => result.receipt.reference?.id).find(Boolean)!;
    expect(ctx.store.listSessions().filter(session => session.parentId === sessionId)).toHaveLength(1);
    const linked = ctx.store.getSession(linkedId)!;
    expect(linked.nativeId).not.toBe(source.nativeId); expect(linked.providerId).toBe(provider.id); expect(linked.model).toBe('destination');
    expect(ctx.store.getDraft(linkedId).text).toContain('索引文件'); expect(ctx.store.getDraft(linkedId).text).toContain('不要自动重试');
    expect(sends).toBe(0); expect(ctx.store.journal.queue(linkedId)).toEqual([]);
    expect(ctx.store.allEvents(sessionId)).toEqual(before); expect(ctx.store.getSession(sessionId)).toEqual(source);
    const reread = await ctx.manager.readableContinuation(sessionId, request);
    expect(reread.receipt.reference?.id).toBe(linkedId);
    expect((await ctx.app.inject({ url: `/api/sessions/${sessionId}/native/actions/readable-once`, headers: { cookie: ctx.cookie } })).json()).toMatchObject({ state: 'completed', reference: { id: linkedId } });
    expect((await ctx.app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/native/readable-continuation`, payload: request })).statusCode).toBe(401);
  } finally { await ctx.close(); }
});

it('does not overwrite a concurrently edited new draft or turn an uncertain creation into a second session', async () => {
  const ctx = await createTestApp(); const adapter: AgentAdapter = new FakeAdapter({ id: 'codex' });
  ctx.manager.registerAdapter(adapter);
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'codex');
    const source = ctx.store.getSession(sessionId)!;
    const create = adapter.create.bind(adapter);
    adapter.create = async options => { const result = await create(options); ctx.store.setDraft(options.sessionId, 'user edit while preparing', []); return result; };
    const provider = (await ctx.app.inject({ method: 'POST', url: '/api/providers', headers: { cookie: ctx.cookie }, payload: { name: 'Destination', baseUrl: 'https://fixture.invalid/v1', protocols: ['openai-responses'], models: ['destination'], apiKey: 'fixture-key' } })).json();
    const request: NativeActionRequest = { commandId: 'readable-draft-race', action: { type: 'readable-continuation', sourceNativeId: source.nativeId, providerId: provider.id, model: 'destination' } };
    await expect(ctx.manager.readableContinuation(sessionId, request)).rejects.toMatchObject({ code: 'draft-conflict' });
    const linked = ctx.store.listSessions().filter(session => session.parentId === sessionId);
    expect(linked).toHaveLength(1); expect(ctx.store.getDraft(linked[0]!.id).text).toBe('user edit while preparing');
    expect(ctx.store.nativeActions.get(request.commandId, sessionId)).toMatchObject({ state: 'uncertain' });
    const retry = await ctx.manager.readableContinuation(sessionId, request);
    expect(retry.receipt.state).toBe('uncertain');
    expect(ctx.store.listSessions().filter(session => session.parentId === sessionId)).toHaveLength(1);
  } finally { await ctx.close(); }
});
