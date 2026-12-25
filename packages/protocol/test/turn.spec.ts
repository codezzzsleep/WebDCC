import { describe, expect, it } from 'vitest';
import { reduceTurn, resolveAnswer } from '../src/turn.js';
import type { StoredEvent } from '../src/events.js';
import { isValidEventData } from '../src/validate.js';
import { isClientMessage, isCommand } from '../src/command-validation.js';
import { observeUsage, selectTurnUsage, type CodexUsageHistory } from '../src/usage.js';

function event(seq: number, kind: StoredEvent['kind'], data: unknown, itemKey = `${kind}-${seq}`): StoredEvent {
  return { sessionId: 's', seq, turnId: 't', itemKey, kind, data: data as never, at: new Date(seq * 1000).toISOString() };
}

describe('turn answer selection', () => {
  const done = { status: 'completed', durationMs: 1 } as const;
  const draft = event(1, 'assistant.message', { text: 'partial', incomplete: true }, 'draft');
  const final = event(2, 'assistant.message', { text: 'final', nativePhase: 'final_answer' }, 'final');

  it.each(['completed', 'failed', 'interrupted'])('keeps an incomplete %s stream visible only in steps', status => {
    const stop = event(4, 'turn.completed', { ...done, status });
    const aborted = { ...event(3, 'assistant.message', { text: 'aborted' }),
      native: { type: 'assistant', aborted: true, message: { stop_reason: 'end_turn' } } };
    const view = reduceTurn([draft, aborted, stop]);
    expect(view.steps).toEqual([draft, aborted]);
    expect(view.answer).toEqual([]);
    expect(resolveAnswer([draft, final, aborted, stop])).toEqual([{ itemKey: 'final', text: 'final' }]);
    expect(resolveAnswer([event(0, 'assistant.message', { text: 'complete' }), draft, stop]))
      .toEqual([{ itemKey: 'assistant.message-0', text: 'complete' }]);
  });

  it('honors exact terminal result, marked result, native phase and persisted keys in order', () => {
    const marked = event(3, 'assistant.message', { text: 'result', nativePhase: 'final_result' }, 'marked');
    const stop = { ...event(4, 'turn.completed', done), native: { result: 'partial' } };
    expect(reduceTurn([draft, final, marked, stop]).answer).toEqual([{ itemKey: 'draft', text: 'partial' }]);
    expect(resolveAnswer([draft, final, marked, { ...stop, native: { result: 'unmatched' } }]))
      .toEqual([{ itemKey: 'marked', text: 'result' }]);
    expect(reduceTurn([draft, final, marked, { ...stop, data: { ...done, answerItemKeys: ['final'] } }]).answer)
      .toEqual([{ itemKey: 'final', text: 'final' }]);
    expect(reduceTurn([final, event(4, 'turn.completed', { ...done, answerItemKeys: [] })]).answer).toEqual([]);
  });

  it('uses first assistants for persisted keys, latest values for inference, and never substitutes a child', () => {
    const child = { ...event(3, 'assistant.message', { text: 'child' }, 'c'),
      native: { session_id: 's', parent_tool_use_id: 'tool' } };
    const rows = [
      event(0, 'reasoning', { text: 'other kind' }, 'a'),
      event(1, 'assistant.message', { text: 'first' }, 'a'),
      event(2, 'assistant.message', { text: 'second' }, 'b'),
      child,
      event(4, 'assistant.message', { text: 'last' }, 'a'),
      event(5, 'assistant.message', { text: 'parent' }, 'c'),
    ];
    const keys = ['b', 'c', 'a', 'missing', 'b'];
    const view = reduceTurn([...rows, event(6, 'turn.completed', { ...done, answerItemKeys: keys })]);
    expect(view.answer).toEqual([{ itemKey: 'b', text: 'second' }, { itemKey: 'a', text: 'first' }, { itemKey: 'b', text: 'second' }]);
    expect(view.steps.map(row => row.seq)).toEqual([0, 4, 2, 5]);
    expect(resolveAnswer(rows)).toEqual([{ itemKey: 'a', text: 'last' }, { itemKey: 'b', text: 'second' }, { itemKey: 'c', text: 'parent' }]);
    expect(resolveAnswer([child])).toEqual([]);
  });

  it('matches the original first-position fallback for replacements and repeated object references', () => {
    const rows = Array.from({ length: 20 }, (_, i) => event(i, 'assistant.message', { text: String(i) }, String(i % 7)));
    for (let action = 0; action <= rows.length; action++) {
      const events = [...rows.slice(0, action), event(21, 'command', { command: 'ls', status: 'completed' }), ...rows.slice(action), rows[14]!];
      const current = [...new Map(rows.concat(rows[14]!).map(row => [row.itemKey, row])).values()];
      const after = current.filter(row => events.indexOf(row) > action);
      const expected = (after.length ? after : current.slice(-1)).map(row => ({ itemKey: row.itemKey, text: String(row.seq) }));
      expect(resolveAnswer(events)).toEqual(expected);
      expect(reduceTurn([...events, event(22, 'turn.completed', done)]).answer).toEqual(expected);
    }
  });

  it('bounds event reads linearly for large implicit and reverse-ordered explicit answers', () => {
    const size = 5000;
    const rows = Array.from({ length: size }, (_, i) => event(i, 'assistant.message', { text: 'ok' }));
    const keys = rows.map(row => row.itemKey).reverse();
    for (const answerItemKeys of [undefined, keys]) {
      let reads = 0;
      // Count actual array visits instead of benchmarking the host CPU or JIT.
      const events = new Proxy([...rows, event(size, 'turn.completed', { ...done, answerItemKeys })], {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key) && ++reads > 24 * size) throw new Error('excess event scans');
          return Reflect.get(target, key, receiver);
        },
      });
      const view = reduceTurn(events);
      expect(view.answer.map(answer => answer.itemKey)).toEqual(answerItemKeys ?? rows.map(row => row.itemKey));
    }
  });
});

describe('usage observation identity', () => {
  const attempt = { scope: 'attempt', inputTokens: 9, outputTokens: 1, generationMs: 100 };

  it('counts identical samples independently and ignores replays of a known usage item', () => {
    const rows = [event(1, 'usage', attempt, 'u1'), event(2, 'usage', attempt, 'u2'),
      event(3, 'usage', { ...attempt, generationMs: undefined }, 'u1'),
      event(4, 'turn.completed', { status: 'completed', durationMs: 500, usage: attempt })];
    expect(reduceTurn(rows).usage).toMatchObject({ inputTokens: 18, outputTokens: 2, generationMs: 200, tokensPerSecond: 10 });
    expect(reduceTurn([event(1, 'usage', attempt, ''), event(2, 'usage', attempt, '')]).usage?.outputTokens).toBe(2);
  });

  it('uses explicit identities across transport keys and scopes selection to a turn', () => {
    const rows = [
      { ...event(1, 'usage', attempt, 'first'), native: { attemptId: 'a' } },
      { ...event(2, 'usage', attempt, 'retry'), native: { attemptId: 'a' } },
      { ...event(3, 'usage', attempt, 'first'), native: { attemptId: 'b' } },
      event(4, 'usage', { ...attempt, usageId: 'a' }),
      event(5, 'usage', { ...attempt, usageId: 'a' }),
    ];
    const history: CodexUsageHistory = new Map();
    const samples = rows.map(row => observeUsage(row, history)!);
    expect(selectTurnUsage(samples)).toEqual([samples[0], samples[2], samples[3]]);
    expect(selectTurnUsage(samples.slice(1, 2))).toEqual([samples[1]]);
    expect(reduceTurn(rows).usage?.outputTokens).toBe(3);
  });

  it('deduplicates repeated Codex cumulative counters while keeping identity deduplication', () => {
    const native = { threadId: 'thread', tokenUsage: { last: { inputTokens: 9, outputTokens: 1, totalTokens: 10 }, total: { totalTokens: 10 } } };
    const rows = ['a', 'b', 'a'].map((key, i) => ({ ...event(i, 'usage', {}, key), native }));
    expect(reduceTurn(rows).usage).toMatchObject({ inputTokens: 9, outputTokens: 1 });
  });
});

describe('runtime protocol boundaries', () => {
  const done = { status: 'completed', durationMs: 0 };
  it('rejects malformed answer keys at admission and handles unvalidated historical rows safely', () => {
    for (const answerItemKeys of [42, 'a', null, ['a', 42], new Array(1)]) {
      const data = { ...done, answerItemKeys };
      expect(isValidEventData('turn.completed', data)).toBe(false);
      expect(reduceTurn([event(1, 'assistant.message', { text: 'text' }, 'a'), event(2, 'turn.completed', data)]).answer).toEqual([]);
    }
    expect(isValidEventData('turn.completed', { ...done, answerItemKeys: ['a', 'a'] })).toBe(true);
  });

  it('rejects coerced and unknown enum values without invoking user conversion hooks', () => {
    const base = { clientCommandId: 'c', sessionId: 's' };
    for (const intent of [['send'], { toString() { throw new Error('unexpected conversion'); } }, 'unknown']) {
      expect(isValidEventData('user.message', { text: '', intent })).toBe(false);
      expect(isCommand({ ...base, op: 'send', text: '', intent })).toBe(false);
      expect(isCommand({ ...base, op: 'answer', questionId: 'q', answer: 'ok', intent })).toBe(false);
    }
    expect(isCommand({ ...base, op: 'create-session', workspaceId: 'w', agent: ['codex'] })).toBe(false);
    expect(isClientMessage({ op: 'dsh-question-wait', requestId: 'r', sessionId: 's', questionId: 'q', claimId: 'c', action: ['release'] })).toBe(false);
    expect(isValidEventData('question', { questionId: 'q', prompt: '', dshQuestion: {
      nativeId: 'n', callId: 'c', itemId: 'i', timed: false, phase: ['open'],
    } })).toBe(false);
    expect(isValidEventData('file.read', { path: 'a', status: ['running'] })).toBe(false);
    expect(isValidEventData('assistant.message', { text: '', nativePhase: ['final_answer'] })).toBe(false);
    expect(isValidEventData('command', { command: 'ls', status: 'paused' })).toBe(false);
    expect(isValidEventData('turn.completed', { ...done, status: 'running' })).toBe(false);
    expect(isValidEventData('tool.call', { name: 'query', input: {}, status: 'paused' })).toBe(true);
    expect(isValidEventData('plan', { items: [{ text: '', status: 'running' }] })).toBe(false);
  });

  it('checks standalone and terminal usage, including fractional costs, durations and absent counters', () => {
    for (const value of [NaN, Infinity, -1, '3', null]) {
      expect(isValidEventData('turn.completed', { ...done, durationMs: value })).toBe(false);
      for (const field of ['outputTokens', 'cacheCreationInputTokens', 'generationMs', 'totalCostUsd', 'tokensPerSecond']) {
        const usage = { [field]: value };
        expect(isValidEventData('usage', usage)).toBe(false);
        expect(isValidEventData('turn.completed', { ...done, usage })).toBe(false);
      }
    }
    expect(isValidEventData('usage', { scope: ['attempt'] })).toBe(false);
    expect(isValidEventData('usage', { inputTokens: 0.5 })).toBe(false);
    expect(isValidEventData('usage', {})).toBe(true);
    expect(isValidEventData('turn.completed', { ...done, usage: { scope: 'turn', inputTokens: 0, totalCostUsd: 0.01, generationMs: 0.5 } })).toBe(true);
  });

  it('validates approval choices and each file change, including optional diff metadata', () => {
    const request = { approvalId: 'a', title: 'Approve' };
    expect(isValidEventData('approval.request', { ...request, options: [{ id: 'y', label: 'Yes' }] })).toBe(true);
    for (const option of [null, { id: 'y' }, { id: 42, label: 'Yes' }, { id: 'y', label: [] }]) {
      expect(isValidEventData('approval.request', { ...request, options: [option] })).toBe(false);
    }
    const change = { path: 'a', kind: 'modify', added: 1, removed: 0, previousPath: 'b' };
    for (const kind of ['file.change', 'turn.diff'] as const) {
      expect(isValidEventData(kind, { changes: [change], status: 'completed' })).toBe(true);
      for (const entry of [null, {}, { ...change, kind: 'edit' }, { ...change, added: -1 }, { ...change, removed: NaN }, { ...change, diff: 1 }]) {
        expect(isValidEventData(kind, { changes: [change, entry], status: 'completed' })).toBe(false);
      }
    }
  });
});

describe('M9 unified turn model', () => {
  it.each([
    [{ outputTokens: 73 }, { inputTokens: undefined, outputTokens: 73 }],
    [{ inputTokens: 51 }, { inputTokens: 51, outputTokens: undefined }],
    [{}, { inputTokens: undefined, outputTokens: undefined }],
    [{ inputTokens: 0, outputTokens: 0 }, { inputTokens: 0, outputTokens: 0 }],
  ])('keeps missing native attempt counters distinct from reported zero: %j', (native, expected) => {
    expect(reduceTurn([event(1, 'usage', { scope: 'attempt', ...native })]).usage).toMatchObject(expected);
  });
  it('does not label an incomplete multi-attempt sum or duration as an exact total or speed', () => {
    const view = reduceTurn([
      event(1, 'usage', { scope: 'attempt', inputTokens: 30, outputTokens: 10, generationMs: 1000 }),
      event(2, 'usage', { scope: 'attempt', outputTokens: 20 }),
    ]);
    expect(view.usage).toMatchObject({ inputTokens: undefined, outputTokens: 30 });
    expect(view.usage?.generationMs).toBeUndefined();
    expect(view.usage?.tokensPerSecond).toBeUndefined();
    expect(reduceTurn([
      event(1, 'usage', { scope: 'attempt', inputTokens: 30, outputTokens: 10, generationMs: 1000 }),
      event(2, 'usage', { scope: 'attempt', inputTokens: 40, outputTokens: 20, generationMs: 2000 }),
    ]).usage).toMatchObject({ inputTokens: 70, outputTokens: 30, generationMs: 3000, tokensPerSecond: 10 });
  });
  it.each([undefined, true, false])('only pending blocking questions affect turn/activity; native isBlocking=%s', isBlocking => {
    const question = { questionId: 'q', prompt: 'question', ...(isBlocking === undefined ? {} : { isBlocking }) };
    const events = [event(1, 'user.message', { text: 'ask' }), event(2, 'turn.started', {}), event(3, 'question', question)];
    const view = reduceTurn(events, [{ itemKey: 'r', kind: 'reasoning', turnId: 't', data: { text: 'working' } }]);
    expect(view.state).toBe(isBlocking === false ? 'running' : 'waiting'); expect(view.activity).toEqual({ kind: isBlocking === false ? 'thinking' : 'waiting' });
    expect(view.steps.find(event => event.kind === 'question')?.data).toEqual(question);
  });
  it('does not treat an old-turn pending question or resolved stale live question as a current wait', () => {
    const events = [event(1, 'user.message', { text: 'current' }), event(2, 'turn.started', {}), { ...event(3, 'question', { questionId: 'old', prompt: 'old', isBlocking: true }), turnId: 'old' }, event(4, 'question', { questionId: 'q', prompt: 'now', status: 'answered' })];
    const view = reduceTurn(events, [{ itemKey: 'old', kind: 'question', turnId: 'old', data: { questionId: 'old', prompt: 'old' } }, { itemKey: 'stale', kind: 'question', turnId: 't', data: { questionId: 'q', prompt: 'now' } }, { itemKey: 'r', kind: 'reasoning', turnId: 't', data: { text: 'working' } }]);
    expect(view.state).toBe('running'); expect(view.activity).toEqual({ kind: 'thinking' });
  });
  it('uses session blocking and observed native waiting only for state without copying standalone cards', () => {
    const events = [event(1, 'user.message', { text: 'current' }), event(2, 'turn.started', {}), event(3, 'question', { questionId: 'current', prompt: 'nonblocking', isBlocking: false })];
    const session = { ...event(4, 'question', { questionId: 'global', prompt: 'session', isBlocking: true }), turnId: null };
    expect(reduceTurn(events, [], [session]).state).toBe('waiting'); expect(reduceTurn(events, [], [session]).steps.some(step => (step.data as { questionId?: string }).questionId === 'global')).toBe(false);
    expect(reduceTurn(events, [], [], true).activity).toEqual({ kind: 'waiting' });
    expect(reduceTurn(events, [], [], false).state).toBe('running');
    const ended = [...events, event(5, 'turn.completed', { status: 'completed' })]; expect(reduceTurn(ended, [], [session], true)).toMatchObject({ state: 'completed', activity: null });
  });
  it('NP-05/06 shows one current item and one current question after replacement projections', () => {
    const events = [
      event(1, 'user.message', { text: 'ask' }),
      event(2, 'turn.started', {}),
      event(3, 'question', { questionId: 'q', prompt: 'question' }, 'question-original'),
      event(4, 'command', { command: 'test', status: 'running' }, 'command'),
      event(5, 'command', { command: 'test', status: 'completed' }, 'command'),
      event(6, 'question', { questionId: 'q', prompt: 'question', status: 'answered' }, 'question-resolved'),
      event(7, 'approval.request', { approvalId: 'approval', title: 'approve', detail: '', options: [] }, 'approval'),
      event(8, 'approval.resolved', { approvalId: 'approval', optionId: 'deny', by: 'user' }, 'approval'),
    ];
    const view = reduceTurn(events);
    expect(view.steps.filter(event => event.kind === 'question')).toHaveLength(1);
    expect(view.steps.find(event => event.kind === 'question')?.data).toMatchObject({ status: 'answered' });
    expect(view.steps.filter(event => event.kind === 'command')).toHaveLength(1);
    expect(view.summary.commands).toBe(1);
    expect(view.steps.filter(event => event.kind === 'approval.request')).toHaveLength(1);
    expect(view.state).toBe('running');
  });
  it('uses native final_answer and keeps encrypted empty reasoning closed', () => {
    const events = [
      event(1, 'user.message', { text: 'hi' }),
      event(2, 'turn.started', {}),
      event(3, 'assistant.message', { text: 'thinking aloud', nativePhase: 'commentary' }, 'a1'),
      event(4, 'assistant.message', { text: 'answer', nativePhase: 'final_answer' }, 'a2'),
      event(5, 'turn.completed', { status: 'completed', durationMs: 10 }),
    ];
    const view = reduceTurn(events, []);
    expect(view.state).toBe('completed');
    expect(view.activity).toBeNull();
    expect(view.live).toEqual([]);
    expect(view.answer).toEqual([{ itemKey: 'a2', text: 'answer' }]);
    expect(resolveAnswer(events)).toEqual(view.answer);
  });

  it('derives one activity and treats turn.diff as a cumulative snapshot', () => {
    const events = [
      event(1, 'user.message', { text: 'edit' }),
      event(2, 'turn.started', {}),
      event(3, 'turn.diff', { changes: [{ path: 'old', kind: 'modify', added: 1, removed: 0 }] }),
      event(4, 'turn.diff', { changes: [{ path: 'new', kind: 'add', added: 2, removed: 0 }] }),
    ];
    const view = reduceTurn(events, [
      { itemKey: 'r', kind: 'reasoning', data: { text: '' }, turnId: 't' },
      { itemKey: 'c', kind: 'command', data: { command: 'ls', status: 'running' }, turnId: 't' },
    ]);
    expect(view.activity).toEqual({ kind: 'running' });
    expect(view.changes).toEqual([{ path: 'new', kind: 'add', added: 2, removed: 0, note: '原生未提供可显示的文本差异' }]);
  });

  it('prefers Claude result.result as the stable final answer', () => {
    const events = [
      event(1, 'user.message', { text: 'hi' }),
      event(2, 'turn.started', {}),
      { ...event(3, 'assistant.message', { text: 'streamed' }, 'streamed'), native: { message: { stop_reason: 'end_turn' } } },
      { ...event(4, 'assistant.message', { text: 'result text', nativePhase: 'final_result' }, 'result'), native: { result: 'result text' } },
      { ...event(5, 'turn.completed', { status: 'completed', durationMs: 1 }), native: { result: 'result text' } },
    ];
    expect(resolveAnswer(events)).toEqual([{ itemKey: 'result', text: 'result text' }]);
  });

  it('从旧版 turn usage 的相邻采样恢复最新响应速度，不使用整轮时长', () => {
    const events = [
      event(1, 'user.message', { text: 'long task' }),
      event(2, 'turn.started', {}),
      { ...event(3, 'usage', { inputTokens: 100, outputTokens: 20, scope: 'turn' }), at: '2026-01-01T00:00:10.000Z' },
      { ...event(4, 'usage', { inputTokens: 120, outputTokens: 100, scope: 'turn' }), at: '2026-01-01T00:00:12.000Z' },
      event(5, 'turn.completed', { status: 'completed', durationMs: 600000 }),
    ];
    expect(reduceTurn(events).usage?.tokensPerSecond).toBe(50);
  });
});
