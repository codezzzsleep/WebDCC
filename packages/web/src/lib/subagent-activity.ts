import { claudeBlockOrigin, claudeTaskKey, codexSubagentIdentity, type ClaudeTaskRun, type ClaudeTaskViews, type CodexSubagentView, type EventData, type StoredEvent } from '@webdcc/protocol';

export interface SubagentActivityEntry { agent: 'codex' | 'claude-code'; key: string; name: string; status: string }
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;
const native = (event: StoredEvent): Record<string, unknown> => { const root = object(event.native); return root['frame'] === undefined ? root : object(root['frame']); };

/** Join only observed native tool/turn identities. Sequence proximity and
 * rootTurnId cannot prove an immediate parent and are deliberately unused. */
export function subagentActivities(events: readonly StoredEvent[], codex: readonly CodexSubagentView[], claude: ClaudeTaskViews,
  live: readonly { kind: string; data: unknown; turnId?: string | null }[] = []): Map<string, SubagentActivityEntry[]> {
  const turns = new Map<string, Set<string>>(), tools = new Map<string, Set<string>>();
  const observe = (map: Map<string, Set<string>>, key: string | undefined, turn: string): void => {
    if (key === undefined) return;
    const values = map.get(key) ?? new Set<string>(); values.add(turn); map.set(key, values);
  };
  const unique = (map: Map<string, Set<string>>, key: string | undefined): string | undefined => {
    const values = key === undefined ? undefined : map.get(key); return values?.size === 1 ? [...values][0] : undefined;
  };
  for (const event of events) {
    if (event.turnId === null) continue;
    const raw = native(event), params = object(raw['params']);
    const thread = string(params['threadId']);
    const turn = string(params['turnId']) ?? string(object(params['turn'])['id']);
    if (thread && turn) observe(turns, JSON.stringify([thread, turn]), event.turnId);
    const session = string(raw['session_id']);
    if (!session || (event.data as { claudeActor?: unknown }).claudeActor !== undefined || raw['parent_tool_use_id'] != null) continue;
    const content = object(raw['message'])['content'];
    if (Array.isArray(content)) for (const value of content) {
      const block = object(value);
      const id = block['type'] === 'tool_use' ? string(block['id']) : block['type'] === 'tool_result' ? string(block['tool_use_id']) : undefined;
      if (id) observe(tools, JSON.stringify([session, id]), event.turnId);
    }
    const block = object(object(raw['event'])['content_block']);
    if (block['type'] === 'tool_use' && string(block['id'])) observe(tools, JSON.stringify([session, block['id']]), event.turnId);
  }
  for (const item of [...events, ...live]) {
    if (item.turnId == null || item.kind !== 'tool.call') continue;
    const data = object(item.data), block = claudeBlockOrigin(item);
    if (block?.parentToolUseId === null && string(data['claudeToolUseId'])) observe(tools, JSON.stringify([block.nativeSessionId, data['claudeToolUseId']]), item.turnId);
  }
  const activities = new Map<string, Map<string, SubagentActivityEntry>>();
  const add = (turn: string | undefined, entry: SubagentActivityEntry): void => {
    if (!turn) return;
    const entries = activities.get(turn) ?? new Map(); entries.set(entry.key, entry); activities.set(turn, entries);
  };
  for (const event of events) {
    if (event.kind !== 'tool.call') continue;
    const identity = codexSubagentIdentity(event.data as EventData['tool.call']);
    const child = identity === undefined ? undefined : codex.find(value => value.childId === identity.childId);
    if (!child) continue;
    const params = object(native(event)['params']);
    const thread = string(params['threadId']), turn = string(params['turnId']) ?? string(object(params['turn'])['id']);
    const item = object(params['item']);
    const parentActivity = item['type'] === 'subAgentActivity' && item['agentThreadId'] === child.childId
      || item['type'] === 'collabAgentToolCall' && Array.isArray(item['receiverThreadIds']) && item['receiverThreadIds'].includes(child.childId);
    add(parentActivity && thread && turn ? unique(turns, JSON.stringify([thread, turn])) : event.turnId ?? undefined,
      { agent: 'codex', key: child.childId, name: child.agentPath?.replace(/\/$/, '').split('/').at(-1) || child.childId, status: child.nativeStatus });
  }
  for (const item of [...events, ...live]) {
    if (item.turnId == null || item.kind !== 'tool.call') continue;
    const data = object(item.data), input = object(data['input']);
    const receivers = input['type'] === 'subAgentActivity' && typeof input['agentThreadId'] === 'string' ? [input['agentThreadId']]
      : input['type'] === 'collabAgentToolCall' && Array.isArray(input['receiverThreadIds']) ? input['receiverThreadIds'] : [];
    for (const id of receivers) {
      const child = codex.find(value => value.childId === id);
      if (!child) continue;
      if (input['type'] === 'collabAgentToolCall' && input['senderThreadId'] !== child.parentThreadId) continue;
      add(item.turnId, { agent: 'codex', key: child.childId, name: child.agentPath?.replace(/\/$/, '').split('/').at(-1) || child.childId, status: child.nativeStatus });
    }
  }
  const runs = claude.tasks.flatMap(task => [task, ...task.previousRuns]);
  const parentTurn = (run: ClaudeTaskRun, seen = new Set<string>()): string | undefined => {
    const key = claudeTaskKey(run);
    if (seen.has(key)) return undefined;
    seen.add(key);
    const direct = run.toolUseId === undefined ? undefined : unique(tools, JSON.stringify([run.nativeSessionId, run.toolUseId]));
    if (direct) return direct;
    const parents = runs.filter(parent => parent.taskId === run.parentTaskId && parent.nativeSessionId === run.nativeSessionId);
    return parents.length === 1 ? parentTurn(parents[0]!, seen) : undefined;
  };
  for (const run of runs) add(parentTurn(run), { agent: 'claude-code', key: claudeTaskKey(run), name: run.description || run.taskId, status: run.status });
  return new Map([...activities].map(([turn, entries]) => [turn, [...entries.values()]]));
}
