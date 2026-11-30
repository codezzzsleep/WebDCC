import { expect, it } from 'vitest';
import { reduceTurn, type StoredEvent } from '@webdcc/protocol';
import { ClaudeAdapter } from '../src/adapter.js';

const frame = (data: Record<string, unknown>) => ({ session_id: 'native-session', uuid: 'native-event', ...data });
const hook = (data: Record<string, unknown>) => frame({ type: 'system', hook_id: 'hook', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', ...data });
const token = frame({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 12, estimated_tokens_delta: 1 });
const samples = [token,
  ...['queued', 'started', 'completed'].map(state => frame({ type: 'command_lifecycle', command_uuid: 'input', state })),
  hook({ subtype: 'hook_started' }),
  hook({ subtype: 'hook_progress', stdout: '', stderr: '', output: '' }),
  hook({ subtype: 'hook_response', stdout: '', stderr: '', output: JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'context' } }), outcome: 'success', exit_code: 0 }),
  frame({ type: 'tool_progress', tool_use_id: 'tool-heartbeat-0', tool_name: 'WebFetch', parent_tool_use_id: 'tool', elapsed_time_seconds: 30, heartbeat: true }),
];
const replay = (native: unknown) => ClaudeAdapter.replay().feed({ i: 1, t: 0, dir: 'in', ch: 'sdk', frame: native });
const stored = (native: Record<string, unknown>, seq: number): StoredEvent => ({ sessionId: 's', turnId: 't', seq, itemKey: `native-${seq}`, at: new Date(seq).toISOString(), kind: 'unknown',
  data: { nativeType: native['type'] === 'system' ? `system/${native['subtype']}` : String(native['type']) }, native });

it('preserves native identities while excluding verified housekeeping from both live and old process steps', () => {
  for (const native of samples) {
    expect(replay(native)).toMatchObject([{ type: 'item.complete', kind: 'internal', native }]);
    expect(replay(native)[0]).toHaveProperty('native', native);
  }
  const events = [...Array.from({ length: 1444 }, (_, i) => stored({ ...token, uuid: `token-${i}` }, i + 1)), ...samples.map((native, i) => stored(native, 1500 + i))];
  const before = JSON.stringify(events);
  const tool: StoredEvent = { ...stored({}, 1600), kind: 'tool.call', data: { name: 'WebFetch', input: { url: 'https://example.com' }, output: 'real tool result', status: 'completed' } };
  const view = reduceTurn([...events, tool]);
  expect(view.steps).toEqual([tool]); expect(view.summary.tools).toBe(1); expect(view.usage).toBeUndefined();
  expect(JSON.stringify(events)).toBe(before);
});

it.each(['info', 'notice', 'suggestion', 'warning'])('shows official informational level %s in both live and saved history, preserving native content', level => {
  const native = frame({ type: 'system', subtype: 'informational', level, content: 'Gateway compatibility notice\nhttps://example.test/details', isMeta: false, timestamp: '2026-11-30T18:30:03.471Z' });
  const data = { text: native.content, level: level === 'warning' ? 'warning' : 'info', nativeType: 'system/informational' };
  expect(replay(native)).toMatchObject([{ kind: 'notice', data, native }]);
  expect(reduceTurn([stored(native, 1)]).steps).toMatchObject([{ kind: 'notice', data, native, seq: 1 }]);
  expect(replay({ ...native, level: 'future' })).toMatchObject([{ kind: 'unknown' }]);
});

it.each([
  hook({ subtype: 'hook_response', stdout: '', stderr: 'hook failure', output: '', outcome: 'error', exit_code: 1 }),
  hook({ subtype: 'hook_response', stdout: '', stderr: '', output: 'cancelled', outcome: 'cancelled' }),
  hook({ subtype: 'hook_progress', stdout: '', stderr: 'diagnostic', output: '' }),
  frame({ type: 'command_lifecycle', command_uuid: 'input', state: 'cancelled' }),
  hook({ subtype: 'hook_response', stdout: '', stderr: '', output: JSON.stringify({ decision: 'block', reason: 'review needed' }), outcome: 'success', exit_code: 0 }),
  hook({ subtype: 'hook_response', stdout: 'user feedback', stderr: '', output: '', outcome: 'success', exit_code: 0 }),
])('keeps hook problems and cancellations visible in new and historical views: %j', native => {
  expect(replay(native)).toMatchObject([{ kind: 'notice', native }]);
  expect(reduceTurn([stored(native, 1)]).steps).toMatchObject([{ kind: 'notice', seq: 1, itemKey: 'native-1', native }]);
});

it.each([
  { ...token, estimated_tokens: -1 },
  { ...token, estimated_tokens_delta: '1' },
  { ...token, error: 'future failure' },
  frame({ type: 'system', subtype: 'future_business_event' }),
  frame({ type: 'command_lifecycle', command_uuid: 'input', state: 'failed' }),
  hook({ subtype: 'hook_response', outcome: 'future' }),
  frame({ type: 'tool_progress', heartbeat: true, subagent_retry: { error_category: 'rate_limit' } }),
])('does not hide unknown, malformed or unverified business/failure payloads: %j', native => {
  expect(replay(native)).toMatchObject([{ kind: 'unknown', native }]);
  const event = stored(native, 1); expect(reduceTurn([event]).steps).toEqual([event]);
});
