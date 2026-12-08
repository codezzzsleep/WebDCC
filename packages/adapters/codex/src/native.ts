import { Ajv } from 'ajv';
import { nativeRequest } from './controls.js';
import { resolve } from 'node:path';
import { NativeRpcResponseError, type JsonRpcStdio } from './rpc.js';
import type { CodexChildStopTarget, NativeForkSession } from '@webdcc/protocol';
import type { ThreadMetadataGitInfoUpdateParams } from './schema/v2/ThreadMetadataGitInfoUpdateParams.js';

export type CodexNativeAction =
  | ({ type: 'codex-child-stop' } & CodexChildStopTarget)
  | { type: 'goal-set'; objective: string; tokenBudget?: number }
  | { type: 'goal-pause' | 'goal-resume' | 'goal-clear' | 'compact' | 'archive' | 'unarchive' | 'refresh-skills' }
  | { type: 'metadata-update'; gitInfo: ThreadMetadataGitInfoUpdateParams | null }
  | { type: 'rename'; title: string }
  | { type: 'revert'; beforeTurnId: string }
  | { type: 'section-move'; destination: { sectionId: string | null; beforeThreadId?: string } }
  | { type: 'fork'; lastTurnId?: string }
  | { type: 'review'; target: { type: 'uncommittedChanges' } | { type: 'baseBranch'; branch: string } | { type: 'commit'; sha: string; title: string | null } };

const string = { type: 'string', minLength: 1, maxLength: 16_384 };
const variants = [
  { types: ['codex-child-stop'], properties: { rootThreadId: string, parentThreadId: string, childId: string, turnId: string, rootTurnId: string }, required: ['rootThreadId', 'parentThreadId', 'childId', 'turnId'] },
  { types: ['revert'], properties: { beforeTurnId: { ...string, title: '从此原生轮次之前回退' } }, required: ['beforeTurnId'] },
  { types: ['section-move'], properties: { destination: { title: '原生分组与顺序', oneOf: [
    { type: 'object', properties: { sectionId: { type: 'null' } }, required: ['sectionId'], additionalProperties: false },
    { type: 'object', properties: { sectionId: string, beforeThreadId: string }, required: ['sectionId'], additionalProperties: false },
  ] } }, required: ['destination'] },
  { types: ['metadata-update'], properties: { gitInfo: { title: '会话 Git 元数据', type: ['object', 'null'], minProperties: 1,
    properties: { sha: { type: ['string', 'null'], minLength: 1, maxLength: 16_384 }, branch: { type: ['string', 'null'], minLength: 1, maxLength: 16_384 }, originUrl: { type: ['string', 'null'], minLength: 1, maxLength: 16_384 } }, additionalProperties: false } }, required: ['gitInfo'] },
  { types: ['goal-set'], properties: { objective: string, tokenBudget: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, required: ['objective'] },
  { types: ['goal-pause', 'goal-resume', 'goal-clear', 'compact', 'archive', 'unarchive', 'refresh-skills'], properties: {}, required: [] },
  { types: ['rename'], properties: { title: { ...string, maxLength: 200 } }, required: ['title'] },
  { types: ['fork'], properties: { lastTurnId: string }, required: [] },
  { types: ['review'], properties: { target: { oneOf: [
    { type: 'object', properties: { type: { const: 'uncommittedChanges' } }, required: ['type'], additionalProperties: false },
    { type: 'object', properties: { type: { const: 'baseBranch' }, branch: string }, required: ['type', 'branch'], additionalProperties: false },
    { type: 'object', properties: { type: { const: 'commit' }, sha: { type: 'string', pattern: '^[a-fA-F0-9]{7,64}$' }, title: { type: ['string', 'null'], maxLength: 200 } }, required: ['type', 'sha', 'title'], additionalProperties: false },
  ] } }, required: ['target'] },
];
const schemas = variants.flatMap(variant => variant.types.map(type => ({ type: 'object', properties: { type: { const: type }, ...variant.properties }, required: ['type', ...variant.required], additionalProperties: false })));
const ajv = new Ajv({ strict: false, allErrors: true, allowUnionTypes: true });
const validate = ajv.compile({ oneOf: schemas });
export function parseCodexNativeAction(value: unknown): CodexNativeAction {
  if (!validate(value)) throw Object.assign(new Error('原生控制参数无效或操作不受支持'), { statusCode: 400, code: 'native-control-rejected' });
  return value as CodexNativeAction;
}

const labels: Record<CodexNativeAction['type'], string> = {
  'codex-child-stop': '停止子任务当前轮次',
  'goal-set': '设置原生目标', 'goal-pause': '暂停原生目标', 'goal-resume': '恢复原生目标', 'goal-clear': '清除原生目标',
  revert: '回退原生对话历史', 'section-move': '移动原生会话分组', 'metadata-update': '修改会话 Git 元数据', rename: '修改原生标题', fork: '分叉原生会话', compact: '压缩原生上下文', archive: '归档原生会话', unarchive: '恢复原生归档',
  review: '启动原生 Review', 'refresh-skills': '重新读取原生 Skills',
};
export const codexNativeActions = schemas.map(schema => ({ type: schema.properties.type.const, label: labels[schema.properties.type.const as CodexNativeAction['type']],
  supported: true, scope: 'session', requiresIdle: ['compact', 'archive', 'unarchive', 'fork', 'review', 'revert', 'section-move', 'metadata-update'].includes(schema.properties.type.const), schema }));

export async function codexNativeState(rpc: JsonRpcStdio, nativeId: string, current: () => void) {
  const [thread, goal] = await Promise.all([
    nativeRequest(rpc, 'thread/read', { threadId: nativeId, includeTurns: false }),
    nativeRequest(rpc, 'thread/goal/get', { threadId: nativeId }),
  ]);
  current();
  if (thread.thread.id !== nativeId || goal.goal !== null && goal.goal.threadId !== nativeId) throw Object.assign(new Error('原生状态返回了不同会话'), { statusCode: 409 });
  return { nativeId, thread: thread.thread, goal: goal.goal };
}

export async function codexNativeCatalog(rpc: JsonRpcStdio, nativeId: string, cwd: string, current: () => void) {
  // Read-only discovery errors do not turn unknown account/rate limits into 0.
  const results = await Promise.allSettled([
    nativeRequest(rpc, 'model/list', { includeHidden: false, limit: 100 }),
    nativeRequest(rpc, 'mcpServerStatus/list', { threadId: nativeId, limit: 100 }),
    nativeRequest(rpc, 'skills/list', { cwds: [cwd], forceReload: false }),
    nativeRequest(rpc, 'account/read', { refreshToken: false }),
    nativeRequest(rpc, 'account/rateLimits/read', {}),
    nativeRequest(rpc, 'thread/turns/list', { threadId: nativeId, limit: 100, sortDirection: 'desc', itemsView: 'summary' }),
    nativeRequest(rpc, 'thread/list', { cwd, limit: 100, useStateDbOnly: true }),
    nativeRequest(rpc, 'hooks/list', { threadId: nativeId }),
  ]);
  current();
  const names = ['models', 'mcp', 'skills', 'account', 'rateLimits', 'revertTurns', 'sectionThreads', 'hooks'];
  return { actions: codexNativeActions, ...Object.fromEntries(results.map((result, index) => [names[index]!,
    result.status === 'fulfilled' ? { available: true, value: result.value } : { available: false, reason: '原生读取失败或当前账号不可用' }])),
    unsupported: { plugins: '原生插件接口仍在开发中；请使用原生 CLI', realtime: '锁定基线没有验证的启动接口',
      login: '账号只读状态；交互登录使用原生 CLI', queue: '锁定公开协议仅提供 thread/queue/changed 通知，未提供队列内容读取或编辑接口；Web 队列保持独立' } };
}

export async function executeCodexNativeControl(rpc: JsonRpcStdio, nativeId: string, cwd: string, action: CodexNativeAction, current: () => void = () => undefined): Promise<unknown> {
  switch (action.type) {
    case 'codex-child-stop': {
      current();
      const { type: _type, ...target } = action;
      await nativeRequest(rpc, 'turn/interrupt', { threadId: target.childId, turnId: target.turnId });
      return { id: target.childId, codexChild: target, callReturnedAt: new Date().toISOString(), confirmed: false };
    }
    case 'revert': current(); return nativeRequest(rpc, 'thread/revert', { threadId: nativeId, beforeTurnId: action.beforeTurnId });
    case 'section-move': {
      current();
      if (action.destination.sectionId !== null) {
        const page = await nativeRequest(rpc, 'thread/list', { cwd, limit: 100, useStateDbOnly: true }); current();
        if (!page.data.some(thread => thread.section?.id === action.destination.sectionId)
          || action.destination.beforeThreadId !== undefined && (action.destination.beforeThreadId === nativeId
            || !page.data.some(thread => thread.id === action.destination.beforeThreadId && thread.section?.id === action.destination.sectionId))) {
          throw Object.assign(new Error('分组或排序目标不在当前原生目录页，请刷新'), { code: 'native-control-rejected', statusCode: 409 });
        }
      }
      await nativeRequest(rpc, 'thread/section/move', { threadId: nativeId, ...action.destination });
      const result = await nativeRequest(rpc, 'thread/read', { threadId: nativeId, includeTurns: false });
      if (result.thread.id !== nativeId || (result.thread.section?.id ?? null) !== action.destination.sectionId) throw Object.assign(new Error('原生分组回读未匹配目标，结果待核对'), { code: 'uncertain' });
      return { nativeId, section: result.thread.section, source: 'thread/read' };
    }
    case 'goal-set': return nativeRequest(rpc, 'thread/goal/set', { threadId: nativeId, origin: 'user', objective: action.objective, ...(action.tokenBudget === undefined ? {} : { tokenBudget: action.tokenBudget }) });
    case 'goal-pause': case 'goal-resume': return nativeRequest(rpc, 'thread/goal/set', { threadId: nativeId, origin: 'user', status: action.type === 'goal-pause' ? 'paused' : 'active' });
    case 'goal-clear': return nativeRequest(rpc, 'thread/goal/clear', { threadId: nativeId, origin: 'user' });
    case 'metadata-update': {
      current();
      const updated = await nativeRequest(rpc, 'thread/metadata/update', { threadId: nativeId, gitInfo: action.gitInfo });
      current();
      if (updated.thread.id !== nativeId) throw Object.assign(new Error('原生元数据返回了不同会话，结果需核对'), { code: 'uncertain' });
      const observed = await nativeRequest(rpc, 'thread/read', { threadId: nativeId, includeTurns: false });
      current();
      if (observed.thread.id !== nativeId) throw Object.assign(new Error('原生元数据回读了不同会话，结果需核对'), { code: 'uncertain' });
      return { nativeId, gitInfo: observed.thread.gitInfo, source: 'thread/read' };
    }
    case 'rename': return nativeRequest(rpc, 'thread/name/set', { threadId: nativeId, name: action.title });
    case 'archive': return nativeRequest(rpc, 'thread/archive', { threadId: nativeId });
    case 'unarchive': return nativeRequest(rpc, 'thread/unarchive', { threadId: nativeId });
    case 'fork': {
      let result;
      try {
        result = await nativeRequest(rpc, 'thread/fork', { threadId: nativeId, ...(action.lastTurnId === undefined ? {} : { lastTurnId: action.lastTurnId }), excludeTurns: true });
      } catch (failure) {
        // Reviewed official 0.172 source rejects missing persisted history
        // before creating a child. Do not infer safety from arbitrary text,
        // unfamiliar native versions/data, or a later child release failure.
        if (failure instanceof NativeRpcResponseError && rpc.nativeVersion === '0.172.0'
          && failure.nativeVersion === rpc.nativeVersion && failure.method === 'thread/fork'
          && failure.response.code === -32600 && failure.response.message === `no rollout found for thread id ${nativeId}`
          && Object.keys(failure.response).every(key => key === 'code' || key === 'message')) {
          throw Object.assign(failure, { statusCode: 409, code: 'native-control-rejected-no-effect' });
        }
        throw failure;
      }
      if (result.thread.id === nativeId || resolve(result.thread.cwd) !== resolve(cwd)) throw new Error('Native fork returned an unconfirmed source identity or directory');
      await releaseCodexFork(rpc, result.thread.id);
      const nativeFork: NativeForkSession = { sourceNativeId: nativeId, nativeId: result.thread.id, cwd: result.thread.cwd,
        model: result.model, reasoningEffort: result.reasoningEffort, accessMode: 'inherit', ...(result.thread.name == null ? {} : { title: result.thread.name }) };
      return { ...result, nativeFork };
    }
    case 'compact': await nativeRequest(rpc, 'thread/compact/start', { threadId: nativeId }); return { submitted: true, confirmed: false, note: '等待原生压缩终态通知' };
    case 'review': {
      let thread;
      try { thread = (await nativeRequest(rpc, 'thread/read', { threadId: nativeId, includeTurns: false })).thread; }
      catch (cause) { throw Object.assign(new Error('原生 Review 工作目录读取失败，Review 未提交', { cause }), { statusCode: 409, code: 'native-control-rejected' }); }
      current();
      if (thread.id !== nativeId || resolve(thread.cwd) !== resolve(cwd)) throw Object.assign(
        new Error('原生 Review 会话或工作目录与当前工作区不一致，Review 未提交'), { statusCode: 409, code: 'native-control-rejected' });
      return nativeRequest(rpc, 'review/start', { threadId: nativeId, delivery: 'inline', target: action.target });
    }
    case 'refresh-skills': return nativeRequest(rpc, 'skills/list', { cwds: [cwd], forceReload: true });
  }
}

/** Fork loads a writer in the source app-server. Release only that new child
 * before the browser resumes it independently; an unsubscribe ACK alone is
 * not terminal evidence while native shutdown is still in progress. */
export async function releaseCodexFork(rpc: JsonRpcStdio, nativeId: string): Promise<void> {
  let closed!: () => void;
  const completion = new Promise<void>(resolve => { closed = resolve; });
  const unsubscribe = rpc.onNotification(frame => {
    if (frame['method'] === 'thread/closed' && (frame['params'] as { threadId?: string } | undefined)?.threadId === nativeId) closed();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await nativeRequest(rpc, 'thread/unsubscribe', { threadId: nativeId });
    if (result.status === 'notLoaded') return;
    await Promise.race([completion, new Promise<never>((_resolve, reject) => {
      // Native idle eviction defaults to 60 seconds. Respect its configured
      // lifecycle instead of changing native retention to satisfy a check.
      timer = setTimeout(() => reject(new Error('Native fork writer release is unconfirmed; do not repeat the fork')), 90_000);
    })]);
  } finally { unsubscribe(); if (timer !== undefined) clearTimeout(timer); }
}
