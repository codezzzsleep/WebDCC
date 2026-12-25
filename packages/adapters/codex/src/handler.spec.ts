import { expect, it, vi } from 'vitest';
import { CodexAdapter } from './adapter.js';
import { JsonRpcStdio } from './rpc.js';
import type { EventData } from '@webdcc/protocol';

it.each(['dispose', 'late exit'])('keeps a failed kill owned until confirmed by %s', async confirmation => {
  const adapter = new CodexAdapter({ command: process.execPath, env: {} });
  adapter.probe = async () => ({ installed: true, version: '0.167.0', pinnedVersion: '0.167.0', compatible: true, auth: 'unknown' });
  const opts = { sessionId: 'owned', nativeId: 'thread', providerId: null, cwd: process.cwd() };
  const spawn = JsonRpcStdio.start;
  let rpc: JsonRpcStdio | undefined;
  const start = vi.spyOn(JsonRpcStdio, 'start').mockImplementation(options => {
    if (rpc) throw new Error('overlapping process');
    rpc = spawn({ ...options, args: ['-e', 'setInterval(()=>{},1000)'] });
    vi.spyOn(rpc.child, 'kill').mockReturnValueOnce(false);
    return rpc;
  });
  try {
    await expect(adapter.resume({ ...opts, onManagedProcess: () => { throw new Error('registration failed'); } }))
      .rejects.toThrow('SIGKILL');
    expect(adapter.debugProcesses().map(owner => owner.pid)).toEqual([rpc!.child.pid]);
    await expect(adapter.send('owned', { text: 'blocked' })).rejects.toMatchObject({ code: 'native-ownership-retained' });
    await expect(adapter.create(opts)).rejects.toMatchObject({ statusCode: 409 });
    await expect(adapter.resume({ ...opts, sessionId: 'another' })).rejects.toMatchObject({ statusCode: 409 });
    expect(start).toHaveBeenCalledTimes(1);
    if (confirmation === 'dispose') await adapter.dispose('owned');
    else {
      rpc!.child.kill('SIGKILL');
      await vi.waitFor(() => expect(adapter.debugProcesses()).toHaveLength(0));
    }
    expect(rpc!.child.signalCode).toBe('SIGKILL');
    expect(adapter.debugProcesses()).toHaveLength(0);
  } finally {
    start.mockRestore();
    await rpc?.kill();
  }
});

it('keeps a retiring owner during disposal, propagates failure and releases on retry', async () => {
  const { adapter } = CodexAdapter.replay('s', 'thread');
  const runtime = adapter['sessions'].get('s')!;
  let rejectKill!: (error: Error) => void;
  const kill = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectKill = reject; }));
  runtime.rpc.kill = kill;
  const disposal = adapter.dispose('s');
  await expect(adapter.send('s', { text: 'blocked' })).rejects.toMatchObject({ statusCode: 409 });
  rejectKill(new Error('exit unconfirmed'));
  await expect(disposal).rejects.toThrow('exit unconfirmed');
  expect(adapter['sessions'].get('s')).toBe(runtime);
  await adapter.dispose('s');
  expect(kill).toHaveBeenCalledTimes(2);
  expect(adapter['sessions'].has('s')).toBe(false);
});

it.each(['resolve', 'reject'])('clears the 2s readiness timer when readiness settles first (%s)', async outcome => {
  vi.useFakeTimers();
  try {
    const { adapter } = CodexAdapter.replay('s', 'thread');
    const runtime = adapter['sessions'].get('s')!;
    runtime.rpc.request = vi.fn().mockRejectedValue(new Error('reached transport'));
    if (outcome === 'reject') runtime.ready = Promise.reject(new Error('readiness failed'));
    const before = vi.getTimerCount();
    await expect(adapter.send('s', { text: 'test' })).rejects.toThrow(outcome === 'resolve' ? 'reached transport' : 'readiness failed');
    expect(vi.getTimerCount()).toBe(before);
  } finally { vi.useRealTimers(); }
});

function turnReplay() {
  const replay = CodexAdapter.replay('s', 'thread');
  let i = 0;
  return (method: string, params: Record<string, unknown>) => replay.feed({ i: ++i, t: i, dir: 'in', ch: 'rpc',
    frame: { method, params: { threadId: 'thread', ...params } } });
}

it('finalizes only the started summary before turn.end and preserves retry continuations', () => {
  const feed = turnReplay();
  const part = { turnId: 't', itemId: 'reason', summaryIndex: 0 };
  feed('turn/started', { turn: { id: 't' } });
  feed('item/reasoning/summaryPartAdded', { ...part, itemId: 'placeholder' });
  feed('item/reasoning/summaryTextDelta', { ...part, delta: 'Before' });
  const retry = feed('error', { turnId: 't', willRetry: true, error: { message: 'Reconnecting' } });
  expect(retry).toMatchObject([{ type: 'item.complete', kind: 'error', native: { willRetry: true } }]);
  feed('item/reasoning/summaryTextDelta', { ...part, delta: ' after' });
  expect(feed('turn/completed', { turn: { id: 't', status: 'interrupted' } })).toMatchObject([
    { type: 'item.complete', itemKey: 'reason', kind: 'reasoning', nativeTurnId: 't', data: { text: 'Before after', incomplete: true } },
    { type: 'turn.end', nativeTurnId: 't', status: 'interrupted' },
  ]);
  expect(feed('item/reasoning/summaryTextDelta', { ...part, delta: 'late' }).some(e => e.type === 'item.update')).toBe(false);
});

it.each([{ status: 'inProgress' }, { status: 'future' }, {}, { status: 'completed', error: { message: 'conflict' } }])(
  'diagnoses an unconfirmed terminal without closing the native turn (%j)', fields => {
    const feed = turnReplay();
    const turn = { id: 't', ...fields };
    feed('turn/started', { turn: { id: 't' } });
    feed('item/started', { turnId: 't', item: { type: 'reasoning', id: 'r', summary: ['partial'], content: [] } });
    expect(feed('turn/completed', { turn })).toMatchObject([
      { type: 'item.complete', kind: 'notice', native: { turn }, nativeTurnId: 't', data: { level: 'warning', nativeType: 'runtime-unobserved' } },
    ]);
    expect(feed('turn/completed', { turn: { id: 't', status: 'failed' } })).toMatchObject([
      { type: 'item.complete', kind: 'reasoning', data: { text: 'partial', incomplete: true } },
      { type: 'turn.end', status: 'failed' },
    ]);
  },
);

it.each([false, true, undefined])('preserves request_user_input isBlocking=%s and never derives it from autoResolutionMs', async isBlocking => {
  const replay = CodexAdapter.replay('s', 'thread');
  const events = replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { id: 'blocking', method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn', itemId: 'tool', isBlocking, autoResolutionMs: 1, questions: [{ id: 'q', question: 'preserved' }] } } });
  const question = (events.find(event => event.type === 'item.complete' && event.kind === 'question') as { data: EventData['question'] }).data;
  expect(question.isBlocking).toBe(isBlocking); expect(question.status).toBeUndefined();
  replay.feed({ i: 2, t: 60_000, dir: 'in', ch: 'rpc', frame: { method: 'warning', params: { message: 'later' } } });
  await replay.adapter.answer('s', question.questionId, { custom: 'answer' });
  const resolved = replay.feed({ i: 3, t: 60_001, dir: 'in', ch: 'rpc', frame: { method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 'blocking' } } });
  const confirmed = resolved.find(event => event.type === 'item.complete' && event.kind === 'question') as { nativeTurnId?: string; data: EventData['question'] };
  expect(confirmed).toMatchObject({ nativeTurnId: 'turn', data: { status: 'answered' } }); expect(confirmed.data.isBlocking).toBe(isBlocking);
});
it('maps owned native thread active flags without turning observer notLoaded or foreign state into execution facts', () => {
  const replay = CodexAdapter.replay('s', 'thread');
  const feed = (threadId: string, status: unknown) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { method: 'thread/status/changed', params: { threadId, status } } });
  expect(feed('thread', { type: 'active', activeFlags: ['waitingOnUserInput'] })).toContainEqual(expect.objectContaining({ type: 'status', status: 'waiting', source: 'native-thread', scope: 'session' }));
  expect(feed('thread', { type: 'active', activeFlags: [] })).toContainEqual(expect.objectContaining({ type: 'status', status: 'running' }));
  expect(feed('thread', { type: 'idle' })).toContainEqual(expect.objectContaining({ type: 'status', status: 'idle' }));
  expect(feed('thread', { type: 'notLoaded' }).some(event => event.type === 'status')).toBe(false);
  expect(feed('foreign', { type: 'active', activeFlags: ['waitingOnApproval'] }).some(event => event.type === 'status')).toBe(false);
});
it('native multiquestion control replies use native IDs and wait for all answers', async () => {
  const replay = CodexAdapter.replay('s');
  const events = replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { id: 12, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'language', question: '语言' }, { id: 'version', question: '版本' }] } } });
  expect(events.filter(event => event.type === 'item.complete' && event.kind === 'question')).toHaveLength(2);
  await replay.adapter.answer('s', 'language', { value: '中文' }); expect(replay.replies).toHaveLength(0);
  await replay.adapter.answer('s', 'version', { value: '新版' });
  expect(replay.replies).toEqual([{ id: 12, result: { answers: { language: { answers: ['中文'] }, version: { answers: ['新版'] } } } }]);
});

it('NP-06 isolates repeated native question IDs and never offers approval for unknown requests', async () => {
  const replay = CodexAdapter.replay('s');
  const ask = (id: string) => replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { id, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'same', question: 'text' }] } } });
  const first = ask('first').find(event => event.type === 'item.complete' && event.kind === 'question');
  const second = ask('second').find(event => event.type === 'item.complete' && event.kind === 'question');
  const a = (first as { data: { questionId: string } }).data.questionId;
  const b = (second as { data: { questionId: string } }).data.questionId;
  expect(a).not.toBe(b);
  await expect(replay.adapter.answer('s', 'same', { custom: 'ambiguous' })).rejects.toThrow();
  await replay.adapter.answer('s', b, { selected: [], custom: 'second only' });
  expect(replay.replies).toEqual([{ id: 'second', result: { answers: { same: { answers: ['second only'] } } } }]);
  const unknown = replay.feed({ i: 3, t: 0, dir: 'in', ch: 'rpc', frame: { id: 'unknown', method: 'unknown/control', params: {} } });
  expect(unknown.some(event => event.type === 'item.complete' && event.kind === 'approval.request')).toBe(false);
  expect(replay.replies.at(-1)).toMatchObject({ id: 'unknown', error: { code: -32601 } });
});

it('NP-02 string and number request IDs with the same printed value remain distinct', async () => {
  const replay = CodexAdapter.replay('s');
  const questions: string[] = [];
  for (const id of [12, '12']) {
    const events = replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { id, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'x', question: 'answer' }] } } });
    questions.push((events.find(event => event.type === 'item.complete' && event.kind === 'question') as { data: { questionId: string } }).data.questionId);
  }
  expect(questions[0]).not.toBe(questions[1]);
  await replay.adapter.answer('s', questions[0] ?? '', { custom: 'numeric' });
  await replay.adapter.answer('s', questions[1] ?? '', { custom: 'string' });
  expect(replay.replies).toMatchObject([{ id: 12 }, { id: '12' }]);
});

it('NP-06 native confirmation uses the exact thread and typed request ID and is idempotent', async () => {
  const replay = CodexAdapter.replay('s', 'thread');
  const ids: string[] = [];
  for (const id of [0, '0']) {
    const events = replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { id, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'preserved prompt' }] } } });
    ids.push((events.find(event => event.type === 'item.complete' && event.kind === 'question') as { data: EventData['question'] }).data.questionId);
  }
  expect(await replay.adapter.answer('s', ids[0]!, 'answer')).toMatchObject({ confirmed: false });
  await expect(replay.adapter.answer('s', ids[0]!, 'duplicate')).rejects.toMatchObject({ statusCode: 409 });
  const resolve = (threadId: string, requestId: string | number) => replay.feed({ i: 2, t: 0, dir: 'in', ch: 'rpc', frame: { method: 'serverRequest/resolved', params: { threadId, requestId } } });
  expect(resolve('wrong-thread', 0).some(event => event.type === 'item.complete' && event.kind === 'question')).toBe(false);
  expect(resolve('thread', 0)).toContainEqual(expect.objectContaining({ kind: 'question', data: expect.objectContaining({ questionId: ids[0], prompt: 'preserved prompt', status: 'answered', resolution: 'native-acknowledged' }) }));
  expect(resolve('thread', 0).some(event => event.type === 'item.complete' && event.kind === 'question')).toBe(false);
  expect(resolve('thread', '0')).toContainEqual(expect.objectContaining({ kind: 'question', data: expect.objectContaining({ questionId: ids[1], status: 'skipped', resolution: 'external' }) }));
  expect(replay.replies).toHaveLength(1);
});

it('NP-06 approvals wait for native resolution and submitted responses are not sent again during cancellation', async () => {
  const replay = CodexAdapter.replay('s', 'thread');
  const events = replay.feed({ i: 1, t: 0, dir: 'in', ch: 'rpc', frame: { id: 'approval', method: 'item/commandExecution/requestApproval', params: { command: 'ls' } } });
  const approvalId = (events.find(event => event.type === 'item.complete' && event.kind === 'approval.request') as { data: EventData['approval.request'] }).data.approvalId;
  expect(await replay.adapter.respond('s', { approvalId, optionId: 'decline' })).toEqual({ confirmed: false });
  const resolved = replay.feed({ i: 2, t: 0, dir: 'in', ch: 'rpc', frame: { method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 'approval' } } });
  expect(resolved).toContainEqual(expect.objectContaining({ kind: 'approval.resolved', data: { approvalId, optionId: 'decline', by: 'user' } }));
  await replay.adapter.cancelPending('s');
  expect(replay.replies).toHaveLength(1);
});
