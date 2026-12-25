import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import type {
  AdapterEvent,
  NativeSessionDirectory,
  NativeSessionPreview,
  AgentAdapter,
  ApprovalDecision,
  AccessModeOption,
  CreateOpts,
  EventData,
  EventKind,
  LaunchSpec,
  ModelOption,
  ProbeResult,
  UserInput,
  TraceSink,
  TraceFrame,
  AnswerSubmission,
  SlashCommand,
  SlashCommandPreview,
  ClaudeOutputOrigin,
  ClaudeTaskRuntime,
  ClaudeQueryConfiguration,
  ClaudeQueryOptions,
  NativeForkSession,
} from '@webdcc/protocol';
import {
  query,
  type CanUseTool,
  type EffortLevel,
  type Options,
  type PermissionResult,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type ElicitationRequest,
  type ElicitationResult,
  type UserDialogRequest,
  type UserDialogResult,
} from '@anthropic-ai/claude-agent-sdk';
import { buildFileChanges, canStopClaudeTask, claudeBlockOrigin, claudeOutputOrigin, claudeResultOutput, elicitationUrl, schemaHasSecrets, isValidEventData, isClaudeQueryConfiguration, traceFrame, normalizeQuestionAnswer, nativeAccessMode } from '@webdcc/protocol';

import { ClaudeContentReducer } from './content.js';
import { encodeClaudeInput, type ClaudeUserContent } from './input.js';
import { claudeSystemEvent } from './system.js';
import { managedClaudeProcess } from './managed-process.js';
import type { ClaudeStdioCaptureState } from './stdio-capture.js';
import { ClaudeNativeHistory, claudeNativeActionCatalog, claudeThinkingMode, elicitationResult, nativeError, nativeValidationError, parseClaudeNativeAction, record, type ClaudeNativeOptions } from './native.js';
import { ClaudeNativeState } from './native-state.js';
import { claudeSlashCommands } from './slash.js';
import { permissionProposal, permissionSuggestions, type ClaudePermissionOptions } from './permission-proposal.js';
import { taskStopAffordance } from './task-stop-affordance.js';
import { claudeOperationalEvent } from '@webdcc/protocol';

export const PINNED_SDK_VERSION = '0.3.335';
export const PINNED_CLI_VERSION = '2.1.335';
const SUPPORTED_CLAUDE_PAIRS = new Map([['0.3.322', '2.1.322'], [PINNED_SDK_VERSION, PINNED_CLI_VERSION]]);
function supportedClaudeCli(version: string | undefined): version is string {
  return version !== undefined && [...SUPPORTED_CLAUDE_PAIRS.values()].includes(version);
}

export interface ClaudeAdapterOptions {
  env?: Record<string, string>;
  model?: string;
  traceSink?: TraceSink;
  catalogOptions?: (providerId: string | null) => Promise<CreateOpts>;
  /** Trusted host renderers, registered only for dialog kinds with a verified native payload/result contract. */
  dialogSpecs?: Record<string, { validateRequest: (payload: Record<string, unknown>) => void; validateResult: (result: unknown) => void }>;
}

const requireFromAdapter = createRequire(import.meta.url);

/**
 * Resolve Claude Code's platform package explicitly. The Agent SDK normally
 * does this itself through an optional dependency, but a production release
 * is copied out of pnpm's virtual store and can lose the package lookup path
 * even when the native binary is present. Passing the concrete executable
 * path keeps startup independent of that package-manager layout.
 */
export function resolveNativeCli(): string | undefined {
  const platform = process.platform;
  const arch = process.arch;
  const executable = platform === 'win32' ? 'claude.exe' : 'claude';
  let packageNames: string[];
  if (platform === 'linux') {
    let musl = false;
    try {
      const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
      musl = report?.header?.glibcVersionRuntime === undefined;
    } catch {
      // If runtime detection is unavailable, prefer the glibc package.
    }
    const glibc = `@anthropic-ai/claude-agent-sdk-linux-${arch}`;
    const alpine = `${glibc}-musl`;
    packageNames = musl ? [alpine, glibc] : [glibc, alpine];
  } else {
    packageNames = [`@anthropic-ai/claude-agent-sdk-${platform}-${arch}`];
  }

  let sdkRoot: string | undefined;
  try {
    sdkRoot = dirname(requireFromAdapter.resolve('@anthropic-ai/claude-agent-sdk'));
  } catch {
    return undefined;
  }
  for (const packageName of packageNames) {
    try {
      const resolved = requireFromAdapter.resolve(`${packageName}/${executable}`, { paths: [sdkRoot] });
      if (existsSync(resolved)) return resolved;
    } catch {
      // Try the materialized sibling path below. This also handles releases
      // whose package.json has no `main` or `exports` entry.
    }
    const packageShortName = packageName.slice('@anthropic-ai/'.length);
    const fallback = join(sdkRoot, 'node_modules', '@anthropic-ai', packageShortName, executable);
    if (existsSync(fallback)) return fallback;
  }
  return undefined;
}

const ACCESS_MODES = [
  { id: 'default', label: '默认（每次询问）' },
  { id: 'acceptEdits', label: '自动接受编辑' },
  { id: 'plan', label: '计划模式' },
  { id: 'dontAsk', label: '不询问' },
  { id: 'auto', label: '自动' },
  { id: 'bypassPermissions', label: '跳过权限' },
];

/** Claude Code 的 effort 是 SDK 的原生参数；它没有 Codex 的 minimal/off 档位。 */
const CLAUDE_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh', 'max']);

function toClaudeEffort(value: string): EffortLevel {
  if (CLAUDE_EFFORTS.has(value as EffortLevel)) return value as EffortLevel;
  throw Object.assign(new Error(`claude-code: 不支持的思考强度 ${value}`), { statusCode: 400 });
}

interface InputQueue {
  push: (text: string, images?: { media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }[], uuid?: string, preparedContent?: ClaudeUserContent) => void;
  end: () => void;
  iterable: AsyncIterable<SDKUserMessage>;
}

function createInputQueue(): InputQueue {
  const queue: SDKUserMessage[] = [];
  let done = false;
  let wake: (() => void) | null = null;
  const iterable: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (done) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
  return {
    iterable,
    push(text: string, images?: { media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }[], uuid?: string, preparedContent?: ClaudeUserContent) {
      const content = preparedContent ?? (
        images === undefined || images.length === 0
          ? text
          : [
              ...images.map((image) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: image.media_type, data: image.data } })),
              { type: 'text' as const, text },
            ]);
      if (uuid !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) throw nativeError('Claude nativeRequestId 必须为 UUID');
      const message: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(uuid === undefined ? {} : { uuid: uuid as SDKUserMessage['uuid'] }) };
      queue.push(message);
      wake?.();
      wake = null;
    },
    end() {
      done = true;
      wake?.();
      wake = null;
    },
  };
}

function userMessage(text: string): SDKUserMessage {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

interface PendingInteraction {
  kind: 'approval' | 'question';
  toolName: string;
  input: Record<string, unknown>;
  answers?: Record<string, unknown>;
  group?: QuestionGroup;
  approvalOptionIds?: string[];
  resolve: (decision: { approved: boolean; optionId: string; answers?: Record<string, unknown>; annotations?: Record<string, unknown> }) => void;
}

interface QuestionGroup {
  id: string;
  items: EventData['question'][];
  toolUseID: string;
  generation: number;
  nativeSessionId?: string;
  userMessageId?: string;
  parentToolUseId?: string | null;
  agentId?: string;
  submitted: boolean;
  cancelled?: boolean;
}

// requestId identifies the native control envelope; toolUseID only identifies
// the tool whose permission can be requested more than once. Old recordings
// predate requestId and retain their original tool-based projection identity.
type PermissionIdentityOptions = Pick<Parameters<CanUseTool>[2], 'signal'> & Partial<Pick<Parameters<CanUseTool>[2], 'toolUseID' | 'requestId' | 'agentID'>>;

interface SessionRuntime {
  instanceId: string;
  generation: number;
  permissionRequestIds: Set<string>;
  conversationId?: string;
  resetUuids?: Set<string>;
  stdio: ClaudeStdioCaptureState;
  nativeOptions: ClaudeNativeOptions;
  configuration?: ClaudeQueryConfiguration;
  startupAccepted?: boolean;
  restoredFromQueryId?: string;
  state: ClaudeNativeState;
  capabilities: string[];
  nativePending: Map<string, NativePending>;
  dialogRefusals?: Map<string, { requestId: string; payload: UserDialogRequest; status: 'unsupported' | 'invalid' }>;
  questionGroups: Map<string, QuestionGroup>;
  questionsByTool: Map<string, Set<QuestionGroup>>;
  currentUserMessageId?: string;
  envelopeId?: number;
  turnActive: boolean;
  backgroundTasks: Map<string, string | undefined>;
  hasBackgroundSnapshot: boolean;
  taskStopAffordance: boolean;
  nativeId: string;
  /** 当前 query 使用的模型；setModel 会立即更新 SDK query 和此缓存。 */
  model?: string;
  /** 创建/恢复 query 时使用的完整启动参数；换模型时用于无损重连。 */
  launchOpts: CreateOpts;
  input: InputQueue;
  q: Query;
  pump: Promise<void>;
  closePromise?: Promise<void>;
  closeFailed?: boolean;
  retiring?: boolean;
  turnStartedAt: number;
  /** 累计 Claude 模型生成片段，排除工具执行和审批等待。 */
  generationStartedAt: number | null;
  generationMs: number;
  pending: Map<string, PendingInteraction>;
  toolItems: ClaudeToolIndex;
  outputOrigins: Map<string, ClaudeOutputOrigin>;
  /** init 消息里的斜杠命令（F8） */
  slashCommands: string[];
  terminalSlashCommands: string[];
  content: ClaudeContentReducer;
  ready: Promise<void>;
  frameSeq: number;
}
interface ClaudeToolItem {
  itemKey: string;
  toolId: string;
  nativeSessionId: string;
  parentToolUseId: string | null;
  agentId?: string;
  userMessageId?: string;
  kind: EventKind;
  data: EventData[EventKind];
  name: string;
  input: Record<string, unknown>;
}

// SDK user frames may omit session_id. Keeping each component of the composite
// key indexed lets us require a unique session in that case without a scan.
class ClaudeToolIndex {
  private readonly calls = new Map<string, Map<string | null, Map<string, ClaudeToolItem[]>>>();

  add(item: ClaudeToolItem): void {
    const actors = this.calls.get(item.toolId) ?? new Map<string | null, Map<string, ClaudeToolItem[]>>();
    const sessions = actors.get(item.parentToolUseId) ?? new Map<string, ClaudeToolItem[]>();
    const items = sessions.get(item.nativeSessionId) ?? [];
    items.push(item);
    sessions.set(item.nativeSessionId, items);
    actors.set(item.parentToolUseId, sessions);
    this.calls.set(item.toolId, actors);
  }

  questionOrigin(toolId: string, agentId?: string): ClaudeToolItem | undefined {
    const actors = this.calls.get(toolId);
    if (!actors) return;
    const sessions = actors.size === 1 ? actors.values().next().value : agentId === undefined ? actors.get(null) : undefined;
    const items = sessions?.size === 1 ? sessions.values().next().value : undefined;
    const item = items?.length === 1 ? items[0] : undefined;
    if (item?.name !== 'AskUserQuestion') return;
    if (agentId !== undefined && (item.parentToolUseId === null || item.agentId !== undefined && item.agentId !== agentId)) return;
    return item;
  }

  take(toolId: string, parent: string | null, sessionId?: string): ClaudeToolItem | 'unmatched' | 'ambiguous' {
    const actors = this.calls.get(toolId);
    const sessions = actors?.get(parent);
    if (!actors || !sessions) return 'unmatched';
    if (sessionId === undefined && sessions.size !== 1) return 'ambiguous';
    const items = sessionId === undefined ? sessions.values().next().value : sessions.get(sessionId);
    if (!items) return 'unmatched';
    if (items.length !== 1) return 'ambiguous';
    const item = items[0]!;
    sessions.delete(item.nativeSessionId);
    if (sessions.size === 0) actors.delete(parent);
    if (actors.size === 0) this.calls.delete(toolId);
    return item;
  }
}
interface NativePending {
  kind: 'elicitation' | 'dialog';
  requestId: string;
  payload: ElicitationRequest | UserDialogRequest;
  status: 'pending' | 'submitted' | 'cancelled';
  promise: Promise<ElicitationResult | UserDialogResult>;
  resolve: (result: ElicitationResult | UserDialogResult) => void;
}

/** 工具名 → 我方 kind（SPEC 6.3） */
export function toolKind(name: string): EventKind {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return 'command';
    case 'Read':
    case 'Glob':
    case 'Grep':
      return 'file.read';
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'file.change';
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
      // 任务工具本身显示为普通工具步骤，同时更新任务面板（F19）
      return 'tool.call';
    case 'ToolSearch':
      return 'tool.call';
    case 'AskUserQuestion':
      return 'question';
    default:
      return 'tool.call';
  }
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude-code' as const;
  private readonly listeners: ((sessionId: string, event: AdapterEvent) => void)[] = [];
  private readonly sessions = new Map<string, SessionRuntime>();
  private readonly options: ClaudeAdapterOptions;
  private readonly generations = new Map<string, number>();
  private readonly closeRevisions = new Map<string, number>();
  readonly nativeHistory: ClaudeNativeHistory;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.options = options;
    this.nativeHistory = new ClaudeNativeHistory(options.env);
  }

  /** Replay executes the same SDK and permission handlers without a query. */
  static replay(sessionId = 'replay', queryContext?: { queryId: string; generation: number }): { feed: (frame: TraceFrame) => AdapterEvent[]; adapter: ClaudeAdapter; decisions: PermissionResult[] } {
    const adapter = new ClaudeAdapter();
    const decisions: PermissionResult[] = [];
    const newRuntime = (context?: { queryId: string; generation: number }): SessionRuntime => ({
      instanceId: context?.queryId ?? `replay:${sessionId}`,
      generation: context?.generation ?? 1, permissionRequestIds: new Set(),
      stdio: { enabled: false, failed: false },
      nativeOptions: {}, state: new ClaudeNativeState(), capabilities: [], nativePending: new Map(), questionGroups: new Map(), questionsByTool: new Map(),
      nativeId: '', launchOpts: { sessionId, cwd: '.', providerId: null }, input: createInputQueue(), q: undefined as unknown as Query,
      pump: Promise.resolve(), turnActive: false, backgroundTasks: new Map(), hasBackgroundSnapshot: false, taskStopAffordance: false, turnStartedAt: 0, generationStartedAt: null, generationMs: 0,
      pending: new Map(), toolItems: new ClaudeToolIndex(), outputOrigins: new Map(),
      slashCommands: [], terminalSlashCommands: [], content: new ClaudeContentReducer(context?.generation ?? 1), ready: Promise.resolve(), frameSeq: 0,
    });
    let runtime = newRuntime(queryContext);
    adapter.sessions.set(sessionId, runtime);
    runtime.state.taskProjection.runtime({ id: runtime.instanceId, state: 'started' });
    let events: AdapterEvent[] = [];
    adapter.onEvent((_id, event) => events.push(event));
    return { adapter, decisions, feed(frame) {
      events = []; adapter.replayTime = frame.t; runtime.frameSeq = frame.i;
      const raw = frame.frame as Record<string, unknown>;
      if (frame.dir === 'in' && frame.ch === 'claude-query-runtime') {
        if (typeof raw['queryId'] !== 'string' || raw['queryId'] === '' || !Number.isSafeInteger(raw['generation']) || Number(raw['generation']) < 1) throw new Error('Invalid Claude replay query context');
        if (runtime.instanceId !== raw['queryId']) {
          if (Number(raw['generation']) <= runtime.generation) throw new Error('Claude replay query generation did not advance');
          for (const group of [...runtime.questionGroups.values()]) {
            adapter.settleQuestionGroup(sessionId, runtime, group, 'skipped', raw, 'outcome-unknown');
          }
          runtime = newRuntime({ queryId: raw['queryId'], generation: Number(raw['generation']) });
          adapter.sessions.set(sessionId, runtime);
          runtime.state.taskProjection.runtime({ id: runtime.instanceId, state: 'started' });
        } else if (runtime.generation !== raw['generation']) throw new Error('Conflicting Claude replay query generation');
      } else if (frame.dir === 'out' && frame.ch === 'sdk-input' && !runtime.turnActive) {
        runtime.currentUserMessageId = typeof raw['uuid'] === 'string' ? raw['uuid'] : undefined;
        runtime.turnActive = true;
      } else if (frame.dir === 'in' && frame.ch === 'sdk') adapter.onSdkMessage(sessionId, raw as unknown as SDKMessage);
      else if (frame.dir === 'in' && frame.ch === 'canUseTool') {
        if (Number.isSafeInteger(raw['queryGeneration']) && Number(raw['queryGeneration']) > 0) runtime.generation = Number(raw['queryGeneration']);
        void adapter.handleCanUseTool(sessionId, String(raw['toolName'] ?? raw['tool'] ?? ''), (raw['input'] ?? {}) as Record<string, unknown>, {
          signal: new AbortController().signal, toolUseID: typeof raw['toolUseID'] === 'string' ? raw['toolUseID'] : undefined, requestId: typeof raw['requestId'] === 'string' ? raw['requestId'] : undefined,
          agentID: typeof raw['agentID'] === 'string' ? raw['agentID'] : undefined,
          suggestions: permissionSuggestions(raw['suggestions']),
          suppressAlwaysAllowRule: typeof raw['suppressAlwaysAllowRule'] === 'boolean' ? raw['suppressAlwaysAllowRule'] : undefined,
          defaultToNo: typeof raw['defaultToNo'] === 'boolean' ? raw['defaultToNo'] : undefined,
        }).then(result => decisions.push(result));
      }
      return events.length > 0 ? [...events] : [{ type: 'item.complete', itemKey: `transport-${frame.ch}-${frame.i}`, kind: 'internal', data: { nativeType: frame.ch }, native: frame.frame }];
    } };
  }

  private replayTime?: number;
  private now(): number { return this.replayTime ?? Date.now(); }

  onEvent(cb: (sessionId: string, event: AdapterEvent) => void): void {
    this.listeners.push(cb);
  }

  private emitTaskRuntime(sessionId: string, runtime: SessionRuntime, state: ClaudeTaskRuntime['state']): void {
    const signal = { id: runtime.instanceId, state };
    runtime.state.taskProjection.runtime(signal);
    this.emit(sessionId, { type: 'item.complete', itemKey: `claude-runtime:${signal.id}:${state}`, kind: 'internal',
      data: { nativeType: 'claude-query-runtime', claudeTaskRuntime: signal, claudeQueryGeneration: runtime.generation }, scope: 'session' });
  }

  bindRuntime(sessionId: string, identity: NonNullable<CreateOpts['runtime']>): void {
    const runtime = this.sessions.get(sessionId);
    if (runtime !== undefined) runtime.launchOpts = { ...runtime.launchOpts, runtime: identity };
  }

  private emit(sessionId: string, event: AdapterEvent): void {
    if (event.type === 'permissions') {
      const runtime = this.sessions.get(sessionId);
      if (runtime) runtime.state.permissions = event.observation;
    }
    const current = this.sessions.get(sessionId);
    if (current !== undefined && (event.type === 'item.start' || event.type === 'item.complete')) {
      const block = claudeBlockOrigin(event);
      if (block !== undefined) event = { ...event, data: { ...record(event.data), claudeBlock: { ...block, queryId: current.instanceId } } } as Extract<AdapterEvent, { type: 'item.start' | 'item.complete' }>;
      const origin = claudeOutputOrigin({ data: event.data, native: event.native });
      const previous = current.outputOrigins.get(event.itemKey);
      if (origin !== undefined || previous !== undefined) {
        const source = { ...previous, ...origin } as ClaudeOutputOrigin;
        if (source.taskId === undefined) Object.assign(source, current.state.taskProjection.sourceForTool(source.nativeSessionId, source.parentToolUseId));
        current.outputOrigins.set(event.itemKey, source);
        event = { ...event, data: { ...record(event.data), claudeActor: source }, scope: 'session' } as AdapterEvent;
      }
    } else if (current !== undefined && (event.type === 'item.delta' || event.type === 'item.update') && current.outputOrigins.has(event.itemKey)) event = { ...event, scope: 'session' };
    const identity = current?.launchOpts.runtime;
    if (identity !== undefined) event = { ...event, runtime: identity };
    if (current?.envelopeId !== undefined) event = { ...event, nativeEnvelopeId: current.envelopeId };
    // 发送前校验：不合格的完成态事件降级为 unknown（F2）
    if (event.type === 'item.complete' && !isValidEventData(event.kind, event.data)) {
      const degraded: AdapterEvent = {
        type: 'item.complete',
        itemKey: event.itemKey,
        kind: 'unknown',
        data: { nativeType: event.kind },
        native: event.native ?? event.data,
        runtime: event.runtime,
        nativeEnvelopeId: event.nativeEnvelopeId,
      };
      for (const listener of this.listeners) listener(sessionId, degraded);
      return;
    }
    for (const listener of this.listeners) listener(sessionId, event);
  }

  private observeNative(runtime: SessionRuntime, opts: CreateOpts, frame: TraceFrame): boolean {
    if (runtime.stdio.failed) return false;
    const receipt = opts.nativeEvents?.record(frame);
    runtime.envelopeId = receipt?.envelopeId;
    traceFrame(this.options.traceSink ?? opts.traceSink, frame);
    return receipt?.accepted !== false;
  }

  async probe(): Promise<ProbeResult> {
    const cli = resolveNativeCli();
    if (cli === undefined) return { installed: false, pinnedVersion: PINNED_SDK_VERSION, auth: 'unknown', compatible: false, notes: ['Claude 原生可执行文件不存在'] };
    let version: string;
    try {
      version = await new Promise<string>((resolve, reject) => execFile(cli, ['--version'], { timeout: 5000, env: { ...process.env, ...this.options.env } }, (error, stdout) => error === null ? resolve(stdout.trim()) : reject(error)));
    } catch { return { installed: true, pinnedVersion: PINNED_SDK_VERSION, auth: 'unknown', compatible: false, notes: ['Claude 原生版本探测失败'] }; }
    let sdkVersion: string | undefined;
    try { sdkVersion = (JSON.parse(readFileSync(join(dirname(requireFromAdapter.resolve('@anthropic-ai/claude-agent-sdk')), 'package.json'), 'utf8')) as { version?: string }).version; } catch { /* Unknown SDK builds remain restricted. */ }
    const compatible = sdkVersion !== undefined && SUPPORTED_CLAUDE_PAIRS.get(sdkVersion) === version.split(/\s/)[0];
    return {
      installed: true,
      version: sdkVersion,
      pinnedVersion: PINNED_SDK_VERSION,
      auth: 'unknown',
      compatible,
      notes: [`Claude Agent SDK ${sdkVersion ?? 'unknown'} / CLI ${version}`],
    };
  }

  /** 斜杠命令目录：Claude 的 init 消息里就有（F8 / SL-01） */
  async slashCommands(sessionId: string): Promise<SlashCommand[]> {
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) return [];
    // The query is created before system/init arrives. Wait briefly so the
    // first slash-menu open observes the native command catalog instead of a
    // transient empty array.
    const commands = await runtime.q.supportedCommands();
    // Before its first user input the pinned CLI answers initialize but has
    // not emitted system/init, which owns terminal_slash_commands. Use the
    // terminal subset observed on 2.1.322 until the actual init replaces it.
    const terminalNames = runtime.slashCommands.length === 0 ? ['doctor', 'color', 'focus', 'reload-plugins'] : runtime.terminalSlashCommands;
    return claudeSlashCommands(commands, terminalNames);
  }

  async previewSlashCommands(cwd?: string): Promise<SlashCommandPreview> {
    const probe = await this.probe();
    if (probe.compatible !== true) throw nativeError('Claude SDK/CLI 版本未匹配，无法读取指令预览', 503);
    const base = await this.options.catalogOptions?.(null) ?? { sessionId: 'command-preview', cwd: process.cwd(), providerId: null };
    const input = createInputQueue();
    const options = this.buildOptions({ ...base, cwd: cwd ?? base.cwd }, async () => ({ behavior: 'deny', message: '指令预览不执行工具' }));
    const q = query({ prompt: input.iterable, options: { ...options, persistSession: false,
      settings: { ...record(options.settings), disableAllHooks: true } } });
    try { return { commands: claudeSlashCommands(await q.supportedCommands(), ['doctor', 'color', 'focus', 'reload-plugins']), complete: false,
      reason: '预览当前用户与项目配置的指令；会话建立后会重新读取实际目录。' }; }
    finally { input.end(); q.close(); }
  }

  async listModels(providerId: string | null = null): Promise<ModelOption[]> {
    const live = [...this.sessions.values()].find(runtime => runtime.launchOpts.providerId === providerId && runtime.state.transport === 'live');
    const map = (models: Awaited<ReturnType<Query['supportedModels']>>) => models.map(model => ({ id: model.value, label: model.displayName,
      description: model.description, ...(model.resolvedModel === undefined ? {} : { resolvedModel: model.resolvedModel }),
      ...(model.supportsFastMode === undefined ? {} : { supportsFastMode: model.supportsFastMode }),
      ...(model.supportsAdaptiveThinking === undefined ? {} : { supportsAdaptiveThinking: model.supportsAdaptiveThinking }),
      ...(model.supportedEffortLevels === undefined ? {} : { reasoningEfforts: model.supportedEffortLevels }), source: `Claude Query.supportedModels/${PINNED_CLI_VERSION}` }));
    if (live !== undefined) return map(await live.q.supportedModels());
    if (providerId !== null && this.options.catalogOptions === undefined) throw nativeError('需要 Provider 原生配置才能读取 Claude 模型目录', 503);
    const opts = await this.options.catalogOptions?.(providerId) ?? { sessionId: 'catalog-only', cwd: process.cwd(), providerId: null };
    const input = createInputQueue();
    const q = query({ prompt: input.iterable, options: this.buildOptions(opts, async () => ({ behavior: 'deny', message: '目录探测不执行工具' })) });
    try { return map(await q.supportedModels()); } finally { input.end(); q.close(); }
  }

  accessModes(): { id: string; label: string }[] {
    return ACCESS_MODES;
  }

  async listAccessModes(context: { cwd?: string; sessionId?: string } = {}): Promise<AccessModeOption[]> {
    const cwd = context.cwd ?? (context.sessionId === undefined ? undefined : this.sessions.get(context.sessionId)?.launchOpts.cwd) ?? process.cwd();
    const policy = await this.nativeHistory.permissionPolicy(cwd);
    return ACCESS_MODES.map(mode => {
      const denied = policy.machinePolicyIncomplete || mode.id === 'bypassPermissions' && policy.bypassDisabled || mode.id === 'auto' && policy.autoDisabled;
      return { ...mode, allowed: !denied, implemented: true, source: 'SDK.resolveSettings:workspace-preview', scope: 'query',
        reason: policy.machinePolicyIncomplete ? '原生机器策略未完整读取，显式切换暂不可用' : denied ? '当前工作区解析设置禁止此权限模式'
          : '工作区设置未报告此禁止项；仍由原生策略裁决，不表示当前会话已生效' };
    });
  }

  buildLaunchSpec(opts: CreateOpts): LaunchSpec {
    const providerEnv: Record<string, string> = {};
    const provider = opts.provider;
    if (provider !== null && provider !== undefined) {
      providerEnv['ANTHROPIC_BASE_URL'] = provider.endpoints?.['anthropic-messages'] ?? provider.baseUrl;
      providerEnv['ANTHROPIC_AUTH_TOKEN'] = provider.apiKey ?? '';
      providerEnv['ANTHROPIC_API_KEY'] = '';
      if (opts.model !== undefined) providerEnv['ANTHROPIC_MODEL'] = opts.model;
      if (provider.claudeSonnetModel !== undefined) providerEnv['ANTHROPIC_DEFAULT_SONNET_MODEL'] = provider.claudeSonnetModel;
    }
    if (opts.recordingEndpoint !== undefined) providerEnv['ANTHROPIC_BASE_URL'] = opts.recordingEndpoint.url;
    const nativeCli = resolveNativeCli();
    return {
      env: { ...(this.options.env ?? {}), ...providerEnv },
      sdkOptions: {
        cwd: opts.cwd,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        ...(opts.artifactExtension === undefined ? {} : { plugins: [{ type: 'local', path: opts.artifactExtension.root }] }),
        includePartialMessages: true,
        perTaskStopAffordance: taskStopAffordance(nativeCli, PINNED_SDK_VERSION),
        ...(nativeCli === undefined ? {} : { pathToClaudeCodeExecutable: nativeCli }),
        // settings.json 的 env 会覆盖 options.env；用 flag 级 settings 注入 Provider 才能生效（F16 实测）
        ...(Object.keys(providerEnv).length === 0 ? {} : { settings: { env: providerEnv } }),
        ...(opts.model === undefined ? {} : { model: opts.model }),
        ...(opts.reasoningEffort === undefined ? {} : { effort: toClaudeEffort(opts.reasoningEffort) }),
        ...(nativeAccessMode(opts.accessMode) === undefined ? {} : { permissionMode: nativeAccessMode(opts.accessMode) }),
        ...(opts.model === undefined && this.options.model !== undefined ? { model: this.options.model } : {}),
      },
    };
  }

  private buildOptions(opts: CreateOpts, canUseTool: CanUseTool, resume?: string, stdio: ClaudeStdioCaptureState = { enabled: opts.nativeEvents !== undefined, failed: false }): Options {
    const spec = this.buildLaunchSpec(opts);
    const base = spec.sdkOptions as Options;
    return {
      ...base,
      // SDK 要求：用 bypassPermissions 时必须显式声明允许跳过
      ...(base.permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      ...(resume === undefined ? {} : { resume }),
      canUseTool,
      ...(opts.onManagedProcess === undefined && opts.nativeEvents === undefined ? {} : { spawnClaudeCodeProcess: options => managedClaudeProcess(options,
        pid => opts.onManagedProcess?.(pid, resolve(options.cwd ?? opts.cwd, options.env['CLAUDE_CONFIG_DIR'] ?? resolve(options.env['HOME'] ?? homedir(), '.claude')), PINNED_CLI_VERSION), base.stderr,
        opts.nativeEvents === undefined ? undefined : { record: frame => {
          // Raw stdio goes only through NativeFrameSink, never an unredacted TraceSink.
          // Failure fences the next user input; observing cannot rewrite bytes already in flight.
          try { if (!opts.nativeEvents!.record(frame).accepted) stdio.failed = true; }
          catch { stdio.failed = true; }
        } }) }),
      env: { ...(process.env as Record<string, string>), ...spec.env },
    };
  }

  private startQuery(sessionId: string, opts: CreateOpts, resume?: string, nativeOptions: ClaudeNativeOptions = {}): SessionRuntime {
    const input = createInputQueue();
    const stdio: ClaudeStdioCaptureState = { enabled: opts.nativeEvents !== undefined, failed: false };
    let markReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const ownerRef: { current?: SessionRuntime } = {};
    const canUseTool: CanUseTool = async (toolName, toolInput, options) => {
      const owner = ownerRef.current;
      if (owner === undefined || owner.retiring || owner.closePromise !== undefined || this.sessions.get(sessionId) !== owner) return { behavior: 'deny', message: '原生运行实例已替换或正在关闭' };
      const result = await this.handleCanUseTool(sessionId, toolName, toolInput, options);
      if (owner.retiring || owner.closePromise !== undefined || this.sessions.get(sessionId) !== owner) return { behavior: 'deny', message: '原生运行实例已替换或正在关闭' };
      if (!this.observeNative(owner, opts, { i: ++owner.frameSeq, t: 0, dir: 'out', ch: 'canUseTool-result', frame: { toolName, toolUseID: options.toolUseID, requestId: options.requestId, queryGeneration: owner.generation, result } })) return { behavior: 'deny', message: 'WebDCC 原生交互未持久化' };
      return result;
    };

    const sdkOptions: Options = { ...this.buildOptions(opts, canUseTool, resume, stdio), ...nativeOptions,
      onElicitation: (request, callbackOptions) => this.nativeCallback(sessionId, ownerRef.current, 'elicitation', request, callbackOptions) as Promise<ElicitationResult>,
      onUserDialog: (request, callbackOptions) => this.nativeCallback(sessionId, ownerRef.current, 'dialog', request, callbackOptions) as Promise<UserDialogResult>,
      ...(this.options.dialogSpecs === undefined ? {} : { supportedDialogKinds: Object.keys(this.options.dialogSpecs) }),
    };
    const q = query({ prompt: input.iterable, options: sdkOptions });
    const generation = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, generation);
    const runtime: SessionRuntime = {
      instanceId: randomUUID(),
      generation, permissionRequestIds: new Set(),
      stdio,
      nativeOptions, state: new ClaudeNativeState(), capabilities: [], nativePending: new Map(), questionGroups: new Map(), questionsByTool: new Map(),
      nativeId: resume ?? '',
      turnActive: false,
      backgroundTasks: new Map(),
      hasBackgroundSnapshot: false,
      taskStopAffordance: sdkOptions.perTaskStopAffordance === true,
      ...(opts.model === undefined ? {} : { model: opts.model }),
      launchOpts: opts,
      input,
      q,
      pump: Promise.resolve(),
      turnStartedAt: this.now(),
      generationStartedAt: null,
      generationMs: 0,
      pending: new Map(),
      toolItems: new ClaudeToolIndex(),
      outputOrigins: new Map(),
      slashCommands: [],
      terminalSlashCommands: [],
      content: new ClaudeContentReducer(generation),
      ready,
      frameSeq: 0,
    };
    this.sessions.set(sessionId, runtime);
    ownerRef.current = runtime;
    this.emitTaskRuntime(sessionId, runtime, 'started');
    let closeReason = 'sdk-stream-ended'; let activeWorkOnExit = false;
    runtime.pump = (async () => {
      try {
        for await (const message of q as AsyncIterable<SDKMessage>) {
          runtime.frameSeq += 1;
          if (!this.observeNative(runtime, opts, { i: runtime.frameSeq, t: this.now() - runtime.turnStartedAt, dir: 'in', ch: 'sdk', frame: message })) {
            runtime.stdio.failed = true; runtime.state.transport = 'failed'; closeReason = 'sdk-evidence-rejected'; return;
          }
          if (this.sessions.get(sessionId) !== runtime || runtime.retiring) return;
          if (message.type === 'system' && message.subtype === 'init') {
            markReady();
          }
          this.onSdkMessage(sessionId, message);
        }
      } catch (error: unknown) {
        if (this.sessions.get(sessionId) !== runtime || runtime.retiring) return;
        activeWorkOnExit = runtime.turnActive || runtime.backgroundTasks.size > 0;
        closeReason = 'sdk-stream-error';
        runtime.turnActive = false;
        runtime.state.transport = 'failed';
        if (!this.observeNative(runtime, opts, { i: ++runtime.frameSeq, t: this.now() - runtime.turnStartedAt, dir: 'in', ch: 'sdk-error', frame: { message: error instanceof Error ? error.message : String(error) } })) return;
        this.emit(sessionId, {
          type: 'item.complete',
          itemKey: `error-${runtime.frameSeq}`,
          kind: 'error',
          data: { message: error instanceof Error ? error.message : String(error) },
        });
        if (!activeWorkOnExit) this.emit(sessionId, { type: 'status', status: 'error' });
      } finally {
        if (this.sessions.get(sessionId) === runtime && !runtime.retiring) {
          activeWorkOnExit ||= runtime.turnActive || runtime.backgroundTasks.size > 0;
          if (runtime.state.transport === 'live') runtime.state.transport = 'closed';
          let closed = false;
          try { await this.cancelPending(sessionId); }
          finally {
            try { await this.closeQuery(runtime); closed = true; }
            catch (error) {
              runtime.state.transport = 'failed'; closeReason = 'sdk-close-failed';
              this.emit(sessionId, { type: 'item.complete', itemKey: `close-error-${++runtime.frameSeq}`, kind: 'error',
                data: { message: error instanceof Error ? error.message : String(error) } });
            }
            if (this.sessions.get(sessionId) === runtime) {
              this.emitTaskRuntime(sessionId, runtime, 'unavailable');
              this.emit(sessionId, { type: 'transport.closed', reason: closeReason, activeWork: activeWorkOnExit });
              if (closed && this.sessions.get(sessionId) === runtime) this.sessions.delete(sessionId);
            }
          }
        }
      }
    })();
    return runtime;
  }

  async create(opts: CreateOpts): Promise<{ nativeId: string }> {
    if (this.sessions.has(opts.sessionId)) throw nativeError('Claude 会话已存在', 409);
    this.startQuery(opts.sessionId, opts);
    return { nativeId: '' };
  }

  async resume(opts: CreateOpts & { nativeId: string }): Promise<void> {
    if (this.sessions.has(opts.sessionId)) throw nativeError('Claude 会话已存在', 409);
    const restored = opts.restoreNativeHistory === true ? undefined : opts.restoreClaudeConfiguration;
    const fork = restored === undefined ? opts.restoreClaudeForkConfiguration : undefined;
    if (fork !== undefined && (fork.nativeSessionId !== opts.nativeId || !fork.source.nativeSessionId || fork.source.nativeSessionId === opts.nativeId)) throw nativeValidationError('Claude 分叉配置不属于此原生会话', 409);
    const nativeOptions = restored !== undefined ? this.restoreConfiguration(opts, restored)
      : fork === undefined ? {} : this.restoreConfiguration({ ...opts, nativeId: fork.source.nativeSessionId! }, fork.source);
    const runtime = this.startQuery(opts.sessionId, opts, opts.nativeId, nativeOptions);
    if (restored !== undefined || fork !== undefined) runtime.restoredFromQueryId = (restored ?? fork!.source).queryId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([runtime.ready,
        runtime.pump.then(() => { throw nativeError('Claude 在初始化完成前断开，需要重新恢复', 503); }),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); }),
      ]);
      if (this.sessions.get(opts.sessionId) !== runtime || runtime.state.transport !== 'live') throw nativeError('Claude 初始化连接已断开', 503);
      if (restored !== undefined || fork !== undefined) {
        const initialized = await runtime.q.initializationResult();
        if (this.sessions.get(opts.sessionId) !== runtime || runtime.state.transport !== 'live') throw nativeError('Claude 配置恢复实例已替换', 409);
        if (!supportedClaudeCli(initialized.claude_code_version)) throw nativeError('Claude 配置恢复的原生版本不匹配', 503);
        this.acceptConfiguration(opts.sessionId, runtime, initialized.claude_code_version);
      }
    } catch (error) {
      if (this.sessions.get(opts.sessionId) === runtime) await this.dispose(opts.sessionId);
      throw error;
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  async send(sessionId: string, input: UserInput): Promise<void> {
    const runtime = this.require(sessionId);
    if (runtime.stdio.failed) throw Object.assign(nativeError('Claude 原始记录捕获失败，不能接收新的输入', 503), { code: 'uncertain' });
    if (runtime.state.transport !== 'live') throw nativeError('Claude 连接已断开，需要恢复原生会话', 503);
    if (input.nativeRequestId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.nativeRequestId)) throw nativeError('Claude nativeRequestId 必须为 UUID');
    runtime.turnStartedAt = this.now();
    runtime.generationStartedAt = null;
    runtime.generationMs = 0;
    const content = await encodeClaudeInput(input);
    if (this.sessions.get(sessionId) !== runtime) throw Object.assign(new Error('Claude 运行实例在输入准备期间已替换'), { code: 'uncertain' });
    traceFrame(this.options.traceSink ?? runtime.launchOpts.traceSink, { i: ++runtime.frameSeq, t: 0, dir: 'out', ch: 'input', frame: input });
    if (!this.observeNative(runtime, runtime.launchOpts, { i: ++runtime.frameSeq, t: 0, dir: 'out', ch: 'sdk-input', frame: { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(input.nativeRequestId === undefined ? {} : { uuid: input.nativeRequestId }) } })) throw Object.assign(new Error('原生输入未持久化'), { code: 'uncertain' });
    runtime.input.push(input.text, undefined, input.nativeRequestId, content);
    if (!runtime.turnActive) runtime.currentUserMessageId = input.nativeRequestId;
    runtime.turnActive = true;
  }

  async validateInput(_sessionId: string, input: UserInput): Promise<void> {
    // ModelInfo does not describe modalities; admit the reviewed SDK content
    // types. Provider/model vision support remains an observed native outcome.
    await encodeClaudeInput(input);
  }

  /** 切换访问模式（F6）：Claude Code 用 SDK 的 setPermissionMode */
  async setAccessMode(sessionId: string, mode: string): Promise<{ accessMode: string }> {
    const runtime = this.require(sessionId);
    if (mode === 'inherit') { await this.replaceIdleQuery(sessionId, { accessMode: undefined }); return { accessMode: mode }; }
    if (!ACCESS_MODES.some(option => option.id === mode)) throw Object.assign(new Error('Claude 权限模式无效'), { statusCode: 400 });
    await runtime.q.setPermissionMode(mode as PermissionMode);
    if (this.sessions.get(sessionId) !== runtime) throw Object.assign(new Error('原生运行实例已替换'), { statusCode: 409 });
    runtime.launchOpts = { ...runtime.launchOpts, accessMode: mode };
    this.emit(sessionId, { type: 'permissions', observation: { effective: mode, source: 'Query.setPermissionMode', scope: 'query', policy: { permissionMode: mode } } });
    return { accessMode: mode };
  }

  /** Claude Agent SDK 支持在同一个 query 上切换模型。必须调用控制面，
   * 只更新 WebDCC 会话元数据会让下一轮仍然使用旧模型。 */
  async setModel(sessionId: string, model: string): Promise<void> {
    await this.replaceIdleQuery(sessionId, { model });
  }

  async switchProvider(sessionId: string, target: CreateOpts): Promise<{ nativeId: string; sourceNativeId: string; model: string }> {
    const previous = this.require(sessionId);
    if (!target.model || !previous.nativeId || target.cwd !== previous.launchOpts.cwd) throw nativeValidationError('Provider 切换的会话、目录或模型无效', 409);
    const sourceNativeId = previous.nativeId;
    // replaceIdleQuery preserves nativeOptions, closes the old query before
    // resuming, and restores the previous launch on initialization failure.
    try {
      await this.replaceIdleQuery(sessionId, { providerId: target.providerId, provider: target.provider, model: target.model });
    } catch (failure) {
      const restored = this.sessions.get(sessionId);
      if (restored && restored !== previous && !restored.retiring && restored.state.transport === 'live' && restored.nativeId === sourceNativeId
        && restored.launchOpts.providerId === previous.launchOpts.providerId && restored.launchOpts.provider === previous.launchOpts.provider
        && restored.launchOpts.model === previous.launchOpts.model) {
        throw Object.assign(failure instanceof Error ? failure : new Error(String(failure)), { code: 'native-control-rejected-no-effect' });
      }
      throw failure;
    }
    const current = this.require(sessionId);
    if (current.nativeId !== sourceNativeId) throw Object.assign(nativeError('Provider 切换返回了不同的 Claude 会话', 409), { code: 'uncertain' });
    return { nativeId: sourceNativeId, sourceNativeId, model: target.model };
  }

  private async replaceIdleQuery(sessionId: string, patch: Partial<CreateOpts>, nativePatch: Partial<ClaudeNativeOptions> = {}): Promise<void> {
    const previous = this.require(sessionId);
    if (previous.turnActive || previous.pending.size > 0 || [...previous.nativePending.values()].some(pending => pending.status === 'pending') || previous.backgroundTasks.size > 0) throw Object.assign(new Error('请等待当前 Claude 轮次、交互和后台任务结束后更改启动选项'), { statusCode: 409 });
    const closeRevision = this.closeRevisions.get(sessionId) ?? 0;
    const owns = (query: SessionRuntime): boolean => this.generations.get(sessionId) === query.generation
      && (this.closeRevisions.get(sessionId) ?? 0) === closeRevision
      && (this.sessions.get(sessionId) === undefined || this.sessions.get(sessionId) === query);
    const superseded = (cause?: unknown): Error => Object.assign(nativeError(`Claude 配置操作已被后续 query 或关闭操作接替，旧结果未应用${cause === undefined ? '' : `：${String(cause)}`}`, 409), { code: 'uncertain', cause });
    const launchOpts = { ...previous.launchOpts, ...patch };
    previous.retiring = true; previous.state.transport = 'closed';
    this.emitTaskRuntime(sessionId, previous, 'unavailable');
    await this.closeQuery(previous, true);
    if (!owns(previous)) throw superseded();
    if (this.sessions.get(sessionId) === previous) this.sessions.delete(sessionId);
    await previous.pump;
    if (!owns(previous)) throw superseded();
    this.emit(sessionId, { type: 'permissions', observation: { effective: null, source: 'query:replacing', scope: 'query' } });
    const resume = previous.nativeId === '' ? undefined : previous.nativeId;
    let replacement: SessionRuntime | undefined;
    try {
      replacement = this.startQuery(sessionId, launchOpts, resume, { ...previous.nativeOptions, ...nativePatch });
      const initialized = await replacement.q.initializationResult();
      if (this.sessions.get(sessionId) !== replacement || replacement.retiring || replacement.state.transport !== 'live') throw new Error('原生运行实例已替换或结束');
      this.acceptConfiguration(sessionId, replacement, initialized.claude_code_version);
    } catch (error) {
      const owner = replacement ?? previous;
      // Native stream failure may already have removed this query. Restore
      // only if no newer query or explicit close has taken over its generation.
      if (replacement?.retiring || !owns(owner)) throw superseded(error);
      if (replacement !== undefined && this.sessions.get(sessionId) === replacement) await this.disposeQuery(sessionId, replacement);
      if (!owns(owner)) throw superseded(error);
      // The failed model/default-permission change must leave the previously
      // accepted launch configuration resumable, with only one native writer.
      let rollback: SessionRuntime | undefined;
      try {
        rollback = this.startQuery(sessionId, previous.launchOpts, resume, previous.nativeOptions);
        const initialized = await rollback.q.initializationResult();
        if (this.sessions.get(sessionId) !== rollback || rollback.retiring || rollback.state.transport !== 'live') throw new Error('原配置恢复实例已替换或结束', { cause: error });
        this.acceptConfiguration(sessionId, rollback, initialized.claude_code_version);
      } catch (rollbackError) {
        const rollbackOwner = rollback ?? owner;
        const failure = new Error(`Claude 切换失败且原配置恢复失败：${String(error)}；${String(rollbackError)}`, { cause: rollbackError });
        if (rollback?.retiring || !owns(rollbackOwner)) throw superseded(failure);
        if (rollback !== undefined && this.sessions.get(sessionId) === rollback) await this.disposeQuery(sessionId, rollback);
        if (!owns(rollbackOwner)) throw superseded(failure);
        throw Object.assign(failure, { code: 'native-runtime-unavailable', statusCode: 503 });
      }
      throw error;
    }
  }

  /** Claude Code 的 effort 可通过 SDK 控制面在下一轮生效，并在重连时由 launchOpts 恢复。 */
  async setReasoningEffort(sessionId: string, effort: string): Promise<void> {
    const runtime = this.require(sessionId);
    const value = toClaudeEffort(effort);
    await runtime.q.applyFlagSettings({ effortLevel: value });
    if (this.sessions.get(sessionId) !== runtime) throw Object.assign(new Error('原生运行实例已替换'), { statusCode: 409 });
    runtime.launchOpts = { ...runtime.launchOpts, reasoningEffort: value };
  }

  async interrupt(sessionId: string): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) return;
    await runtime.q.interrupt();
  }

  async respond(sessionId: string, decision: ApprovalDecision): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    const pending = runtime?.pending.get(decision.approvalId);
    if (runtime === undefined || pending === undefined) throw Object.assign(new Error('Claude 审批已结束或不存在'), { statusCode: 409 });
    if (pending.kind !== 'approval' || !pending.approvalOptionIds?.includes(decision.optionId)) throw Object.assign(new Error('此原生审批没有该选项'), { statusCode: 400 });
    pending.resolve({ approved: decision.optionId === 'allow' || decision.optionId === 'allow-native-suggestions', optionId: decision.optionId });
  }

  /** 打断时把挂起的审批按拒绝处理（回调必须被 resolve，否则 SDK 一直等） */
  async cancelPending(sessionId: string): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) return;
    for (const pending of runtime.pending.values()) pending.resolve({ approved: false, optionId: 'cancelled' });
    for (const pending of runtime.nativePending.values()) if (pending.status === 'pending') {
      pending.status = 'cancelled';
      pending.resolve(pending.kind === 'elicitation' ? { action: 'cancel' } : { behavior: 'cancelled' });
      this.emit(sessionId, { type: 'item.cancel', itemKey: `claude-native-${pending.requestId}`, scope: 'session' });
    }
  }

  async answer(sessionId: string, questionId: string, answer: unknown): Promise<AnswerSubmission> {
    const runtime = this.sessions.get(sessionId);
    if (runtime?.nativePending.get(questionId)?.kind === 'elicitation') {
      const value = record(answer);
      await this.executeNativeControl(sessionId, parseClaudeNativeAction({ type: 'elicitation', requestId: questionId, action: value['action'], content: value['content'] }));
      return { submitted: true, confirmed: false, questionIds: [questionId] };
    }
    const separator = questionId.lastIndexOf(':');
    const requestId = questionId.slice(0, separator);
    const pending = runtime?.pending.get(requestId);
    const group = pending?.group;
    const stale = () => Object.assign(new Error('Claude 问题已结束或不存在'), { statusCode: 409 });
    if (!runtime || !pending || !group || runtime.retiring || runtime.closePromise !== undefined
      || group.generation !== runtime.generation || runtime.questionGroups.get(requestId) !== group) throw stale();
    const value = normalizeQuestionAnswer(answer).values;
    const index = Number(questionId.slice(separator + 1));
    const questions = (pending.input['questions'] ?? []) as Record<string, unknown>[];
    const question = questions[index];
    if (question === undefined || group.items[index]?.questionId !== questionId) throw new Error('问题不存在');
    const previous = pending.answers;
    const answers = Object.assign(Object.create(null) as Record<string, unknown>, previous);
    answers[String(question['question'] ?? '请回答')] = value.join(', ');
    if (!this.observeNative(runtime, runtime.launchOpts, { i: ++runtime.frameSeq, t: 0, dir: 'out', ch: 'control', frame: { questionId, answer } })) throw Object.assign(new Error('原生回应未持久化'), { code: 'uncertain' });
    // Recording may synchronously retire this query, settle the request or admit another answer.
    if (this.sessions.get(sessionId) !== runtime || runtime.retiring || runtime.closePromise !== undefined
      || group.generation !== runtime.generation || runtime.questionGroups.get(requestId) !== group
      || runtime.pending.get(requestId) !== pending || pending.answers !== previous) throw stale();
    pending.answers = answers;
    if (Object.keys(answers).length < questions.length) return { submitted: false };
    pending.resolve({ approved: true, optionId: 'answer', answers });
    return { submitted: true, confirmed: false, questionIds: questions.map((_, index) => `${requestId}:${index}`) };
  }

  debugProcesses(): { sessionId: string; pid: number; dirs: Record<string, string> }[] {
    return [...this.sessions.keys()].map((sessionId) => ({
      sessionId,
      pid: 0,
      dirs: {
        HOME: process.env['HOME'] ?? '',
        CLAUDE_CONFIG_DIR: this.options.env?.['CLAUDE_CONFIG_DIR'] ?? process.env['CLAUDE_CONFIG_DIR'] ?? '',
      },
    }));
  }

  async dispose(sessionId: string): Promise<void> {
    // A public close also cancels a replacement during the gap between queries.
    this.closeRevisions.set(sessionId, (this.closeRevisions.get(sessionId) ?? 0) + 1);
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) return;
    await this.disposeQuery(sessionId, runtime);
  }

  /** Owned failure cleanup may still roll back unless a public close supersedes it. */
  private async disposeQuery(sessionId: string, runtime: SessionRuntime): Promise<void> {
    runtime.retiring = true;
    if (runtime.state.transport === 'live') runtime.state.transport = 'closed';
    this.emitTaskRuntime(sessionId, runtime, 'unavailable');
    await this.cancelPending(sessionId);
    await this.closeQuery(runtime, true);
    if (this.sessions.get(sessionId) === runtime) this.sessions.delete(sessionId);
    await runtime.pump.catch(() => undefined);
  }

  /** Pump exit and explicit disposal may race. Share closure and never wait
   * for the pump from inside its own shutdown. A failed close stays failed. */
  private closeQuery(runtime: SessionRuntime, retryFailed = false): Promise<void> {
    if (retryFailed && runtime.closeFailed) { runtime.closePromise = undefined; runtime.closeFailed = false; }
    runtime.closePromise ??= Promise.resolve().then(async () => { runtime.input.end(); await runtime.q?.close?.(); }).catch(error => { runtime.closeFailed = true; throw error; });
    return runtime.closePromise;
  }

  private require(sessionId: string): SessionRuntime {
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) throw new Error('claude: 会话未创建');
    if (runtime.retiring || runtime.closeFailed) throw Object.assign(nativeError('Claude 查询正在关闭或关闭未确认', 503), { code: 'native-runtime-unavailable' });
    return runtime;
  }

  private configurationScope(opts: CreateOpts): string {
    const env = { ...process.env, ...this.options.env };
    const profile = resolve(opts.cwd, env['CLAUDE_CONFIG_DIR'] ?? resolve(env['HOME'] ?? homedir(), '.claude'));
    return createHash('sha256').update(JSON.stringify([resolve(opts.cwd), profile, opts.providerId,
      opts.provider?.baseUrl ?? null, opts.provider?.endpoints?.['anthropic-messages'] ?? null])).digest('hex');
  }

  private restoreConfiguration(opts: CreateOpts & { nativeId: string }, configuration: ClaudeQueryConfiguration): ClaudeNativeOptions {
    if (!isClaudeQueryConfiguration(configuration) || SUPPORTED_CLAUDE_PAIRS.get(configuration.sdkVersion) !== configuration.cliVersion
      || configuration.nativeSessionId !== opts.nativeId || configuration.scopeFingerprint !== this.configurationScope(opts)
      || configuration.requestedModel !== (opts.model ?? null)) throw nativeValidationError('Claude 已接受配置的会话、模型、版本或工作区/profile/Provider 已改变，不能自动复用', 409);
    if (configuration.optionsFingerprint !== createHash('sha256').update(JSON.stringify(configuration.options)).digest('hex')) {
      throw nativeValidationError('Claude 已接受配置被脱敏或改变，无法确认原值；请核对原生设置', 409);
    }
    const options = configuration.options;
    if (options.thinking !== undefined) parseClaudeNativeAction({ type: 'thinking', thinking: options.thinking });
    if (options.outputFormat !== undefined) parseClaudeNativeAction({ type: 'output', schema: options.outputFormat.schema });
    return options;
  }

  private acceptConfiguration(sessionId: string, runtime: SessionRuntime, cliVersion: string | undefined = PINNED_CLI_VERSION): void {
    if (!supportedClaudeCli(cliVersion) || this.sessions.get(sessionId) !== runtime || runtime.retiring
      || runtime.closePromise !== undefined || runtime.state.transport !== 'live') return;
    runtime.startupAccepted = true;
    const options: ClaudeQueryOptions = {
      ...(runtime.nativeOptions.thinking === undefined ? {} : { thinking: runtime.nativeOptions.thinking }),
      ...(runtime.nativeOptions.outputFormat === undefined ? {} : { outputFormat: runtime.nativeOptions.outputFormat }),
      ...(runtime.nativeOptions.enableFileCheckpointing === undefined ? {} : { enableFileCheckpointing: runtime.nativeOptions.enableFileCheckpointing }),
    };
    const optionsFingerprint = createHash('sha256').update(JSON.stringify(options)).digest('hex');
    const nativeSessionId = runtime.nativeId || null; const requestedModel = runtime.launchOpts.model ?? null;
    const scopeFingerprint = this.configurationScope(runtime.launchOpts);
    const previous = runtime.configuration;
    if (previous?.optionsFingerprint === optionsFingerprint && previous.nativeSessionId === nativeSessionId
      && previous.scopeFingerprint === scopeFingerprint && previous.requestedModel === requestedModel) return;
    const configuration: ClaudeQueryConfiguration = { formatVersion: 1, queryId: runtime.instanceId, nativeSessionId,
      sdkVersion: [...SUPPORTED_CLAUDE_PAIRS].find(([, version]) => version === cliVersion)![0], cliVersion,
      scopeFingerprint, requestedModel, options, optionsFingerprint,
      nativeAcceptedAt: previous?.nativeAcceptedAt ?? new Date().toISOString(), modelEffect: 'not-observed',
      ...(runtime.restoredFromQueryId === undefined ? {} : { restoredFromQueryId: runtime.restoredFromQueryId }) };
    runtime.configuration = configuration;
    this.emit(sessionId, { type: 'item.complete', itemKey: `claude-configuration:${runtime.instanceId}:${nativeSessionId}:${optionsFingerprint}`,
      kind: 'internal', data: { nativeType: 'claude/query-configuration', claudeConfiguration: configuration }, scope: 'session' });
  }

  private nativeRevision(runtime: SessionRuntime): string {
    return createHash('sha256').update(JSON.stringify({ generation: this.generations.get(runtime.launchOpts.sessionId),
      runtime: runtime.launchOpts.runtime, nativeId: runtime.nativeId, conversationId: runtime.conversationId, model: runtime.model ?? runtime.launchOpts.model,
      effort: runtime.launchOpts.reasoningEffort, accessMode: runtime.launchOpts.accessMode, nativeOptions: runtime.nativeOptions,
      capabilities: runtime.capabilities })).digest('hex');
  }

  nativeState(sessionId: string) {
    const runtime = this.require(sessionId);
    return { revision: this.nativeRevision(runtime), nativeId: runtime.nativeId, transport: runtime.state.transport, turnActive: runtime.turnActive,
      stdioCapture: { ...runtime.stdio, maxLineBytes: 256 * 1024, source: 'public SpawnedProcess stdio observer', privateControlsAcknowledgeInteractions: false },
      tasks: [...runtime.state.tasks.values()], planTasks: [...runtime.state.plans.values()], usage: runtime.state.usage,
      rateLimit: runtime.state.rateLimit, auth: runtime.state.auth, structuredOutput: runtime.state.structuredOutput,
      interactions: [...runtime.nativePending.values()].map(({ requestId, kind, payload, status }) => ({ requestId, kind, payload, status })),
      dialogRefusals: [...(runtime.dialogRefusals?.values() ?? [])],
      teams: { mode: 'native-surface', reason: '锁定 SDK 没有公开 Teams 成员管理/发送接口；任务 actor 来自原生事件' },
      controls: { perTaskStopAffordance: runtime.taskStopAffordance,
        taskStop: runtime.taskStopAffordance ? 'verified-public-sdk' : 'public-sdk-unverified',
        interruptAffectsBackground: runtime.taskStopAffordance ? 'foreground-only-open-input' : 'sdk-default-includes-background' },
    };
  }
  async refreshPermissions(sessionId: string): Promise<void> {
    const runtime = this.require(sessionId);
    await runtime.q.initializationResult();
    if (this.sessions.get(sessionId) !== runtime || runtime.retiring || runtime.state.transport !== 'live') throw nativeError('Claude 连接已变化，请重新读取', 409);
    const observation = runtime.state.permissions;
    if (!observation || observation.effective === null) throw nativeError('此 Claude query 尚未报告实际权限，请等待原生状态后重试', 409);
    this.emit(sessionId, { type: 'permissions', observation: { ...observation, source: 'current-query:last-native-permission' } });
  }
  nativeTerminalEnvironment(): Record<string, string | undefined> { return { ...process.env, ...this.options.env }; }

  async nativeCatalog(sessionId: string) {
    const runtime = this.require(sessionId);
    const [initialization, models, commands, agents, account, mcp, metadata] = await Promise.all([
      runtime.q.initializationResult(), runtime.q.supportedModels(), runtime.q.supportedCommands(), runtime.q.supportedAgents(), runtime.q.accountInfo(), runtime.q.mcpServerStatus(),
      runtime.nativeId === '' ? Promise.resolve(null) : this.nativeHistory.info(runtime.launchOpts.cwd, runtime.nativeId).catch(error => ({ status: 'unavailable', reason: error instanceof Error ? error.message : String(error) })),
    ]);
    if (this.sessions.get(sessionId) !== runtime) throw nativeError('原生运行实例已替换', 409);
    this.acceptConfiguration(sessionId, runtime, initialization.claude_code_version);
    return { revision: this.nativeRevision(runtime), sdkVersion: PINNED_SDK_VERSION, cliVersion: initialization.claude_code_version,
      nativeId: runtime.nativeId, models, commands, agents, account, metadata,
      // Never return transport config: stdio args, headers, or URL query strings may contain credentials.
      mcp: mcp.map(({ config: _config, ...status }) => status),
      outputStyles: initialization.available_output_styles, outputStyle: initialization.output_style,
      actions: claudeNativeActionCatalog(models).map(action => ({ ...action,
        supported: action.type === 'stop-task' ? runtime.taskStopAffordance && supportedClaudeCli(initialization.claude_code_version) : action.type === 'mcp-resource' ? runtime.capabilities.includes('mcp_read_resource_v1') : action.type === 'dialog' ? Object.keys(this.options.dialogSpecs ?? {}).length > 0 : true,
        ...(action.type === 'stop-task' && !runtime.taskStopAffordance ? { reason: '当前 SDK/原生二进制的单任务停止声明未通过验证' } : {}),
      })),
      selected: { model: runtime.model ?? runtime.launchOpts.model, effort: runtime.launchOpts.reasoningEffort,
        ...runtime.nativeOptions }, capabilities: runtime.capabilities, supportedDialogKinds: Object.keys(this.options.dialogSpecs ?? {}),
      configuration: runtime.configuration,
      thinkingMapping: { requested: runtime.nativeOptions.thinking ?? null,
        sdkMode: claudeThinkingMode(runtime.nativeOptions.thinking) ?? 'inherit', source: `SDK startup options/${PINNED_SDK_VERSION}`,
        modelEffect: 'not-observed' },
      unsupported: { teams: 'native-surface', compact: '原生 /compact 命令；SDK 无专用 compact 控制', login: '原生 CLI 登录；SDK accountInfo 只读' },
    };
  }

  readonly detachedNativeHistory = true;
  private nativeDirectoryProfile(cwd: string): string {
    const env = { ...process.env, ...this.options.env };
    const profile = resolve(env['CLAUDE_CONFIG_DIR'] ?? resolve(env['HOME'] ?? homedir(), '.claude'));
    return createHash('sha256').update(JSON.stringify([profile, resolve(cwd), PINNED_CLI_VERSION])).digest('hex');
  }
  async listNativeSessionDirectory(cwd: string, options: { offset: number; limit: number; query?: string }): Promise<NativeSessionDirectory> {
    const profileFingerprint = this.nativeDirectoryProfile(cwd);
    const page = await this.nativeHistory.list(cwd, options.offset, options.limit, options.query);
    if (this.nativeDirectoryProfile(cwd) !== profileFingerprint) throw nativeError('原生历史 profile 已变化，请重新读取目录', 409);
    return { agent: 'claude-code', profileFingerprint, entries: page.entries.map(entry => ({ nativeId: entry.sessionId,
      title: entry.customTitle ?? entry.summary, lastModified: entry.lastModified, revision: entry.revision,
      ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }), ...(entry.tag === undefined ? {} : { tag: entry.tag }) })),
      nextOffset: page.nextOffset, hasMore: page.hasMore, ...(page.searchScope === undefined ? {} : { searchScope: page.searchScope }) };
  }
  async previewNativeSession(cwd: string, nativeId: string, options: { offset: number; limit: number; revision: string; profileFingerprint: string }): Promise<NativeSessionPreview> {
    if (this.nativeDirectoryProfile(cwd) !== options.profileFingerprint) throw nativeError('原生历史 profile 已变化，请重新读取目录', 409);
    const info = await this.nativeHistory.info(cwd, nativeId);
    if (info.revision !== options.revision) throw nativeError('原生会话已变化，请重新读取目录后预览', 409);
    const page = await this.nativeHistory.messages(cwd, nativeId, options.offset, options.limit);
    if (this.nativeDirectoryProfile(cwd) !== options.profileFingerprint || page.revision !== options.revision) throw nativeError('原生历史在预览期间已变化，请刷新目录', 409);
    return { nativeId, profileFingerprint: options.profileFingerprint, revision: options.revision,
      messages: page.entries.map(message => ({ type: message.type, uuid: message.uuid, message: message.message })), nextOffset: page.nextOffset, hasMore: page.hasMore };
  }

  async readNativeHistory(sessionId: string, options: { cursor?: string; offset?: number; limit: number }, target?: { nativeId: string; cwd: string }): Promise<unknown> {
    const runtime = this.sessions.get(sessionId);
    const nativeId = runtime?.nativeId || target?.nativeId;
    const cwd = runtime?.launchOpts.cwd ?? target?.cwd;
    if (!nativeId || !cwd || target !== undefined && (target.nativeId !== nativeId || target.cwd !== cwd)) throw nativeError('原生会话身份或工作区尚未确认', 409);
    const offset = options.offset ?? (options.cursor === undefined ? 0 : Number(options.cursor));
    const history = await this.nativeHistory.messages(cwd, nativeId, offset, options.limit);
    if (this.sessions.get(sessionId) !== runtime) throw nativeError('原生会话在读取期间已变化', 409);
    return { ...history, nativeId };
  }

  async executeNativeControl(sessionId: string, value: unknown): Promise<unknown> {
    const action = parseClaudeNativeAction(value);
    const runtime = this.require(sessionId);
    if (runtime.stdio.failed) throw Object.assign(nativeError('Claude 原始记录捕获失败，需要先恢复原生连接', 503), { code: 'uncertain' });
    if (runtime.state.transport !== 'live') throw nativeValidationError('Claude 原生连接已结束，需要恢复会话', 503);
    const initialized = await runtime.q.initializationResult();
    if (!supportedClaudeCli(initialized.claude_code_version)) throw nativeValidationError('Claude 原生版本未知或不匹配，控制已受限', 503);
    const current = (afterDispatch = false): void => { if (this.sessions.get(sessionId) !== runtime) throw (afterDispatch ? nativeError : nativeValidationError)('原生运行实例已替换', 409); };
    current();
    let result: unknown;
    switch (action.type) {
      case 'model': {
        const models = await runtime.q.supportedModels();
        current();
        if (!models.some(model => model.value === action.model || model.resolvedModel === action.model)) throw nativeValidationError('模型不在当前原生目录中');
        await this.setModel(sessionId, action.model);
        return this.nativeCatalog(sessionId);
      }
      case 'effort': {
        const models = await runtime.q.supportedModels();
        current();
        const modelId = runtime.model ?? runtime.launchOpts.model;
        const model = models.find(model => model.value === modelId || model.resolvedModel === modelId);
        if (model?.supportedEffortLevels !== undefined && !model.supportedEffortLevels.includes(action.effort as EffortLevel)) throw nativeValidationError('当前模型不支持该 effort');
        await this.setReasoningEffort(sessionId, action.effort); break;
      }
      case 'thinking':
        if (claudeThinkingMode(action.thinking) === 'adaptive') {
          const modelId = runtime.model ?? runtime.launchOpts.model;
          const model = (await runtime.q.supportedModels()).find(model => model.value === modelId || model.resolvedModel === modelId);
          current();
          if (model !== undefined && model.supportsAdaptiveThinking !== true) throw nativeValidationError('当前原生模型不支持 adaptive thinking');
        }
        current();
        await this.replaceIdleQuery(sessionId, {}, { thinking: action.thinking ?? undefined }); return this.nativeCatalog(sessionId);
      case 'output': await this.replaceIdleQuery(sessionId, {}, { outputFormat: action.schema === null ? undefined : { type: 'json_schema', schema: action.schema } }); return this.nativeCatalog(sessionId);
      case 'checkpoints': await this.replaceIdleQuery(sessionId, {}, { enableFileCheckpointing: action.enabled }); return this.nativeCatalog(sessionId);
      case 'resume-at': {
        if (runtime.nativeId === '') throw nativeValidationError('原生会话 ID 尚未建立', 409);
        const history = await this.nativeHistory.messages(runtime.launchOpts.cwd, runtime.nativeId, 0, 200);
        let found = history.entries.some(message => message.uuid === action.messageId && message.type === 'assistant');
        let next = history;
        while (!found && next.hasMore) { next = await this.nativeHistory.messages(runtime.launchOpts.cwd, runtime.nativeId, next.nextOffset, 200); found = next.entries.some(message => message.uuid === action.messageId && message.type === 'assistant'); }
        if (!found) throw nativeValidationError('resumeSessionAt 必须选择原生助手消息 UUID');
        current();
        await this.replaceIdleQuery(sessionId, {}, { resumeSessionAt: action.messageId }); return this.nativeCatalog(sessionId);
      }
      case 'rewind':
        if (runtime.nativeOptions.enableFileCheckpointing !== true) throw nativeValidationError('此 query 未显式启用原生文件检查点', 409);
        if (!action.dryRun && (runtime.turnActive || runtime.backgroundTasks.size > 0)) throw nativeValidationError('请等待原生任务结束后还原文件', 409);
        result = await runtime.q.rewindFiles(action.messageId, { dryRun: action.dryRun }); break;
      case 'rename': case 'tag': case 'fork': case 'delete':
        if (runtime.nativeId === '') throw nativeValidationError('原生会话 ID 尚未建立', 409);
        if (action.type === 'fork') this.acceptConfiguration(sessionId, runtime, initialized.claude_code_version);
        if (action.type === 'delete') {
          if (runtime.turnActive || runtime.backgroundTasks.size > 0 || runtime.pending.size > 0 || [...runtime.nativePending.values()].some(pending => pending.status === 'pending')) throw nativeValidationError('原生会话仍有工作，不能删除', 409);
          if (action.confirmNativeId !== runtime.nativeId) throw nativeValidationError('删除确认目标不一致');
          const info = await this.nativeHistory.info(runtime.launchOpts.cwd, runtime.nativeId);
          if (info.revision !== action.revision) throw nativeValidationError('原生会话已改变，请刷新后重试', 409);
          current();
          // Close this writer before deleting its transcript. A failed/uncertain filesystem mutation
          // leaves the runtime closed; it must not silently recreate a possibly-deleted transcript.
          await this.dispose(sessionId);
        }
        result = await this.nativeHistory.mutate(runtime.launchOpts.cwd, runtime.nativeId, action);
        if (action.type === 'fork') {
          const fork = record(result);
          if (typeof fork['sessionId'] !== 'string') throw nativeError('Claude fork 返回缺少原生 sessionId', 502);
          // Preserve the SDK result and expose its real native identity through the durable receipt contract.
          current(true);
          return { ...fork, id: fork['sessionId'], nativeFork: { sourceNativeId: runtime.nativeId, nativeId: fork['sessionId'], cwd: runtime.launchOpts.cwd,
            ...(runtime.launchOpts.model === undefined ? {} : { model: runtime.launchOpts.model }),
            ...(runtime.launchOpts.reasoningEffort === undefined ? {} : { reasoningEffort: runtime.launchOpts.reasoningEffort }),
            ...(runtime.launchOpts.accessMode === undefined ? {} : { accessMode: runtime.launchOpts.accessMode }),
            ...(action.title === undefined ? {} : { title: action.title }), claudeConfiguration: runtime.configuration } satisfies NativeForkSession };
        }
        return result;
      case 'mcp-reconnect': result = await runtime.q.reconnectMcpServer(action.serverName); break;
      case 'mcp-toggle': result = await runtime.q.toggleMcpServer(action.serverName, action.enabled); break;
      case 'mcp-resource':
        if (!runtime.capabilities.includes('mcp_read_resource_v1')) throw nativeValidationError('原生 CLI 未声明 MCP resource 读取能力', 409);
        if (!action.uri.startsWith('ui://')) throw nativeValidationError('原生 MCP resource 仅允许 ui:// URI');
        result = await runtime.q.readMcpResource(action.serverName, action.uri); break;
      case 'reload-skills': result = await runtime.q.reloadSkills(); break;
      case 'reload-plugins': result = await runtime.q.reloadPlugins({ holdOnCacheImpact: action.holdOnCacheImpact }); break;
      case 'reload-output-styles': result = await runtime.q.reloadOutputStyles(); break;
      case 'background': result = await runtime.q.backgroundTasks(action.toolUseId); break;
      case 'stop-task': {
        const task = runtime.state.tasks.get(action.taskId);
        if (task === undefined || !canStopClaudeTask(task) || (task.runId ?? null) !== action.runId
          || runtime.nativeId !== '' && task.nativeSessionId !== undefined && task.nativeSessionId !== runtime.nativeId) throw nativeValidationError('任务已结束、身份待确认或 runId 已改变', 409);
        const runId = task.runId ?? null;
        await runtime.q.stopTask(action.taskId);
        const returned = { id: task.taskId, submitted: true, confirmed: false, taskId: task.taskId, runId, callReturnedAt: new Date().toISOString() };
        try { current(true); }
        catch (error) { throw Object.assign(error as Error, { nativeCallReturn: returned }); }
        return returned;
      }
      case 'refresh': {
        // The native usage control is explicitly experimental in this pinned SDK; preserve its label.
        const [usage, context] = await Promise.all([runtime.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), runtime.q.getContextUsage({ detail: 'summary' })]);
        current(true); runtime.state.usage = { usage, context, source: 'Claude SDK experimental usage', scope: 'session' }; result = runtime.state.usage; break;
      }
      case 'elicitation': case 'dialog': {
        const pending = runtime.nativePending.get(action.requestId);
        if (pending === undefined || pending.kind !== action.type || pending.status !== 'pending') throw nativeValidationError('原生交互已提交、取消或不存在', 409);
        let reply: ElicitationResult | UserDialogResult;
        if (action.type === 'elicitation') {
          const request = pending.payload as ElicitationRequest;
          if (request.mode === 'url' && action.action === 'accept' && elicitationUrl(request.url ?? '') === null) throw nativeValidationError('原生认证 URL 无效');
          reply = elicitationResult(request.mode === 'url' ? undefined : request.requestedSchema ?? { type: 'object' }, action.action, action.content);
        } else {
          const request = pending.payload as UserDialogRequest;
          const spec = this.options.dialogSpecs?.[request.dialogKind];
          if (action.behavior === 'completed') { if (spec === undefined) throw nativeValidationError('此原生 dialog 没有已验证 renderer'); spec.validateResult(action.result); }
          reply = action.behavior === 'completed' ? { behavior: 'completed', result: action.result } : { behavior: 'cancelled' };
        }
        if (!this.observeNative(runtime, runtime.launchOpts, { i: ++runtime.frameSeq, t: 0, dir: 'out', ch: `${action.type}-result`, frame: { requestId: action.requestId, result: reply } })) throw Object.assign(nativeError('原生交互未持久化', 503), { code: 'uncertain' });
        pending.status = 'submitted'; pending.resolve(reply);
        this.emit(sessionId, { type: 'item.update', itemKey: `claude-native-${action.requestId}`, data: { submission: 'sent' }, scope: 'session' });
        result = { submitted: true, confirmed: false, requestId: action.requestId }; break;
      }
    }
    current(true);
    return result ?? { applied: true, revision: this.nativeRevision(runtime) };
  }

  private async nativeCallback(sessionId: string, runtime: SessionRuntime | undefined, kind: 'elicitation' | 'dialog', payload: ElicitationRequest | UserDialogRequest, options: { signal: AbortSignal; requestId: string }): Promise<ElicitationResult | UserDialogResult> {
    const cancelled = kind === 'elicitation' ? { action: 'cancel' as const } : { behavior: 'cancelled' as const };
    if (runtime === undefined || runtime.retiring || runtime.closePromise !== undefined || this.sessions.get(sessionId) !== runtime || kind === 'dialog' && options.signal.aborted) {
      if (kind === 'dialog') throw nativeError('Claude 对话的运行实例或请求已结束，此客户端不能回应', 409);
      return cancelled;
    }
    const existing = runtime.nativePending.get(options.requestId);
    if (existing !== undefined) {
      if (existing.kind !== kind || JSON.stringify(existing.payload) !== JSON.stringify(payload)) {
        this.emit(sessionId, { type: 'item.complete', itemKey: `claude-native-conflict-${options.requestId}`, kind: 'notice', data: { level: 'warning', text: kind === 'dialog' ? 'Claude 原生对话 requestId 对应了冲突的内容，未回应冲突请求' : 'Claude 原生 requestId 对应了冲突的交互内容，已取消冲突请求', nativeType: 'native-interaction/conflict' }, scope: 'session' });
        if (kind === 'dialog') throw nativeError('Claude 原生对话 requestId 对应了冲突的内容', 409);
        return cancelled;
      }
      return existing.promise;
    }
    if (!this.observeNative(runtime, runtime.launchOpts, { i: ++runtime.frameSeq, t: 0, dir: 'in', ch: kind, frame: { requestId: options.requestId, payload } })) {
      if (kind === 'dialog') throw nativeError('Claude 原生对话记录未接受，此客户端不能回应', 503);
      return cancelled;
    }
    if (kind === 'dialog') {
      const dialog = payload as UserDialogRequest;
      const spec = this.options.dialogSpecs !== undefined && Object.hasOwn(this.options.dialogSpecs, dialog.dialogKind)
        ? this.options.dialogSpecs[dialog.dialogKind] : undefined;
      if (spec === undefined) {
        runtime.dialogRefusals ??= new Map();
        runtime.dialogRefusals.set(options.requestId, { requestId: options.requestId, payload: dialog, status: 'unsupported' });
        if (runtime.dialogRefusals.size > 128) runtime.dialogRefusals.delete(runtime.dialogRefusals.keys().next().value!);
        this.emit(sessionId, { type: 'item.complete', itemKey: `claude-native-${options.requestId}`, kind: 'notice', data: { level: 'warning', text: `Claude 原生对话 ${dialog.dialogKind} 未在此客户端声明，无法回应；请使用支持该类型的原生客户端`, nativeType: 'request_user_dialog/unsupported' }, native: { requestId: options.requestId, queryId: runtime.instanceId, payload }, scope: 'session' });
        // An undeclared renderer's error is discarded by the native control
        // contract. cancelled would settle another client's dialog instead.
        throw nativeError('此客户端未声明该 Claude 原生对话类型', 409);
      }
      try { spec.validateRequest(dialog.payload); } catch (cause) {
        runtime.dialogRefusals ??= new Map();
        runtime.dialogRefusals.set(options.requestId, { requestId: options.requestId, payload: dialog, status: 'invalid' });
        if (runtime.dialogRefusals.size > 128) runtime.dialogRefusals.delete(runtime.dialogRefusals.keys().next().value!);
        this.emit(sessionId, { type: 'item.complete', itemKey: `claude-native-${options.requestId}`, kind: 'notice', data: { level: 'warning', text: `Claude 原生对话 ${dialog.dialogKind} 的内容不符合此客户端的已验证合同，未回应`, nativeType: 'request_user_dialog/invalid' }, native: { requestId: options.requestId, queryId: runtime.instanceId, payload }, scope: 'session' });
        throw Object.assign(nativeError('Claude 原生对话内容不符合已验证合同', 400), { cause });
      }
    }
    let resolve: NativePending['resolve'] = () => undefined;
    const promise = new Promise<ElicitationResult | UserDialogResult>(res => { resolve = res; });
    const pending: NativePending = { requestId: options.requestId, kind, payload, status: 'pending', promise, resolve };
    runtime.nativePending.set(options.requestId, pending);
    if (kind === 'elicitation') {
      const request = payload as ElicitationRequest;
      const elicitation = request.mode === 'url' ? { kind: 'url' as const, serverName: request.serverName, url: request.url ?? '', elicitationId: request.elicitationId ?? options.requestId }
        : { kind: 'form' as const, serverName: request.serverName, schema: request.requestedSchema ?? { type: 'object' } };
      this.emit(sessionId, { type: 'item.complete', itemKey: `claude-native-${options.requestId}`, kind: 'question', data: {
        questionId: options.requestId, prompt: request.message, header: request.title, isSecret: schemaHasSecrets(request.requestedSchema), elicitation, status: 'pending',
      }, native: { requestId: options.requestId, payload }, scope: 'session' });
    } else this.emit(sessionId, { type: 'item.complete', itemKey: `claude-native-${options.requestId}`, kind: 'internal', data: { nativeType: 'request_user_dialog' }, native: { requestId: options.requestId, payload }, scope: 'session' });
    const abort = (): void => {
      pending.status = 'cancelled'; pending.resolve(cancelled);
      if (this.sessions.get(sessionId) === runtime) this.emit(sessionId, { type: 'item.cancel', itemKey: `claude-native-${options.requestId}`, scope: 'session' });
    };
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) abort();
    try {
      const result = await promise;
      if (runtime.retiring || runtime.closePromise !== undefined || this.sessions.get(sessionId) !== runtime) {
        if (kind === 'dialog') throw nativeError('Claude 对话的运行实例已结束，此客户端不能回应', 409);
        return cancelled;
      }
      return result;
    } finally {
      options.signal.removeEventListener('abort', abort);
      // Keep recent receipts for reinitialize redelivery; never submit an already-resolved request twice.
      if (runtime.nativePending.size > 128) for (const [id, item] of runtime.nativePending) if (item.status !== 'pending') { runtime.nativePending.delete(id); if (runtime.nativePending.size <= 128) break; }
    }
  }

  private finishGeneration(runtime: SessionRuntime): void {
    if (runtime.generationStartedAt === null) return;
    runtime.generationMs += Math.max(1, this.now() - runtime.generationStartedAt);
    runtime.generationStartedAt = null;
  }

  private waitForDecision(runtime: SessionRuntime, id: string, kind: 'approval' | 'question', toolName: string, input: Record<string, unknown>, signal: AbortSignal, approvalOptionIds?: string[]): Promise<Parameters<PendingInteraction['resolve']>[0]> {
    const group = kind === 'question' ? runtime.questionGroups.get(id) : undefined;
    return new Promise(resolve => {
      const abort = () => pending.resolve({ approved: false, optionId: 'cancel' });
      const pending: PendingInteraction = { kind, toolName, input, group, approvalOptionIds, resolve(decision) {
        if (runtime.pending.get(id) !== pending) return;
        runtime.pending.delete(id);
        signal.removeEventListener('abort', abort);
        if (group) {
          group.submitted = decision.approved;
          group.cancelled = !decision.approved;
        }
        resolve(decision);
      } };
      runtime.pending.set(id, pending);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  // ---------- canUseTool：审批与提问都从这里来 ----------

  /** 把当前任务列表发给前端（F19：任务面板） */
  private emitTaskPanel(sessionId: string, runtime: SessionRuntime): void {
    const items = [...runtime.state.plans.values()].map(task => ({ text: task.text, status: task.status }));
    this.emit(sessionId, {
      type: 'item.complete',
      itemKey: `plan-tasks-${runtime.frameSeq}`,
      kind: 'plan',
      data: { items },
    });
  }

  private async handleCanUseTool(
    sessionId: string,
    toolName: string,
    input: Record<string, unknown>,
    options: ClaudePermissionOptions & PermissionIdentityOptions,
  ): Promise<PermissionResult> {
    const runtime = this.require(sessionId);
    const proposal = permissionProposal(options);
    if (!this.observeNative(runtime, runtime.launchOpts, { i: ++runtime.frameSeq, t: 0, dir: 'in', ch: 'canUseTool', frame: { toolName, input, toolUseID: options.toolUseID, ...(options.requestId === undefined ? {} : { requestId: options.requestId, queryGeneration: runtime.generation }),
      ...(options.agentID === undefined ? {} : { agentID: options.agentID }),
      ...(options.suggestions === undefined ? {} : { suggestions: structuredClone(options.suggestions) }),
      ...(options.suppressAlwaysAllowRule === undefined ? {} : { suppressAlwaysAllowRule: options.suppressAlwaysAllowRule }),
      ...(options.defaultToNo === undefined ? {} : { defaultToNo: options.defaultToNo }),
    } })) return { behavior: 'deny', message: 'WebDCC 原生交互未持久化' };
    if (options.requestId !== undefined && (typeof options.requestId !== 'string' || options.requestId.length === 0)) return { behavior: 'deny', message: 'Claude 原生 requestId 无效' };
    const controlId = options.requestId === undefined ? undefined : `claude-control:${runtime.generation}:${encodeURIComponent(options.requestId)}`;
    const id = toolName === 'AskUserQuestion'
      ? controlId ?? options.toolUseID ?? `q-${this.generations.get(sessionId) ?? 1}-${runtime.frameSeq + 1}`
      : `${sessionId}:${controlId ?? options.toolUseID ?? `tool-${this.generations.get(sessionId) ?? 1}-${runtime.frameSeq + 1}`}`;
    if (controlId !== undefined && runtime.permissionRequestIds.has(controlId) || runtime.pending.has(id) || runtime.questionGroups.has(id)) {
      this.emit(sessionId, { type: 'item.complete', itemKey: `claude-control-conflict-${runtime.frameSeq}`, kind: 'notice', data: { level: 'warning', text: 'Claude 原生交互身份重复，已拒绝重复请求并保留原请求', nativeType: 'canUseTool/duplicate' }, scope: 'session' });
      return { behavior: 'deny', message: 'Claude 原生交互身份重复' };
    }
    if (controlId !== undefined) runtime.permissionRequestIds.add(controlId);
    if (options.signal.aborted) return { behavior: 'deny', message: 'Claude 原生交互已取消' };
    if (toolName === 'AskUserQuestion') {
      const questions = (input['questions'] as Record<string, unknown>[]) ?? [];
      const questionId = id;
      const items: EventData['question'][] = questions.map((question, index) => ({
          questionId: `${questionId}:${index}`,
          groupId: questionId,
          prompt: String(question['question'] ?? '请回答'),
          ...(question['header'] === undefined ? {} : { header: String(question['header']) }),
          options: ((question['options'] as Record<string, unknown>[]) ?? []).map((option) => ({
            id: String(option['label'] ?? ''),
            label: String(option['label'] ?? ''),
            ...(option['description'] === undefined ? {} : { description: String(option['description']) }),
          })),
          multiSelect: question['multiSelect'] === true,
          isSecret: question['isSecret'] === true,
          allowsFreeText: true,
          ...(options.toolUseID === undefined ? {} : { toolCallId: options.toolUseID }),
      }));
      const toolUseID = options.toolUseID ?? questionId;
      const origin = runtime.toolItems.questionOrigin(toolUseID, options.agentID);
      const group: QuestionGroup = {
        id: questionId, items, toolUseID, submitted: false, generation: runtime.generation,
        nativeSessionId: origin?.nativeSessionId ?? (runtime.nativeId || undefined),
        userMessageId: origin?.userMessageId ?? runtime.currentUserMessageId,
        parentToolUseId: origin?.parentToolUseId, agentId: options.agentID ?? origin?.agentId,
      };
      runtime.questionGroups.set(questionId, group);
      const groups = runtime.questionsByTool.get(toolUseID) ?? new Set<QuestionGroup>();
      groups.add(group);
      runtime.questionsByTool.set(toolUseID, groups);
      const questionPromise = this.waitForDecision(runtime, questionId, 'question', toolName, input, options.signal);
      for (const [index, data] of items.entries()) {
        if (runtime.questionGroups.get(questionId) !== group) break;
        this.emit(sessionId, { type: 'item.complete', itemKey: `question-${questionId}-${index}`, kind: 'question', data });
      }
      const decision = await questionPromise;
      if (!decision.approved) return { behavior: 'deny', message: '用户取消问题', interrupt: true };
      const answers = decision.answers ?? {};
      return { behavior: 'allow', updatedInput: { ...input, answers } } as PermissionResult;
    }

    const isPlanMode = toolName === 'ExitPlanMode';
    const approvalId = id;
    const decisionPromise = this.waitForDecision(runtime, approvalId, 'approval', toolName, input, options.signal, proposal.options.map(option => option.id));
    this.emit(sessionId, {
      type: 'item.complete',
      itemKey: `approval-${approvalId}`,
      kind: 'approval.request',
      data: {
        approvalId,
        title: isPlanMode
          ? 'Claude Code 提交计划'
          : String(input['command'] ?? input['file_path'] ?? input['path'] ?? '') === ''
            ? toolName
            : `${toolName} · ${String(input['command'] ?? input['file_path'] ?? input['path'])}`,
        detail: proposal.suggestions === undefined ? JSON.stringify(input, null, 2).slice(0, 2000) : JSON.stringify({ input, nativePermissionSuggestions: proposal.suggestions }, null, 2),
        tool: toolName,
        ...(isPlanMode
          ? { planMarkdown: String(input['plan'] ?? input['planMarkdown'] ?? input['content'] ?? JSON.stringify(input, null, 2)) }
          : {}),
        options: proposal.options,
      },
    });
    const decision = await decisionPromise;
    if (decision.approved) return { behavior: 'allow', updatedInput: input, ...(decision.optionId === 'allow-native-suggestions' && proposal.suggestions !== undefined ? { updatedPermissions: proposal.suggestions } : {}) };
    return { behavior: 'deny', message: '用户拒绝', interrupt: true } as PermissionResult;
  }

  // ---------- SDK 消息 → 我方事件 ----------

  private onSdkMessage(sessionId: string, message: SDKMessage): void {
    const runtime = this.sessions.get(sessionId);
    if (runtime === undefined) return;

    if ((message.type === 'assistant' || message.type === 'stream_event') && message.parent_tool_use_id == null
      && message.user_message_uuid !== undefined) runtime.currentUserMessageId = message.user_message_uuid;

    const operational = claudeOperationalEvent(message);
    if (operational) {
      this.emit(sessionId, { type: 'item.complete', itemKey: `claude-operational-${message.uuid ?? runtime.frameSeq}`, ...operational, native: message });
      return;
    }

    switch (message.type) {
      case 'conversation_reset': {
        if (typeof message.new_conversation_id !== 'string' || message.new_conversation_id.length === 0 || typeof message.uuid !== 'string' || message.uuid.length === 0) {
          this.emit(sessionId, { type: 'item.complete', itemKey: `invalid-reset-${runtime.frameSeq}`, kind: 'unknown', data: { nativeType: message.type }, native: message, scope: 'session' });
          return;
        }
        runtime.resetUuids ??= new Set();
        if (!runtime.resetUuids.has(message.uuid)) {
          runtime.resetUuids.add(message.uuid);
          runtime.conversationId = message.new_conversation_id;
          runtime.content = new ClaudeContentReducer(runtime.frameSeq);
        }
        this.emit(sessionId, { type: 'item.complete', itemKey: `conversation-reset-${message.uuid}`, kind: 'notice', scope: 'session', native: message,
          data: { level: 'info', text: '已开始新的对话', nativeType: 'conversation_reset', contextReset: {
            id: message.new_conversation_id, uuid: message.uuid,
            ...(message.trigger === undefined ? {} : { trigger: message.trigger }),
            ...(message.user_message_uuid === undefined ? {} : { userMessageUuid: message.user_message_uuid }),
            ...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
          } } });
        return;
      }
      case 'system': {
        if (!runtime.state.system(message)) {
          this.emit(sessionId, { type: 'item.complete', itemKey: `claude-task-stale-${runtime.frameSeq}`, kind: 'internal',
            data: { nativeType: `system/${message.subtype}/stale-run` }, native: message, scope: 'session' });
          return;
        }
        // Once the native level signal is available, edges are presentation
        // only: their ordering relative to snapshots is unspecified.
        if (message.subtype === 'background_tasks_changed') {
          runtime.hasBackgroundSnapshot = true;
          runtime.backgroundTasks = new Map(message.tasks.map(task => [task.task_id, task.run_id]));
        }
        if (!runtime.hasBackgroundSnapshot && (message.subtype === 'task_started' || message.subtype === 'task_progress')) {
          const current = runtime.backgroundTasks.get(message.task_id);
          if (!runtime.backgroundTasks.has(message.task_id) || message.run_id !== undefined && (current === undefined || message.run_id >= current)) runtime.backgroundTasks.set(message.task_id, message.run_id);
        }
        if (!runtime.hasBackgroundSnapshot && message.subtype === 'task_notification') {
          const current = runtime.backgroundTasks.get(message.task_id);
          if (message.run_id === current) runtime.backgroundTasks.delete(message.task_id);
        }
        if (message.subtype === 'init') {
          runtime.nativeId = message.session_id;
          this.emit(sessionId, { type: 'native-id', nativeId: message.session_id });
          runtime.slashCommands = message.slash_commands ?? [];
          runtime.terminalSlashCommands = message.terminal_slash_commands ?? [];
          runtime.model = message.model;
          runtime.capabilities = message.capabilities ?? [];
        }
        if ((message.subtype === 'init' || message.subtype === 'status') && typeof message.permissionMode === 'string') this.emit(sessionId, { type: 'permissions', observation: { effective: message.permissionMode, source: `system/${message.subtype}`, scope: 'query', policy: { permissionMode: message.permissionMode } } });
        const event = claudeSystemEvent(message, runtime.frameSeq, 'task_id' in message ? runtime.state.tasks.get(message.task_id) : undefined);
        this.emit(sessionId, message.subtype === 'init' && event.type === 'item.complete'
          ? { ...event, data: { ...record(event.data), claudeTaskRuntime: { id: runtime.instanceId, state: 'started' } }, scope: 'session' } : event);
        if (message.subtype === 'init' && runtime.startupAccepted) this.acceptConfiguration(sessionId, runtime);
        return;
      }
      case 'stream_event': {
        if (message.event.type === 'content_block_start' || message.event.type === 'content_block_delta') runtime.generationStartedAt ??= this.now();
        for (const event of runtime.content.stream(message)) this.emit(sessionId, event);
        return;
      }
      case 'assistant': {
        this.finishGeneration(runtime);
        const reduced = runtime.content.assistant(message, (block, identity) => {
          const toolId = String(block['id'] ?? '');
          if (toolId === '') return [{ type: 'item.complete', itemKey: `${identity.itemKey}-unknown`, kind: 'unknown',
            data: { nativeType: 'assistant/content/tool_use/invalid', claudeBlock: identity.claudeBlock }, native: message }];
          const name = String(block['name'] ?? '');
          const mappedKind = toolKind(name);
          const kind = mappedKind === 'question' ? 'tool.call' : mappedKind;
          const rawInput = (block['input'] ?? {}) as Record<string, unknown>;
          const data: EventData[EventKind] =
            kind === 'command'
              ? { command: String(rawInput['command'] ?? ''), status: 'running' }
              : kind === 'file.read'
                ? { path: String(rawInput['file_path'] ?? rawInput['pattern'] ?? '') }
                : kind === 'file.change' ? { changes: buildFileChanges(name, rawInput), status: 'running' }
                : { name, input: rawInput, status: 'running' };
          const itemKey = `${identity.itemKey}-tool`;
          const nativeData = { ...data, ...(kind === 'tool.call' ? { claudeToolUseId: toolId } : {}), claudeBlock: { ...identity.claudeBlock, queryId: runtime.instanceId },
            ...(identity.claudeActor === undefined ? {} : { claudeActor: identity.claudeActor }) };
          if (message.aborted === true) return [{ type: 'item.complete', itemKey, kind: 'tool.call',
            data: { name, input: rawInput, status: 'unknown', incomplete: true, claudeToolUseId: toolId, claudeBlock: nativeData.claudeBlock,
              ...(identity.claudeActor === undefined ? {} : { claudeActor: identity.claudeActor }) }, native: message }];
          runtime.toolItems.add({ itemKey, toolId, kind, data: nativeData, name, input: rawInput,
            nativeSessionId: message.session_id, parentToolUseId: message.parent_tool_use_id ?? null,
            agentId: message.agent_id, userMessageId: message.user_message_uuid });
          return [{ type: 'item.start', itemKey, kind, data: nativeData, native: message }];
        });
        for (const event of reduced.events) this.emit(sessionId, event);
        return;
      }
      case 'user': {
        const content = (message.message?.content ?? []) as unknown as Record<string, unknown>[];
        for (const [blockIndex, block] of content.entries()) {
          if (block['type'] !== 'tool_result') continue;
          const toolId = String(block['tool_use_id'] ?? '');
          const parent = message.parent_tool_use_id ?? null;
          const item = runtime.toolItems.take(toolId, parent, message.session_id);
          const nativeSessionId = message.session_id ?? (typeof item === 'string' ? undefined : item.nativeSessionId);
          const agentId = ('agent_id' in message ? message.agent_id : undefined) ?? (typeof item === 'string' ? undefined : item.agentId);
          const matches = [...runtime.questionsByTool.get(toolId) ?? []].filter(group => {
            if (group.generation !== runtime.generation || item === 'ambiguous') return false;
            if (nativeSessionId !== undefined && group.nativeSessionId !== undefined && group.nativeSessionId !== nativeSessionId) return false;
            if (typeof item !== 'string' && item.userMessageId !== undefined && group.userMessageId !== undefined && item.userMessageId !== group.userMessageId) return false;
            if (group.agentId !== undefined && agentId !== undefined && group.agentId !== agentId) return false;
            if (group.parentToolUseId !== undefined) return group.parentToolUseId === parent;
            return group.agentId === undefined ? parent === null && agentId === undefined : parent !== null || agentId === group.agentId;
          });
          for (const group of matches) {
            const rejected = group.cancelled === true && block['is_error'] === true;
            const ambiguous = matches.length > 1;
            this.settleQuestionGroup(sessionId, runtime, group, !ambiguous && group.submitted && block['is_error'] !== true ? 'answered' : 'skipped', message,
              ambiguous || block['is_error'] === true && !rejected ? 'outcome-unknown' : group.submitted || rejected ? 'native-acknowledged' : 'external');
          }
          if (typeof item === 'string') {
            if (matches.length === 0) this.emit(sessionId, { type: 'item.complete', itemKey: `claude-tool-result:${runtime.instanceId}:${message.uuid ?? runtime.frameSeq}:${blockIndex}`,
              kind: 'unknown', data: { nativeType: `user/tool_result/${item}` }, native: message });
            continue;
          }
          const output = typeof block['content'] === 'string' ? block['content'] : JSON.stringify(block['content']);
          const blockOrigin = claudeBlockOrigin(item);
          const failed = block['is_error'] === true || item.name === 'TaskUpdate' && record(message.tool_use_result)['success'] === false;
          const child = runtime.outputOrigins.has(item.itemKey) || claudeOutputOrigin({ native: message }) !== undefined;
          if (!child && runtime.state.toolResult(item.name, item.input, message.tool_use_result, failed)) this.emitTaskPanel(sessionId, runtime);
          if (!child && item.name === 'TodoWrite' && !failed) {
            const todos = record(message.tool_use_result)['newTodos'];
            if (Array.isArray(todos)) this.emit(sessionId, { type: 'item.complete', itemKey: `${item.itemKey}-plan`, kind: 'plan', data: {
              items: todos.map(value => record(value)).filter(todo => typeof todo['content'] === 'string' && ['pending', 'in_progress', 'completed'].includes(String(todo['status']))).map(todo => ({ text: todo['content'], status: todo['status'] })),
            }, native: message });
          }
          if (item.kind === 'command') {
            this.emit(sessionId, {
              type: 'item.complete',
              itemKey: item.itemKey,
              kind: 'command',
              data: { ...(item.data as EventData['command']), status: block['is_error'] === true ? 'failed' : 'completed', outputTail: output.slice(-4000) },
              native: message,
            });
          } else if (item.kind === 'file.read') {
            this.emit(sessionId, { type: 'item.complete', itemKey: item.itemKey, kind: 'file.read',
              data: { ...(item.data as EventData['file.read']), status: failed ? 'failed' : 'completed', ...(failed ? { error: output } : {}), ...(child ? { output } : {}) }, native: message });
          } else if (item.kind === 'file.change') {
            this.emit(sessionId, {
              type: 'item.complete',
              itemKey: item.itemKey,
              kind: 'file.change',
              data: { changes: failed ? [] : buildFileChanges(item.name, item.input), status: failed ? 'failed' : 'completed',
                ...(blockOrigin === undefined ? {} : { claudeBlock: blockOrigin }),
                ...(failed ? { path: String(item.input['file_path'] ?? item.input['path'] ?? ''), error: output } : {}), ...(child ? { output } : {}) },
              native: message,
            });
          } else {
            this.emit(sessionId, {
              type: 'item.complete',
              itemKey: item.itemKey,
              kind: item.kind,
              data: { ...(item.data as EventData['tool.call']), status: failed ? 'failed' : 'completed', output },
              native: message,
            });
          }
        }
        return;
      }
      case 'result': {
        // One SDK turn may consume several queued sends. Older producers may
        // omit the echo altogether. A main result never owns a child callback.
        const turnIds = new Set(message.user_message_uuids);
        if (message.user_message_uuid !== undefined) turnIds.add(message.user_message_uuid);
        const ownsTurn = (id?: string) => id === undefined || turnIds.size === 0 || turnIds.has(id);
        for (const group of [...runtime.questionGroups.values()]) {
          if (group.generation !== runtime.generation || group.agentId !== undefined || group.parentToolUseId != null) continue;
          if (group.nativeSessionId !== undefined && message.session_id !== undefined && group.nativeSessionId !== message.session_id) continue;
          if (ownsTurn(group.userMessageId)) this.settleQuestionGroup(sessionId, runtime, group, 'skipped', message, 'outcome-unknown');
        }
        if (ownsTurn(runtime.currentUserMessageId)) {
          runtime.currentUserMessageId = undefined;
          runtime.turnActive = message.queued_turn_count !== undefined && message.queued_turn_count > 0;
        }
        for (const event of runtime.content.flush(message.session_id, { ...message, ownsTurn })) this.emit(sessionId, event);
        const result = message as unknown as { subtype?: string; is_error?: boolean; duration_ms?: number; total_cost_usd?: number; modelUsage?: Record<string, unknown>; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
        runtime.state.usage = { scope: 'session', source: 'Claude result cumulative modelUsage', totalCostUsd: result.total_cost_usd, modelUsage: result.modelUsage, mainLoopTurnUsage: result.usage };
        const structured = claudeResultOutput(message, runtime.instanceId, runtime.nativeOptions.outputFormat !== undefined);
        if (structured !== undefined) {
          if (Object.hasOwn(structured, 'value')) runtime.state.structuredOutput = structured.value;
          const resultId = structured.nativeResultId ?? `frame-${runtime.frameSeq}`;
          this.emit(sessionId, { type: 'item.complete', itemKey: `claude-output:${runtime.instanceId}:${resultId}`,
            kind: 'structured.output', data: structured, native: message });
        }
        this.finishGeneration(runtime);
        const generationMs = runtime.generationMs > 0 ? runtime.generationMs : undefined;
        runtime.generationMs = 0;
        const resultText = (message as unknown as { result?: unknown }).result;
        const aborted = message.terminal_reason === 'aborted_streaming' || message.terminal_reason === 'aborted_tools';
        if (result.is_error === true && !aborted) this.emit(sessionId, { type: 'item.complete', itemKey: `result-error-${runtime.frameSeq}`, kind: 'error', data: { message: 'errors' in message && message.errors.length > 0 ? message.errors.join('\n') : 'Claude 原生执行失败' }, native: message });
        if (typeof resultText === 'string' && resultText !== '') {
          this.emit(sessionId, { type: 'item.complete', itemKey: `result-${runtime.frameSeq}`, kind: 'assistant.message', data: { text: resultText, nativePhase: 'final_result' }, native: message });
        }
        this.emit(sessionId, {
          type: 'turn.end',
          status: aborted ? 'interrupted' : result.is_error === true ? 'failed' : 'completed',
          ...(result.usage === undefined
            ? {}
            : { usage: { inputTokens: result.usage.input_tokens, outputTokens: result.usage.output_tokens, cacheReadInputTokens: result.usage.cache_read_input_tokens, cacheCreationInputTokens: result.usage.cache_creation_input_tokens, scope: 'turn', ...(generationMs === undefined ? {} : { generationMs }) } }),
          native: result,
        });
        return;
      }
      case 'auth_status':
        runtime.state.auth = message;
        this.emit(sessionId, { type: 'item.complete', itemKey: `claude-auth-${runtime.frameSeq}`, kind: 'internal', data: { nativeType: 'auth_status' }, native: message, scope: 'session' });
        return;
      case 'rate_limit_event':
        runtime.state.rateLimit = message;
        this.emit(sessionId, { type: 'item.complete', itemKey: `claude-rate-limit-${runtime.frameSeq}`, kind: 'internal', data: { nativeType: 'rate_limit_event' }, native: message, scope: 'session' });
        return;
      default:
        this.emit(sessionId, { type: 'item.complete', itemKey: `unknown-sdk-${runtime.frameSeq}`, kind: 'unknown', data: { nativeType: message.type }, native: message });
        return;
    }
  }

  private settleQuestionGroup(sessionId: string, runtime: SessionRuntime, group: QuestionGroup, status: 'answered' | 'skipped', native: unknown,
    resolution: NonNullable<EventData['question']['resolution']>): void {
    if (this.sessions.get(sessionId) !== runtime || runtime.questionGroups.get(group.id) !== group) return;
    runtime.questionGroups.delete(group.id);
    const groups = runtime.questionsByTool.get(group.toolUseID);
    groups?.delete(group);
    if (groups?.size === 0) runtime.questionsByTool.delete(group.toolUseID);
    const pending = runtime.pending.get(group.id);
    if (pending?.group === group) pending.resolve({ approved: false, optionId: 'cancel' });
    for (const data of group.items) this.emit(sessionId, { type: 'item.complete', itemKey: `question-resolved-${data.questionId}`, kind: 'question',
      data: { ...data, status, resolution, ...(status === 'skipped' && resolution === 'native-acknowledged' ? { outcome: 'cancel' as const } : {}) }, native });
  }
}

export { userMessage };
