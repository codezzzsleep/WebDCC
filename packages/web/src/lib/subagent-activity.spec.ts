import { expect, it } from 'vitest';
import { currentClaudeTaskViews, currentCodexSubagents, type EventData, type EventKind, type StoredEvent } from '@webdcc/protocol';
import { subagentActivities } from './subagent-activity.js';

function event<K extends EventKind>(seq: number, turnId: string | null, kind: K, data: EventData[K], native?: unknown): StoredEvent<K> {
  return { sessionId: 'web-session', seq, turnId, kind, data, native, itemKey: `item-${seq}`, at: '2026-12-01T00:00:00Z' };
}
const emptyClaude = { tasks: [], unassignedOutputs: [] };

it('joins a Codex child to the observed caller turn without treating child/root provenance as a parent turn', () => {
  const events: StoredEvent[] = [
    event(1, 'public-parent', 'tool.call', { name: 'spawn_agent', input: {}, status: 'completed' }, { method: 'item/completed', params: { threadId: 'parent-native', turnId: 'native-parent' } }),
    event(2, null, 'tool.call', { name: 'subagent', status: 'completed', input: { agent: 'codex', childId: 'child', parentThreadId: 'parent-native', nativeStatus: 'running', agentPath: '/root/review' } },
      { method: 'item/completed', params: { threadId: 'parent-native', turnId: 'native-parent', item: { type: 'subAgentActivity', agentThreadId: 'child' } } }),
    event(3, null, 'tool.call', { name: 'subagent', status: 'running', input: { agent: 'codex', childId: 'child', parentThreadId: 'parent-native', nativeStatus: 'running', nativeTurnId: 'child-turn', rootTurnId: 'unrelated-root' } },
      { method: 'turn/started', params: { threadId: 'child', turn: { id: 'child-turn', rootTurnId: 'unrelated-root' } } }),
  ];
  const map = subagentActivities(events, currentCodexSubagents(events), emptyClaude);
  expect([...map.keys()]).toEqual(['public-parent']);
  expect(map.get('public-parent')).toEqual([{ agent: 'codex', key: 'child', name: 'review', status: 'running' }]);
  const conflicting = [...events, event(4, 'another-public-turn', 'tool.call', { name: 'native', input: {}, status: 'completed' }, events[0]!.native)];
  expect(subagentActivities(conflicting, currentCodexSubagents(conflicting), emptyClaude).size).toBe(0);
});

it('keeps Claude runs on their own source tools and refuses ambiguous parent or cross-session joins', () => {
  const task = (seq: number, run: string, tool: string, nativeSession = 'native') => event(seq, null, 'tool.call', { name: 'claude-task', input: {}, status: 'running' },
    { type: 'system', subtype: 'task_started', session_id: nativeSession, task_id: 'review', run_id: run, tool_use_id: tool, description: `Review ${run}`, is_backgrounded: true });
  const spawn = (seq: number, turn: string, tool: string, nativeSession = 'native') => event(seq, turn, 'tool.call', { name: 'Agent', input: {}, status: 'completed' },
    { type: 'assistant', session_id: nativeSession, parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: tool, name: 'Agent' }] } });
  const events: StoredEvent[] = [spawn(1, 'first-parent', 'first-spawn'), task(2, '001', 'first-spawn'), spawn(3, 'second-parent', 'next-spawn'), task(4, '002', 'next-spawn'),
    event(5, null, 'tool.call', { name: 'claude-task', input: {}, status: 'running' }, { type: 'system', subtype: 'task_started', session_id: 'native', task_id: 'nested', run_id: '001', parent_task_id: 'review', description: 'Nested' })];
  const view = currentClaudeTaskViews(events), map = subagentActivities(events, [], view);
  expect(map.get('first-parent')?.map(entry => entry.name)).toEqual(['Review 001']);
  expect(map.get('second-parent')?.map(entry => entry.name)).toEqual(['Review 002']);
  expect([...map.values()].flat().some(entry => entry.name === 'Nested')).toBe(false);
  const otherSession = [spawn(1, 'wrong-parent', 'first-spawn', 'other-native'), task(2, '001', 'first-spawn')];
  expect(subagentActivities(otherSession, [], currentClaudeTaskViews(otherSession)).size).toBe(0);
  const conflict = [spawn(1, 'a', 'first-spawn'), spawn(2, 'b', 'first-spawn'), task(3, '001', 'first-spawn')];
  expect(subagentActivities(conflict, [], currentClaudeTaskViews(conflict)).size).toBe(0);
});

it('links an active Claude parent tool before its completion while ignoring child actors', () => {
  const events = [event(1, null, 'tool.call', { name: 'claude-task', input: {}, status: 'running' }, { type: 'system', subtype: 'task_started',
    session_id: 'native', task_id: 'review', run_id: '001', tool_use_id: 'spawn', description: 'Live review' })];
  const live = [{ kind: 'tool.call', turnId: 'running-parent', data: { name: 'Agent', claudeToolUseId: 'spawn',
    claudeBlock: { agent: 'claude-code', nativeSessionId: 'native', parentToolUseId: null, blockIndex: 0 } } }];
  const view = currentClaudeTaskViews(events);
  expect(subagentActivities(events, [], view, live).get('running-parent')?.[0]?.name).toBe('Live review');
  const childActor = [{ ...live[0]!, data: { ...live[0]!.data, claudeBlock: { ...live[0]!.data.claudeBlock, parentToolUseId: 'other-child' } } }];
  expect(subagentActivities(events, [], view, childActor).size).toBe(0);
});
