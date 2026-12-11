import type { AgentId, ProductCapability } from '@webdcc/protocol';

/** Product scope, independent of the unbounded native method inventory. */
export const productCapabilities: ProductCapability[] = [
  { id: 'session', title: '会话执行与恢复', support: 'partial', reason: '复用持久命令、原生所有权与恢复；当前目标的真实执行仍需逐项证据。',
    sourceRefs: ['packages/server/src/dispatcher.ts', 'packages/server/src/native-owners.ts'], taskRefs: ['WD-004', 'WD-011', 'WD-012', 'WD-110'],
    targets: (['codex', 'claude-code', 'dsh'] as const).map(agent => ({ agent, support: 'partial', limitation: '已有适配接线；版本兼容与源码统计不能替代当前原生验收。' })) },
  { id: 'reading', title: '历史、Diff 与成果阅读', support: 'partial', reason: '已有分页、虚拟列表与文件身份；锚点、动态高度和预览主路径分别验收。',
    sourceRefs: ['packages/web/src/components/Timeline.tsx', 'packages/web/src/components/DiffPreview.tsx'], taskRefs: ['WD-101', 'WD-103', 'WD-105'],
    targets: (['codex', 'claude-code', 'dsh'] as const).map(agent => ({ agent, support: 'partial', limitation: '共享阅读界面；需要当前构建的浏览器证据。' })) },
  { id: 'configuration', title: 'AI 配置管理', support: 'partial', reason: '已有 Provider 与受管扩展接线；统一变更服务及可信管理写入尚未交付。',
    sourceRefs: ['packages/server/src/providers.ts', 'packages/server/src/platform-extensions.ts'], taskRefs: ['WD-201', 'WD-202', 'WD-205', 'WD-206', 'WD-207', 'WD-509'],
    targets: [
      { agent: 'codex', support: 'partial', limitation: '受管额外根与 Provider 接续受版本门控；未验证身份时不开放管理写入。' },
      { agent: 'claude-code', support: 'partial', limitation: '受管插件与 query 恢复受 SDK/CLI 组合约束；未验证身份时不开放管理写入。' },
      { agent: 'dsh', support: 'partial', limitation: 'Host 原生配置与 selectModel 接线；共享 MCP token 不证明会话身份，Host/profile 投放待验证。' },
    ] },
  { id: 'tasks', title: '跨 Harness 任务协作', support: 'planned', reason: '原生计划与子 Agent 投影已存在；平台 Task/Attempt、租约与合并队列仍待实现。开发协调工具不计入产品支持。',
    sourceRefs: [], taskRefs: ['WD-301', 'WD-302', 'WD-303', 'WD-304', 'WD-305', 'WD-306', 'WD-307'],
    targets: (['codex', 'claude-code', 'dsh'] as const).map(agent => ({ agent, support: 'planned', limitation: '平台任务服务尚未交付；原生 todo 不等于平台 Task。' })) },
  { id: 'scheduling', title: '持久定时执行', support: 'planned', reason: '跨 Harness 调度服务尚未交付；DSH 原生日程与 Codex Watchdog 不证明平台调度完成。',
    sourceRefs: [], taskRefs: ['WD-401', 'WD-402', 'WD-403', 'WD-404', 'WD-405', 'WD-406', 'WD-407'],
    targets: [
      { agent: 'codex', support: 'planned', limitation: 'Watchdog 是故障恢复，不是持久日程。' },
      { agent: 'claude-code', support: 'planned', limitation: '待平台派发、恢复与原生验收。' },
      { agent: 'dsh', support: 'planned', limitation: '已有原生 schedule 接线，由原 Host 调度；跨 Harness 平台调度仍待实现。' },
    ] },
];

/** Source wiring only. These references are neither acceptance nor live-runtime evidence.
 * An absent method is unmapped, not a claim that the native API is unsupported.
 * Keep method names exact: broad inventory groups can include unimplemented siblings. */
const implementations: Record<AgentId, Map<string, string[]>> = {
  codex: new Map(), 'claude-code': new Map(), dsh: new Map(),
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

export function capabilityMethodImplementation(agent: AgentId, method: string) {
  const sourceRefs = implementations[agent].get(method) ?? [];
  return { method, structuredImplemented: sourceRefs.length > 0, sourceRefs };
}
