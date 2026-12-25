import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import type { AdapterEvent, CreateOpts, TraceFrame } from '@webdcc/protocol';
import { AntigravityAdapter } from '../src/adapter.js';

const fixture = fileURLToPath(new URL('./fixtures/acp.mjs', import.meta.url));
const adapters: AntigravityAdapter[] = [];
const opts = (sessionId = 'web-session'): CreateOpts => ({ sessionId, cwd: process.cwd(), providerId: null });
function setup(mode?: string, extra?: { apiKeyAuth?: boolean }) {
  const adapter = new AntigravityAdapter({ command: process.execPath, args: [fixture], env: { WDCC_TEST_ACP_MODE: mode ?? 'normal' }, ...extra });
  adapters.push(adapter);
  const events: { sessionId: string; event: AdapterEvent }[] = [];
  adapter.onEvent((sessionId, event) => events.push({ sessionId, event }));
  const frames: TraceFrame[] = [];
  return { adapter, events, frames, options: { ...opts(), traceSink: { record: (frame: TraceFrame) => frames.push(frame) } } };
}
afterEach(async () => { for (const adapter of adapters.splice(0)) for (const id of ['web-session', 'other']) await adapter.dispose(id); });

describe('official Antigravity ACP transport (controlled server)', () => {
  it('discovers native models/modes without submitting a prompt and distinguishes missing authentication', async () => {
    const { adapter } = setup();
    expect(await adapter.probe()).toMatchObject({ installed: true, version: '1.5.29', auth: 'ok', compatible: true });
    expect(await adapter.listModels(null)).toEqual([{ id: 'native-default', label: 'Native default', isDefault: true, source: 'Antigravity ACP', reasoningEfforts: ['low', 'high'] }, { id: 'native-other', label: 'Other', isDefault: false, source: 'Antigravity ACP' }]);
    expect(adapter.accessModes().map(mode => mode.id)).toEqual(['default', 'plan']);
    expect(await setup('no-auth').adapter.probe()).toMatchObject({ installed: true, compatible: true, auth: 'missing' });
    expect(await setup('no-api-key', { apiKeyAuth: true }).adapter.probe()).toMatchObject({ installed: true, compatible: true, auth: 'missing', notes: ['请配置 Gemini API Provider'] });
    expect(await setup('media').adapter.listModels(null)).toEqual([
      { id: 'native-default', label: 'Native default', isDefault: true, source: 'Antigravity ACP', inputModalities: ['text', 'image', 'audio'], reasoningEfforts: ['low', 'high'] },
      { id: 'native-other', label: 'Other', isDefault: false, source: 'Antigravity ACP', inputModalities: ['text', 'image', 'audio'] },
    ]);
  });
  it('preserves input bytes and projects messages, thought, tools, plans and unknown updates with runtime fencing', async () => {
    const { adapter, events, frames, options } = setup();
    const runtime = { ownerId: 'owner', generation: 1, hostId: 'host' };
    let envelope = 0;
    const created = await adapter.create({ ...options, runtime, nativeEvents: { record: () => ({ envelopeId: ++envelope, accepted: true }) } });
    expect(created.nativeId).toMatch(/^native-/);
    const text = '中文\n`literal` $(do-not-run)  trailing  ';
    await adapter.send('web-session', { text });
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end')).toBe(true);
    const prompt = frames.find(frame => (frame.frame as Record<string, unknown>)['method'] === 'session/prompt')?.frame as { params: { prompt: unknown } };
    expect(prompt.params.prompt).toEqual([{ type: 'text', text }]);
    const complete = events.map(row => row.event).filter(event => event.type === 'item.complete');
    expect(complete.filter(event => event.kind === 'assistant.message').map(event => event.data)).toEqual([{ text: 'Before tool.' }, { text }]);
    expect(complete.find(event => event.kind === 'reasoning')?.data).toEqual({ text: 'thinking' });
    expect(complete.find(event => event.kind === 'tool.call')?.data).toMatchObject({ name: 'Read', input: { path: 'sample.txt' }, output: 'contents', status: 'completed' });
    expect(complete.find(event => event.kind === 'plan')?.data).toEqual({ items: [{ text: 'Review', status: 'completed' }] });
    expect(complete.find(event => event.kind === 'unknown')?.data).toMatchObject({ sessionUpdate: 'future_update', value: 'keep me' });
    expect(events.filter(({ event }) => event.type === 'turn.end')).toHaveLength(1);
    expect(events.every(({ event }) => event.runtime?.ownerId === 'owner' && event.nativeEnvelopeId !== undefined)).toBe(true);
  });
  it('projects update_steps tool calls into normalized plan items and keeps long tool titles concise', async () => {
    const { adapter, events, options } = setup('steps');
    await adapter.create(options);
    await adapter.send('web-session', { text: 'run steps' });
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end')).toBe(true);
    const complete = events.map(row => row.event).filter(event => event.type === 'item.complete');
    const cmdTool = complete.find(event => event.kind === 'tool.call' && event.itemKey === 'tool:tool-cmd');
    expect(cmdTool?.data).toMatchObject({ name: 'set -euo pipefail', status: 'completed' });
    const plan = complete.find(event => event.kind === 'plan');
    expect(plan?.data).toEqual({
      items: [
        { text: 'Inspect codebase', status: 'completed' },
        { text: 'Implement fix', status: 'in_progress' },
        { text: 'Verify live', status: 'pending' },
      ],
    });
  });
  it('restores through session/load without resending history or creating a replacement session', async () => {
    const { adapter, events, frames, options } = setup();
    await adapter.resume({ ...options, nativeId: 'original-native', restoreNativeHistory: true });
    const history = events.find(({ event }) => event.type === 'history')?.event;
    expect(history).toMatchObject({ type: 'history', nativeId: 'original-native' });
    if (history?.type === 'history') expect(history.records.flatMap(row => row.events).filter(event => event.type === 'item.complete').map(event => event.data)).toEqual([{ text: 'earlier input' }, { text: 'earlier response' }]);
    const methods = frames.filter(frame => frame.dir === 'out').map(frame => (frame.frame as Record<string, unknown>)['method']);
    expect(methods).toEqual(['initialize', 'session/load']);
    await adapter.send('web-session', { text: 'next' });
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end')).toBe(true);
  });
  it('uses independent native processes and cannot mix session output', async () => {
    const { adapter, events } = setup();
    const first = await adapter.create(opts()); const second = await adapter.create(opts('other'));
    expect(first.nativeId).not.toBe(second.nativeId);
    await Promise.all([adapter.send('web-session', { text: 'FIRST' }), adapter.send('other', { text: 'SECOND' })]);
    await expect.poll(() => events.filter(({ event }) => event.type === 'turn.end').length).toBe(2);
    for (const [id, text] of [['web-session', 'FIRST'], ['other', 'SECOND']]) expect(events.filter(row => row.sessionId === id).some(row => row.event.type === 'item.complete' && row.event.kind === 'assistant.message' && (row.event.data as { text: string }).text === text)).toBe(true);
  });
  it('keeps prompt identities distinct across reconnects of the same native conversation', async () => {
    const { adapter, events, frames, options } = setup();
    const created = await adapter.create(options);
    await adapter.send('web-session', { text: 'first', nativeRequestId: 'persisted-first' });
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end')).toBe(true);
    await adapter.dispose('web-session');
    await adapter.resume({ ...options, nativeId: created.nativeId });
    await adapter.send('web-session', { text: 'second', nativeRequestId: 'persisted-second' });
    await expect.poll(() => events.filter(({ event }) => event.type === 'turn.end').length).toBe(2);
    expect(frames.filter(frame => (frame.frame as Record<string, unknown>)['method'] === 'session/prompt').map(frame => (frame.frame as Record<string, unknown>)['id'])).toEqual(['persisted-first', 'persisted-second']);
    expect(events.filter(({ event }) => event.type === 'turn.end').map(({ event }) => (event as { nativeTurnId: string }).nativeTurnId)).toEqual(['persisted-first', 'persisted-second']);
  });
  it('encodes only user-selected image, audio and file parts using advertised native ACP capabilities', async () => {
    const { adapter, frames, options, events } = setup('media');
    await adapter.create(options);
    const bytes = await readFile(fixture);
    const part = { fileId: 'attachment', path: fixture, name: 'attachment', mime: 'image/png', sha256: 'fixture', size: bytes.length };
    await adapter.send('web-session', { text: 'media', contentParts: { version: 1, parts: [{ type: 'text', text: 'media' }, { type: 'image', ...part }, { type: 'audio', ...part, mime: 'audio/wav' }, { type: 'file', ...part, mime: 'text/plain' }] } });
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end')).toBe(true);
    const request = frames.find(frame => (frame.frame as Record<string, unknown>)['method'] === 'session/prompt')?.frame as { params: { prompt: Record<string, unknown>[] } };
    expect(request.params.prompt[1]).toEqual({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') });
    expect(request.params.prompt[2]).toEqual({ type: 'audio', mimeType: 'audio/wav', data: bytes.toString('base64') });
    expect(request.params.prompt[3]).toMatchObject({ type: 'resource', resource: { text: bytes.toString('utf8') } });
  });
  it('validates and submits original native permission options, without auto-approval', async () => {
    const { adapter, events, frames, options } = setup('permission');
    await adapter.create(options); await adapter.send('web-session', { text: 'write' });
    await expect.poll(() => events.some(({ event }) => event.type === 'item.complete' && event.kind === 'approval.request')).toBe(true);
    expect(events.some(({ event }) => event.type === 'turn.end')).toBe(false);
    await expect(adapter.respond('web-session', { approvalId: 'acp:900', optionId: 'invented' })).rejects.toThrow('原生审批选项无效');
    await adapter.respond('web-session', { approvalId: 'acp:900', optionId: 'allow_once' });
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end')).toBe(true);
    expect(frames.some(frame => frame.dir === 'out' && JSON.stringify(frame.frame).includes('"outcome":"selected","optionId":"allow_once"'))).toBe(true);
    await expect(adapter.respond('web-session', { approvalId: 'acp:900', optionId: 'allow_once' })).rejects.toThrow('已过期');
  });
  it('waits for native cancellation acknowledgment and rejects stale interrupt guards', async () => {
    const { adapter, events, frames, options } = setup('hold');
    await adapter.create(options); await adapter.send('web-session', { text: 'wait' });
    await expect(adapter.interrupt('web-session', () => { throw new Error('stale target'); })).rejects.toThrow('stale target');
    expect(frames.some(frame => (frame.frame as Record<string, unknown>)['method'] === 'session/cancel')).toBe(false);
    await adapter.interrupt('web-session');
    expect(events.some(({ event }) => event.type === 'turn.end')).toBe(false);
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end' && event.status === 'interrupted')).toBe(true);
  });
  it('lists and previews workspace native sessions through official ACP session/list and session/load', async () => {
    const { adapter } = setup();
    const cwd = process.cwd();
    const directory = await adapter.listNativeSessionDirectory(cwd, { offset: 0, limit: 50 });
    expect(directory.agent).toBe('antigravity');
    expect(directory.entries).toHaveLength(1);
    expect(directory.entries[0]).toMatchObject({ nativeId: 'original-native', title: 'Antigravity 历史记录', cwd });
    const filtered = await adapter.listNativeSessionDirectory(cwd, { offset: 0, limit: 50, query: '不存在' });
    expect(filtered.entries).toEqual([]);
    expect(filtered.searchScope).toBe('title');
    const entry = directory.entries[0]!;
    const preview = await adapter.previewNativeSession(cwd, entry.nativeId, { offset: 0, limit: 50, revision: entry.revision, profileFingerprint: directory.profileFingerprint });
    expect(preview.messages).toEqual([
      { type: 'user', uuid: 'user-1', message: { content: 'earlier input' } },
      { type: 'assistant', uuid: 'assistant-2', message: { content: 'earlier response' } },
    ]);
    await expect(adapter.previewNativeSession(cwd, entry.nativeId, { offset: 0, limit: 50, revision: '0'.repeat(64), profileFingerprint: directory.profileFingerprint })).rejects.toThrow('已变化');
  });
  it('passes model, mode and thought choices through native controls and rejects unsupported input/providers', async () => {
    const { adapter, frames, options } = setup();
    await adapter.create({ ...options, model: 'native-other', accessMode: 'plan', reasoningEffort: 'high' });
    const methods = frames.filter(frame => frame.dir === 'out').map(frame => (frame.frame as Record<string, unknown>)['method']);
    expect(methods).toEqual(['initialize', 'session/new', 'session/set_model', 'session/set_mode', 'session/set_config_option']);
    await expect(adapter.setAccessMode('web-session', 'bypassPermissions')).rejects.toThrow('没有提供此权限模式');
    await expect(adapter.send('web-session', { text: 'image', images: [{ fileId: 'file', path: '/tmp/image', mime: 'image/png' }] })).rejects.toThrow('不支持图片输入');
    expect(() => adapter.buildLaunchSpec({ ...opts(), providerId: 'third-party' })).toThrow('原生模型配置');
    expect(adapter.buildLaunchSpec(opts()).args).not.toContain('--dangerously-skip-permissions');
  });
  it.each(['crash', 'malformed'])('reports %s as transport failure rather than successful completion', async mode => {
    const { adapter, events } = setup(mode); await adapter.create(opts()); await adapter.send('web-session', { text: 'fail' });
    await expect.poll(() => events.some(({ event }) => event.type === 'transport.closed' && event.activeWork)).toBe(true);
    await expect.poll(() => events.some(({ event }) => event.type === 'turn.end' && event.status === 'failed')).toBe(true);
  });
});
