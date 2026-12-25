import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';
import type { AdapterEvent, EventData, TraceFrame } from '@webdcc/protocol';
import { isValidEventData } from '@webdcc/protocol';
import { ClaudeAdapter } from './adapter.js';
import { elicitationResult } from './native.js';
function frames(scenario: string): TraceFrame[] { return readFileSync(`fixtures/traces/claude-code/default/${scenario}/native.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line)); }
it('real captured Write/Read/Bash blocks produce valid live and final file/tool items', () => {
  const counts = new Map<string, number>();
  for (const scenario of ['S01','S02','S03','S04','S05','S06','S07','S08','S09','S10','S11']) {
    const replay = ClaudeAdapter.replay();
    for (const frame of frames(scenario)) {
      const events = replay.feed(frame);
      for (const event of events) if (event.type === 'item.start' || event.type === 'item.complete') expect(isValidEventData(event.kind, event.data), `${scenario} frame ${frame.i} ${event.kind}`).toBe(true);
      const raw = frame.frame as { type?: string; message?: { content?: { type: string; name?: string; id?: string; input?: { file_path?: string; command?: string } }[] } };
      if (raw.type !== 'assistant' || !Array.isArray(raw.message?.content)) continue;
      const blocks = raw.message.content.filter(block => block.type === 'tool_use');
      const starts = events.filter((event): event is Extract<AdapterEvent, { type: 'item.start' }> => event.type === 'item.start');
      expect(starts).toHaveLength(blocks.length);
      for (const [index, block] of blocks.entries()) {
        const start = starts[index];
        expect(start?.native).toBe(frame.frame);
        if (block.name === 'Read') { expect(start?.kind).toBe('file.read'); expect(start?.data).toMatchObject({ path: block.input?.file_path }); }
        if (block.name === 'Write') { expect(start?.kind).toBe('file.change'); expect(start?.data).toMatchObject({ changes: [{ path: block.input?.file_path }] }); }
        if (block.name === 'Bash') { expect(start?.kind).toBe('command'); expect(start?.data).toMatchObject({ command: block.input?.command }); }
        counts.set(block.name ?? '', (counts.get(block.name ?? '') ?? 0) + 1);
      }
    }
  }
  expect(Object.fromEntries(counts)).toMatchObject({ Read: 6, Write: 5, Bash: 5, AskUserQuestion: 1 });
});
it('multiple questions wait for every answer and return native question-text keys', async () => {
  const replay = ClaudeAdapter.replay('s');
  const events = replay.feed({ i: 1, t: 0, dir: 'in', ch: 'canUseTool', frame: { toolName: 'AskUserQuestion', toolUseID: 'tool1', input: { questions: [{ question: '语言', options: [] }, { question: '版本', options: [] }] } } });
  expect(events.filter(event => event.type === 'item.complete' && event.kind === 'question')).toHaveLength(2);
  await replay.adapter.answer('s', 'tool1:0', { value: '中文' }); expect(replay.decisions).toHaveLength(0);
  await replay.adapter.answer('s', 'tool1:1', { value: '新版' });
  await new Promise(resolve => setImmediate(resolve));
  expect(replay.decisions).toEqual([{ behavior: 'allow', updatedInput: { questions: [{ question: '语言', options: [] }, { question: '版本', options: [] }], answers: { '语言': '中文', '版本': '新版' } } }]);
});

it('question completion waits for the matching native SDK tool result; rejected questions preserve their text and end after native confirmation', async () => {
  const replay = ClaudeAdapter.replay('s');
  const observed: AdapterEvent[] = [];
  replay.adapter.onEvent((_id, event) => { observed.push(event); });
  const ask = (id: string): void => { replay.feed({ i: 1, t: 0, dir: 'in', ch: 'canUseTool', frame: { toolName: 'AskUserQuestion', toolUseID: id, input: { questions: [{ question: '原始问题', options: [] }] } } }); };
  const toolResult = (id: string, isError = false): void => { replay.feed({ i: 2, t: 1, dir: 'in', ch: 'sdk', frame: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'native tool result' }] }, parent_tool_use_id: null } }); };
  const resolutions = (): AdapterEvent[] => observed.filter(event => event.type === 'item.complete' && event.kind === 'question' && (event.data as EventData['question']).status !== undefined);
  ask('accepted');
  expect(await replay.adapter.answer('s', 'accepted:0', { custom: '  原生正文  ' })).toMatchObject({ submitted: true, confirmed: false });
  await new Promise(resolve => setImmediate(resolve));
  expect(resolutions()).toHaveLength(0);
  toolResult('unrelated'); expect(resolutions()).toHaveLength(0);
  toolResult('accepted'); expect(resolutions()).toMatchObject([{ data: { questionId: 'accepted:0', prompt: '原始问题', status: 'answered', resolution: 'native-acknowledged' } }]);
  ask('cancelled'); await replay.adapter.cancelPending('s'); await new Promise(resolve => setImmediate(resolve));
  expect(resolutions()).toHaveLength(1);
  toolResult('cancelled', true);
  expect(resolutions()).toMatchObject([{}, { data: { questionId: 'cancelled:0', prompt: '原始问题', status: 'skipped', outcome: 'cancel', resolution: 'native-acknowledged' } }]);
  await expect(replay.adapter.answer('s', 'cancelled:0', { custom: 'stale' })).rejects.toMatchObject({ statusCode: 409 });
});

const askFrame = (toolUseID: string, prompts: string[], options: Record<string, unknown> = {}): TraceFrame => ({
  i: 1, t: 0, dir: 'in', ch: 'canUseTool', frame: { toolName: 'AskUserQuestion', toolUseID, ...options,
    input: { questions: prompts.map(question => ({ question, options: [] })) } },
});
const sdkFrame = (frame: Record<string, unknown>): TraceFrame => ({ i: 2, t: 1, dir: 'in', ch: 'sdk', frame });
const interrupted = sdkFrame({ type: 'result', session_id: 'native', is_error: true, terminal_reason: 'aborted_tools' });

it('only commits admitted answers, including retries and rejected edits to an admitted answer', async () => {
  const replay = ClaudeAdapter.replay('s');
  replay.feed(askFrame('ask', ['first', 'second', '__proto__']));
  let accepted = false;
  replay.adapter['sessions'].get('s')!.launchOpts.nativeEvents = { record: () => ({ accepted, envelopeId: 1 }) };
  const answer = (index: number, value: string) => replay.adapter.answer('s', `ask:${index}`, { value });
  await expect(answer(0, 'rejected')).rejects.toMatchObject({ code: 'uncertain' });
  accepted = true;
  expect(await answer(1, 'kept')).toEqual({ submitted: false });
  accepted = false;
  await expect(answer(1, 'rejected edit')).rejects.toMatchObject({ code: 'uncertain' });
  accepted = true;
  expect(await answer(2, 'safe')).toEqual({ submitted: false });
  expect(await answer(0, 'retried')).toMatchObject({ submitted: true });
  await expect.poll(() => replay.decisions).toMatchObject([{ behavior: 'allow',
    updatedInput: { answers: { first: 'retried', second: 'kept', ['__proto__']: 'safe' } } }]);
});

it('rechecks ownership if a result retires the question during answer admission', async () => {
  const replay = ClaudeAdapter.replay('s');
  replay.feed(askFrame('ask', ['prompt']));
  replay.adapter['sessions'].get('s')!.launchOpts.nativeEvents = { record: () => {
    replay.feed(interrupted);
    return { accepted: true, envelopeId: 1 };
  } };
  await expect(replay.adapter.answer('s', 'ask:0', { value: 'late' })).rejects.toMatchObject({ statusCode: 409 });
  await expect.poll(() => replay.decisions).toMatchObject([{ behavior: 'deny' }]);
});

it('denies a replaced query without committing its answer to a new waiter using the same legacy ID', async () => {
  const replay = ClaudeAdapter.replay('s');
  replay.feed(askFrame('ask', ['old']));
  replay.adapter['sessions'].get('s')!.launchOpts.nativeEvents = { record: () => {
    replay.feed({ i: 2, t: 1, dir: 'in', ch: 'claude-query-runtime', frame: { queryId: 'next', generation: 2 } });
    replay.feed(askFrame('ask', ['new']));
    return { accepted: true, envelopeId: 1 };
  } };
  await expect(replay.adapter.answer('s', 'ask:0', { value: 'old' })).rejects.toMatchObject({ statusCode: 409 });
  await expect(replay.adapter.answer('s', 'ask:0', { value: 'current' })).resolves.toMatchObject({ submitted: true });
  await expect.poll(() => replay.decisions).toMatchObject([
    { behavior: 'deny' }, { behavior: 'allow', updatedInput: { answers: { new: 'current' } } },
  ]);
});

it.each(['result', 'tool_result', 'abort'])('retires the question synchronously on %s and detaches its listener once', async terminal => {
  const replay = ClaudeAdapter.replay('s');
  const controller = new AbortController();
  const detach = vi.spyOn(controller.signal, 'removeEventListener');
  const decision = replay.adapter['handleCanUseTool']('s', 'AskUserQuestion', { questions: [{ question: 'prompt' }] },
    { signal: controller.signal, toolUseID: 'ask' });
  const resolved: AdapterEvent[] = [];
  replay.adapter.onEvent((_id, event) => {
    if (event.type === 'item.complete' && event.kind === 'question') resolved.push(event);
  });
  if (terminal === 'abort') controller.abort();
  else if (terminal === 'result') replay.feed(interrupted);
  else replay.feed(sdkFrame({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'ask', content: 'external' }] } }));
  const late = replay.adapter.answer('s', 'ask:0', { value: 'late' });
  await expect(late).rejects.toMatchObject({ statusCode: 409 });
  await expect(decision).resolves.toMatchObject({ behavior: 'deny', interrupt: true });
  controller.abort();
  replay.feed(interrupted);
  expect(detach).toHaveBeenCalledTimes(1);
  expect(resolved).toMatchObject([{ data: { questionId: 'ask:0', status: 'skipped' } }]);
});

it('settles only the originating main turn, keeping child requests and a different turn actionable', async () => {
  const replay = ClaudeAdapter.replay('s');
  const start = (id: string, turn: string, parent: string | null = null) => {
    replay.feed(sdkFrame({ type: 'assistant', uuid: id, session_id: 'native', parent_tool_use_id: parent, user_message_uuid: turn,
      message: { id, content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: {} }] } }));
    replay.feed(askFrame(id, [id]));
  };
  start('main', 'a');
  start('child', 'a', 'spawn');
  start('other', 'b');
  replay.feed(askFrame('background', ['background'], { agentID: 'agent' }));
  const result = (turn: string) => replay.feed(sdkFrame({ type: 'result', session_id: 'native', is_error: true,
    terminal_reason: 'aborted_streaming', user_message_uuid: turn }));
  const ended = result('a').filter(event => event.type === 'item.complete' && event.kind === 'question');
  expect(ended).toMatchObject([{ data: { questionId: 'main:0', resolution: 'outcome-unknown' } }]);
  await expect(replay.adapter.answer('s', 'main:0', { value: 'late' })).rejects.toMatchObject({ statusCode: 409 });
  for (const id of ['child', 'other', 'background']) {
    await expect(replay.adapter.answer('s', `${id}:0`, { value: 'ok' })).resolves.toMatchObject({ submitted: true });
  }
  await expect.poll(() => replay.decisions.map(decision => decision?.behavior)).toEqual(['deny', 'allow', 'allow', 'allow']);
});

it('a sessionless tool result only consumes a unique actor and session match', () => {
  const replay = ClaudeAdapter.replay();
  for (const session_id of ['a', 'b']) replay.feed(sdkFrame({ type: 'assistant', session_id, parent_tool_use_id: null,
    message: { id: 'message', content: [{ type: 'tool_use', id: 'same', name: 'Read', input: { file_path: session_id } }] } }));
  const result = (session_id?: string) => replay.feed(sdkFrame({ type: 'user', session_id, parent_tool_use_id: null,
    message: { content: [{ type: 'tool_result', tool_use_id: 'same', content: 'content' }] } }));
  expect(result()).toMatchObject([{ kind: 'unknown', data: { nativeType: 'user/tool_result/ambiguous' } }]);
  expect(result('b')).toMatchObject([{ kind: 'file.read', data: { path: 'b' } }]);
  expect(result()).toMatchObject([{ kind: 'file.read', data: { path: 'a' } }]);
  expect(result()).toMatchObject([{ kind: 'unknown', data: { nativeType: 'user/tool_result/unmatched' } }]);
});

it('compiles an accepted elicitation schema once and still rejects invalid answers and schemas', () => {
  const schema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] };
  const compile = vi.spyOn(Ajv.prototype, 'compile');
  try {
    expect(elicitationResult(schema, 'accept', { count: 1 })).toEqual({ action: 'accept', content: { count: 1 } });
    expect(compile.mock.calls.filter(([value]) => value === schema)).toHaveLength(1);
    expect(() => elicitationResult(schema, 'accept', { count: 'invalid' })).toThrow('表单不符合原生 schema');
    expect(() => elicitationResult({ type: 'invalid' }, 'accept', {})).toThrow('JSON schema 无效');
  } finally { compile.mockRestore(); }
});
