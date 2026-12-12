import type { AgentId } from '@webdcc/protocol';

/** Source wiring only. These references are neither acceptance nor live-runtime evidence.
 * An absent method is unmapped, not a claim that the native API is unsupported.
 * Keep method names exact: broad inventory groups can include unimplemented siblings. */
const implementations: Record<AgentId, Map<string, string[]>> = {
  codex: new Map(), 'claude-code': new Map(), dsh: new Map(), antigravity: new Map(),
};
function register(agent: AgentId, source: string, methods: string[]): void {
  for (const method of methods) implementations[agent].set(method, [...(implementations[agent].get(method) ?? []), source]);
}
register('codex', 'packages/adapters/codex/src/adapter.ts', [
  'thread/start', 'thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt', 'thread/turns/list',
]);
register('codex', 'packages/adapters/codex/src/native.ts', [
  'thread/read', 'thread/goal/get', 'thread/goal/set', 'thread/goal/clear', 'thread/name/set',
  'thread/archive', 'thread/unarchive', 'thread/fork', 'thread/compact/start', 'review/start',
  'model/list', 'mcpServerStatus/list', 'skills/list', 'account/read', 'account/rateLimits/read',
]);
register('claude-code', 'packages/adapters/claude/src/native.ts', [
  'getSessionInfo', 'getSessionMessages',
  'forkSession', 'renameSession', 'tagSession', 'deleteSession',
]);
register('claude-code', 'packages/adapters/claude/src/adapter.ts', [
  'Query.supportedModels', 'Query.supportedCommands', 'Query.supportedAgents', 'Query.accountInfo',
  'Query.mcpServerStatus', 'Query.initializationResult', 'Query.setModel', 'Query.setPermissionMode',
  'Query.interrupt', 'Query.stopTask', 'Query.rewindFiles', 'Query.reconnectMcpServer',
  'Query.toggleMcpServer', 'Query.readMcpResource', 'Query.reloadSkills', 'Query.reloadPlugins',
  'Query.reloadOutputStyles',
]);
register('dsh', 'packages/adapters/dsh/src/native.ts', [
  'session/selectModel', 'agentPresets/select', 'session/rename', 'workspace/pinSession',
  'workspace/unpinSession', 'workspace/archiveSession', 'workspace/unarchiveSession', 'session/fork',
  'commands/execute', 'settings/mutate', 'goals/create', 'goals/edit', 'goals/pause', 'goals/resume',
  'goals/complete', 'goals/clear', 'schedule/create', 'schedule/edit', 'schedule/run',
  'subagents/prompt', 'subagents/interruptByUser', 'job/kill', 'actionCards/act',
]);

register('antigravity', 'packages/adapters/antigravity/src/adapter.ts', [
  'session/new', 'session/load', 'session/prompt', 'session/cancel', 'session/set_model',
  'session/set_mode', 'session/set_config_option', 'session/update', 'session/request_permission',
]);

export function capabilityMethodImplementation(agent: AgentId, method: string) {
  const sourceRefs = implementations[agent].get(method) ?? [];
  return { method, structuredImplemented: sourceRefs.length > 0, sourceRefs };
}
