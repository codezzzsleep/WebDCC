import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AccessModeOption, AdapterEvent, AgentAdapter, ApprovalDecision, CreateOpts, EventKind, LaunchSpec, ModelOption, NativeHistoryRecord, ProbeResult, RuntimeIdentity, SlashCommand, UserInput } from '@webdcc/protocol';
import { antigravityExecutorError, stableAtLeast, traceFrame } from '@webdcc/protocol';
import { AcpConnection, AcpError, record, type Frame } from './rpc.js';

export const ANTIGRAVITY_VERSION = '1.5.29';
const exec = promisify(execFile);
interface Permission { id: unknown; options: Set<string> }
interface Session {
  opts: CreateOpts; rpc: AcpConnection; nativeId?: string; turnId?: string; envelopeId?: number;
  items: Map<string, { kind: EventKind; data: Frame }>; permissions: Map<string, Permission>;
  loading: boolean; history: NativeHistoryRecord[]; historySeq: number; capabilities: Frame;
  modes: AccessModeOption[]; configOptions: Frame[]; commands: SlashCommand[]; disposed: boolean; itemSequence: number;
}
export interface AntigravitySettings { command?: string; args?: string[]; env?: NodeJS.ProcessEnv; apiKeyAuth?: boolean }

/** The official CLI owns prompts, tools, authentication, MCP and native history. */
export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity' as const;
  readonly kind = 'real' as const;
  private readonly sessions = new Map<string, Session>();
  private listeners: ((sessionId: string, event: AdapterEvent) => void)[] = [];
  private models: ModelOption[] = [];
  private modes: AccessModeOption[] = [];
  private metadata?: { until: number; result: Promise<ProbeResult> };
  constructor(private readonly settings: AntigravitySettings = {}) {}
  private get command(): string { return this.settings.command ?? process.env['WDCC_ANTIGRAVITY_BIN'] ?? 'agy'; }
  private get env(): NodeJS.ProcessEnv { return { ...process.env, ...this.settings.env }; }
  continuationProfile(): string { return join(this.env['HOME'] ?? homedir(), '.gemini', 'antigravity-cli'); }

  probe(): Promise<ProbeResult> {
    if (this.metadata !== undefined && this.metadata.until > Date.now()) return this.metadata.result;
    const result = this.inspect(); this.metadata = { until: Date.now() + 60_000, result }; return result;
  }
  private async inspect(): Promise<ProbeResult> {
    let version: string;
    try { const output = await exec(this.command, [...(this.settings.args ?? []), '--version'], { env: this.env, timeout: 10_000, maxBuffer: 64 * 1024 }); version = output.stdout.trim().replace(/^(?:agy\s+)?v?/i, ''); }
    catch { return { installed: false, pinnedVersion: ANTIGRAVITY_VERSION, auth: 'unknown', notes: ['服务器上未安装 Antigravity CLI；安装官方 agy 或设置 WDCC_ANTIGRAVITY_BIN'] }; }
    const base = { installed: true, version, pinnedVersion: ANTIGRAVITY_VERSION, compatible: stableAtLeast(version, ANTIGRAVITY_VERSION), supportedVersions: [`稳定版 ≥ ${ANTIGRAVITY_VERSION}`] };
    if (!base.compatible) return { ...base, auth: 'unknown', notes: ['此 Antigravity CLI 版本尚未完成 ACP 兼容性验证'] };
    const cwd = await mkdtemp(join(tmpdir(), 'webdcc-antigravity-probe-'));
    const rpc = this.connection(cwd, {}, frame => {
      if (frame['id'] !== undefined) void rpc.reject(frame['id'], -32601, 'Metadata discovery does not provide client tools').catch(() => undefined);
    });
    try {
      const init = await this.initialize(rpc);
      const session = await rpc.request('session/new', { cwd, mcpServers: [] });
      this.catalog(session, record(init['agentCapabilities']));
      if (record(record(init['agentCapabilities'])['sessionCapabilities'])['close'] !== undefined) await rpc.request('session/close', { sessionId: session['sessionId'] });
      return { ...base, auth: 'ok' };
    } catch (error) {
      const missing = error instanceof AcpError && (error.code === -32000 || (error.code === -32602 && /GEMINI_API_KEY is not set/i.test(error.message)));
      return { ...base, auth: missing ? 'missing' : 'unknown', notes: [missing ? '请配置 Gemini API Provider' : 'Antigravity ACP 元数据读取失败，请检查 API 配置和运行状态'] };
    } finally { rpc.stop(); await rm(cwd, { recursive: true, force: true }); }
  }

  async listModels(providerId: string | null): Promise<ModelOption[]> {
    if (providerId !== null) return [];
    await this.probe(); return this.models;
  }
  accessModes(): AccessModeOption[] {
    return this.modes.length > 0 ? this.modes : [{ id: 'default', label: 'Default', source: 'Antigravity ACP', scope: 'session' }];
  }
  buildLaunchSpec(opts: CreateOpts): LaunchSpec {
    if (opts.providerId !== null || opts.provider != null) {
      const provider = opts.provider;
      if (!provider || provider.id !== opts.providerId || !provider.protocols.includes('gemini-api') || !provider.apiKey?.trim()) throw new Error('Antigravity 需要 Gemini API Key 或原生模型配置');
      const url = new URL(provider.endpoints?.['gemini-api'] ?? provider.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Gemini API 地址无效');
      return { command: this.command, args: [...(this.settings.args ?? []), '--settings', JSON.stringify({ modelProvider: 'gemini' }), 'acp', '--disable-telemetry'], env: { GEMINI_API_KEY: provider.apiKey, GOOGLE_GEMINI_BASE_URL: url.href.replace(/\/$/, '') } };
    }
    return { command: this.command, args: [...(this.settings.args ?? []), 'acp', '--process-per-session'], env: {} };
  }
  private connection(cwd: string, opts: Partial<CreateOpts>, incoming: (frame: Frame) => void, closed: (error: Error) => void = () => undefined): AcpConnection {
    let sequence = 0; const started = Date.now();
    const launch = this.buildLaunchSpec({ sessionId: '', cwd, providerId: null, ...opts });
    return new AcpConnection(launch.command ?? this.command, launch.args ?? [], cwd, { ...this.env, ...launch.env }, incoming, (dir, frame) => {
      const captured = { i: ++sequence, t: Date.now() - started, dir, ch: 'rpc', frame };
      traceFrame(opts.traceSink, captured);
      const receipt = opts.nativeEvents?.record(captured);
      const session = opts.sessionId === undefined ? undefined : this.sessions.get(opts.sessionId);
      if (session !== undefined) session.envelopeId = receipt?.envelopeId;
    }, closed);
  }
  private async initialize(rpc: AcpConnection, provider = false): Promise<Frame> {
    const init = await rpc.request('initialize', { protocolVersion: 1, clientInfo: { name: 'webdcc', version: '0.0.0' }, clientCapabilities: {} });
    if (init['protocolVersion'] !== 1) throw new Error('Antigravity ACP protocol version is incompatible');
    const hasApiKeyAuth = Array.isArray(init['authMethods']) && init['authMethods'].some(method => record(method)['id'] === 'gemini-api-key');
    // The CLI launcher may supply a key itself. Do not require it to be visible
    // in the parent process. Missing credentials are a setup state on probe.
    if (provider || (this.settings.apiKeyAuth || Boolean(this.env['GEMINI_API_KEY']?.trim())) && hasApiKeyAuth) {
      if (!hasApiKeyAuth) throw new Error('Antigravity 未声明 Gemini API Key 认证');
      await rpc.notify('initialized', {});
      await rpc.request('authenticate', { methodId: 'gemini-api-key' });
    }
    return init;
  }
  private catalog(result: Frame, capabilities?: Frame): void {
    const modelState = record(result['models']);
    const thought = (Array.isArray(result['configOptions']) ? result['configOptions'].map(record) : []).find(option => option['category'] === 'thought_level' || option['id'] === 'thought_level');
    const efforts = Array.isArray(thought?.['options']) ? thought['options'].map(record).flatMap(option => typeof option['value'] === 'string' ? [option['value']] : []) : [];
    const hasPromptCapabilities = capabilities?.['promptCapabilities'] !== undefined;
    const promptCapabilities = record(capabilities?.['promptCapabilities']);
    const inputModalities: ('text' | 'image' | 'audio')[] | undefined = hasPromptCapabilities
      ? ['text', ...(promptCapabilities['image'] === true ? ['image' as const] : []), ...(promptCapabilities['audio'] === true ? ['audio' as const] : [])]
      : undefined;
    const available = modelState['availableModels'];
    if (Array.isArray(available)) this.models = available.map(value => {
      const model = record(value); return { id: String(model['modelId']), label: String(model['name'] ?? model['modelId']),
        ...(typeof model['description'] === 'string' ? { description: model['description'] } : {}),
        ...(inputModalities === undefined ? {} : { inputModalities }),
        ...(model['modelId'] === modelState['currentModelId'] && efforts.length > 0 ? { reasoningEfforts: efforts, ...(typeof thought?.['currentValue'] === 'string' ? { defaultReasoningEffort: thought['currentValue'] } : {}) } : {}),
        isDefault: model['modelId'] === modelState['currentModelId'], source: 'Antigravity ACP' };
    }).filter(model => model.id !== 'undefined');
    const modes = record(result['modes'])['availableModes'];
    if (Array.isArray(modes)) this.modes = modes.map(value => { const mode = record(value); return { id: String(mode['id']), label: String(mode['name'] ?? mode['id']), source: 'Antigravity ACP', scope: 'session' as const }; });
  }
  onEvent(cb: (sessionId: string, event: AdapterEvent) => void): void { this.listeners.push(cb); }
  bindRuntime(sessionId: string, identity: RuntimeIdentity): void { const session = this.sessions.get(sessionId); if (session !== undefined) session.opts.runtime = identity; }
  private emit(sessionId: string, event: AdapterEvent): void {
    const session = this.sessions.get(sessionId);
    if (session?.disposed) return;
    const enriched = { ...event, ...(session?.opts.runtime === undefined ? {} : { runtime: session.opts.runtime }), ...(session?.envelopeId === undefined ? {} : { nativeEnvelopeId: session.envelopeId }) } as AdapterEvent;
    if (session?.loading) {
      session.history.push({ nativeSeq: ++session.historySeq, at: new Date().toISOString(), native: 'native' in event ? event.native : undefined, events: [enriched as Exclude<AdapterEvent, { type: 'history' }>] });
      return;
    }
    for (const listener of this.listeners) listener(sessionId, enriched);
  }
  private session(sessionId: string): Session {
    const session = this.sessions.get(sessionId); if (session === undefined || session.disposed) throw new Error('Antigravity 会话未连接'); return session;
  }
  async create(opts: CreateOpts): Promise<{ nativeId: string }> { const session = await this.open(opts); return { nativeId: session.nativeId! }; }
  async resume(opts: CreateOpts & { nativeId: string }): Promise<void> { await this.open(opts, opts.nativeId); }
  private async open(opts: CreateOpts, nativeId?: string): Promise<Session> {
    if (this.sessions.has(opts.sessionId)) throw new Error('Antigravity 会话已连接');
    const rpc = this.connection(opts.cwd, opts, frame => this.incoming(opts.sessionId, frame), error => {
      const session = this.sessions.get(opts.sessionId); if (session !== undefined && !session.disposed) this.emit(opts.sessionId, { type: 'transport.closed', reason: error.message, activeWork: session.turnId !== undefined });
    });
    const session: Session = { opts, rpc, nativeId, items: new Map(), permissions: new Map(), loading: nativeId !== undefined, history: [], historySeq: 0, capabilities: {}, modes: [], configOptions: [], commands: [], disposed: false, itemSequence: 0 };
    this.sessions.set(opts.sessionId, session);
    try {
      const init = await this.initialize(rpc, opts.providerId !== null); session.capabilities = record(init['agentCapabilities']);
      const nativeVersion = record(init['agentInfo'])['version'];
      if (rpc.process.pid !== undefined && typeof nativeVersion === 'string') opts.onManagedProcess?.(rpc.process.pid, this.continuationProfile(), nativeVersion);
      if (nativeId !== undefined && session.capabilities['loadSession'] !== true) throw new Error('Antigravity CLI 未提供原生会话恢复');
      const result = await rpc.request(nativeId === undefined ? 'session/new' : 'session/load', { ...(nativeId === undefined ? {} : { sessionId: nativeId }), cwd: opts.cwd, mcpServers: [] });
      if (nativeId !== undefined && result['sessionId'] !== undefined && result['sessionId'] !== nativeId) throw new Error('Antigravity 返回的原生会话与请求不一致');
      session.nativeId = nativeId ?? (typeof result['sessionId'] === 'string' ? result['sessionId'] : undefined);
      if (session.nativeId === undefined) throw new Error('Antigravity 没有返回原生会话 ID');
      this.catalog(result, session.capabilities); session.modes = [...this.modes];
      session.configOptions = Array.isArray(result['configOptions']) ? result['configOptions'].map(record) : [];
      this.flushMessages(opts.sessionId, session);
      session.loading = false;
      if (nativeId !== undefined && opts.restoreNativeHistory === true) this.emit(opts.sessionId, { type: 'history', nativeId, records: session.history });
      session.history = []; session.items.clear();
      if (opts.model !== undefined && opts.model !== '') await this.setModel(opts.sessionId, opts.model);
      if (opts.accessMode !== undefined && opts.accessMode !== 'native' && opts.accessMode !== 'inherit') await this.setAccessMode(opts.sessionId, opts.accessMode);
      if (opts.reasoningEffort !== undefined) await this.setReasoningEffort(opts.sessionId, opts.reasoningEffort);
      return session;
    } catch (error) { await this.dispose(opts.sessionId); throw error; }
  }
  async validateInput(sessionId: string, input: UserInput): Promise<void> {
    const capabilities = record(this.session(sessionId).capabilities['promptCapabilities']);
    if (input.contentParts?.collaborationMode !== undefined || input.contentParts?.parts.some(part => part.type === 'skill' || part.type === 'resource')) throw new Error('Antigravity ACP 未提供此输入选择方式；请使用原生指令');
    if ((input.images?.length || input.contentParts?.parts.some(part => part.type === 'image')) && capabilities['image'] !== true) throw new Error('当前 Antigravity ACP 不支持图片输入');
    if (input.contentParts?.parts.some(part => part.type === 'audio') && capabilities['audio'] !== true) throw new Error('当前 Antigravity ACP 不支持音频输入');
    if (input.contentParts?.parts.some(part => part.type === 'file') && capabilities['embeddedContext'] !== true) throw new Error('当前 Antigravity ACP 不支持文件输入');
  }
  private async prompt(input: UserInput): Promise<Frame[]> {
    if (input.contentParts !== undefined) return Promise.all(input.contentParts.parts.map(async part => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (part.type === 'image' || part.type === 'audio') return { type: part.type, mimeType: part.mime, data: (await readFile(part.path)).toString('base64') };
      if (part.type === 'file') {
        const bytes = await readFile(part.path);
        const resource = { uri: pathToFileURL(part.path).href, mimeType: part.mime };
        return { type: 'resource', resource: /^(text\/|application\/(json|xml|yaml))/.test(part.mime) ? { ...resource, text: bytes.toString('utf8') } : { ...resource, blob: bytes.toString('base64') } };
      }
      throw new Error('Antigravity 不支持此输入类型');
    }));
    return [{ type: 'text', text: input.text }, ...await Promise.all((input.images ?? []).map(async image => ({ type: 'image', mimeType: image.mime, data: (await readFile(image.path)).toString('base64') })))];
  }
  async send(sessionId: string, input: UserInput): Promise<void> {
    const session = this.session(sessionId); await this.validateInput(sessionId, input);
    if (session.turnId !== undefined) throw new Error('Antigravity 当前轮次仍在运行');
    if (input.delivery === 'steer') throw new Error('Antigravity ACP 未提供轮次内 steer；请停止后发送');
    session.items.clear();
    const prompt = await this.prompt(input);
    if (session.turnId !== undefined || this.sessions.get(sessionId) !== session) throw new Error('Antigravity 会话状态已变化，请重试发送');
    // ACP has no turn ID. Use the actual, persisted JSON-RPC prompt identity;
    // a reconnect must never reuse an earlier turn's numeric transport ID.
    const request = session.rpc.start('session/prompt', { sessionId: session.nativeId, prompt }, 0, input.nativeRequestId ?? randomUUID());
    session.turnId = String(request.id);
    this.emit(sessionId, { type: 'turn.start', nativeTurnId: session.turnId, native: { method: 'session/prompt', id: request.id } });
    const turnId = session.turnId;
    void request.result.then(result => this.finish(sessionId, turnId, result, result['stopReason'] === 'cancelled' ? 'interrupted' : ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'].includes(String(result['stopReason'])) ? 'completed' : 'failed'), error => {
      if (this.sessions.get(sessionId) !== session || session.disposed) return;
      this.emit(sessionId, { type: 'item.complete', itemKey: `error-${turnId}`, kind: 'error', nativeTurnId: turnId, data: { message: (error as Error).message }, native: { code: (error as AcpError).code } });
      this.finish(sessionId, turnId, { error: (error as Error).message }, 'failed');
    });
    await request.sent;
  }
  private finish(sessionId: string, turnId: string, native: Frame, status: 'completed' | 'interrupted' | 'failed'): void {
    const session = this.sessions.get(sessionId); if (session?.turnId !== turnId || session.disposed) return;
    if (status === 'completed' && [...session.items.values()].some(item => item.kind === 'assistant.message' && antigravityExecutorError(item.data['text']))) status = 'failed';
    for (const [itemKey, item] of session.items) {
      const data = item.kind === 'tool.call' ? { ...item.data, status: status === 'interrupted' ? 'stopped' : 'unknown', incomplete: true } : item.data;
      this.emit(sessionId, { type: 'item.complete', itemKey, kind: item.kind, data, nativeTurnId: turnId, native });
    }
    session.items.clear(); session.turnId = undefined;
    // The response is the native terminal acknowledgment. Cancellation itself is not.
    this.emit(sessionId, { type: 'turn.end', nativeTurnId: turnId, status, native });
  }
  private flushMessages(sessionId: string, session: Session, except?: EventKind): void {
    for (const [itemKey, item] of session.items) if (['assistant.message', 'reasoning', 'user.message'].includes(item.kind) && item.kind !== except) {
      this.emit(sessionId, { type: 'item.complete', itemKey, kind: item.kind, data: item.data, nativeTurnId: session.turnId });
      session.items.delete(itemKey);
    }
  }
  private incoming(sessionId: string, frame: Frame): void {
    const session = this.sessions.get(sessionId); if (session === undefined || session.disposed) return;
    const params = record(frame['params']);
    if (params['sessionId'] !== session.nativeId && session.nativeId !== undefined) {
      if (frame['id'] !== undefined) void session.rpc.reject(frame['id'], -32602, 'Session identity mismatch').catch(() => undefined);
      return;
    }
    if (frame['method'] === 'session/request_permission' && frame['id'] !== undefined) {
      const options = Array.isArray(params['options']) ? params['options'].map(record) : [];
      const approvalId = `acp:${String(frame['id'])}`;
      session.permissions.set(approvalId, { id: frame['id'], options: new Set(options.map(option => String(option['optionId']))) });
      const tool = record(params['toolCall']);
      this.emit(sessionId, { type: 'item.complete', itemKey: approvalId, kind: 'approval.request', nativeTurnId: session.turnId, native: frame,
        data: { approvalId, title: String(tool['title'] ?? 'Antigravity 工具审批'), detail: JSON.stringify(tool, null, 2), tool: tool['title'], options: options.map(option => ({ id: String(option['optionId']), label: String(option['name'] ?? option['optionId']) })) } });
      return;
    }
    if (frame['method'] !== 'session/update') {
      if (frame['id'] !== undefined) void session.rpc.reject(frame['id'], -32601, 'WebDCC does not provide ACP client tools').catch(() => undefined);
      else this.emit(sessionId, { type: 'item.complete', itemKey: `unknown-${session.historySeq++}`, kind: 'unknown', data: frame, native: frame });
      return;
    }
    const update = record(params['update']); const type = update['sessionUpdate'];
    const nativeTurnId = session.turnId;
    if (type === 'agent_message_chunk' || type === 'agent_thought_chunk' || type === 'user_message_chunk') {
      const content = record(update['content']);
      if (content['type'] !== 'text' || typeof content['text'] !== 'string') { this.emit(sessionId, { type: 'item.complete', itemKey: `content-${session.historySeq++}`, kind: 'unknown', data: update, native: frame }); return; }
      const kind = type === 'agent_message_chunk' ? 'assistant.message' : type === 'agent_thought_chunk' ? 'reasoning' : 'user.message';
      this.flushMessages(sessionId, session, kind);
      const existing = [...session.items].find(([, item]) => item.kind === kind);
      const itemKey = existing?.[0] ?? `${nativeTurnId ?? 'history'}:message:${++session.itemSequence}`;
      let item = existing?.[1];
      if (item === undefined) { item = { kind, data: { text: '' } }; session.items.set(itemKey, item); this.emit(sessionId, { type: 'item.start', itemKey, kind, data: { text: '' }, nativeTurnId, native: frame }); }
      item.data['text'] = String(item.data['text']) + content['text'];
      this.emit(sessionId, { type: 'item.delta', itemKey, field: 'text', append: content['text'], nativeTurnId });
    } else if (type === 'tool_call' || type === 'tool_call_update') {
      this.flushMessages(sessionId, session);
      const itemKey = `tool:${String(update['toolCallId'])}`; const previous = session.items.get(itemKey);
      const raw = { ...record(previous?.data['acp']), ...update };
      const status = raw['status'] === 'completed' ? 'completed' : raw['status'] === 'failed' ? 'failed' : raw['status'] === 'pending' ? 'pending' : 'running';
      const data = { name: String(raw['title'] ?? raw['kind'] ?? 'Antigravity tool'), input: raw['rawInput'], output: raw['rawOutput'] ?? raw['content'], status, acp: raw };
      session.items.set(itemKey, { kind: 'tool.call', data });
      this.emit(sessionId, { type: previous === undefined ? 'item.start' : 'item.update', itemKey, kind: 'tool.call', data, nativeTurnId, native: frame } as AdapterEvent);
      if (status === 'completed' || status === 'failed') { this.emit(sessionId, { type: 'item.complete', itemKey, kind: 'tool.call', data, nativeTurnId, native: frame }); session.items.delete(itemKey); }
    } else if (type === 'plan') {
      const entries = Array.isArray(update['entries']) ? update['entries'].map(record) : [];
      this.emit(sessionId, { type: 'item.complete', itemKey: `${nativeTurnId ?? 'history'}:plan`, kind: 'plan', nativeTurnId, native: frame, data: { items: entries.map(entry => ({ text: entry['content'], status: entry['status'] })) } });
    } else if (type === 'usage_update' && typeof update['used'] === 'number' && Number.isSafeInteger(update['used']) && update['used'] >= 0
      && typeof update['size'] === 'number' && Number.isSafeInteger(update['size']) && update['size'] > 0) {
      this.emit(sessionId, { type: 'item.complete', kind: 'usage', itemKey: 'context-usage-' + session.historySeq++, nativeTurnId,
        data: { contextRatio: update['used'] / update['size'] }, native: frame });
    } else if (type === 'config_option_update') {
      session.configOptions = Array.isArray(update['configOptions']) ? update['configOptions'].map(record) : session.configOptions;
    } else if (type === 'available_commands_update') {
      session.commands = (Array.isArray(update['availableCommands']) ? update['availableCommands'].map(record) : []).map(command => ({ name: String(command['name']), description: typeof command['description'] === 'string' ? command['description'] : undefined, route: 'native-input', source: 'Antigravity ACP' }));
    } else if (type === 'current_mode_update') {
      this.emit(sessionId, { type: 'permissions', observation: { effective: typeof update['currentModeId'] === 'string' ? update['currentModeId'] : null, source: 'Antigravity ACP session/update', scope: 'session' } });
    } else {
      this.emit(sessionId, { type: 'item.complete', itemKey: `update-${session.historySeq++}`, kind: 'unknown', data: { ...update, nativeType: typeof type === 'string' ? type : 'session/update' }, native: frame });
    }
  }
  async interrupt(sessionId: string, assertTarget?: () => void): Promise<void> { const session = this.session(sessionId); assertTarget?.(); await session.rpc.notify('session/cancel', { sessionId: session.nativeId }); }
  async respond(sessionId: string, decision: ApprovalDecision): Promise<void> {
    const session = this.session(sessionId); const permission = session.permissions.get(decision.approvalId);
    if (permission === undefined || !permission.options.has(decision.optionId)) throw new Error('Antigravity 原生审批选项无效或已过期');
    await session.rpc.reply(permission.id, { outcome: { outcome: 'selected', optionId: decision.optionId } }); session.permissions.delete(decision.approvalId);
    this.emit(sessionId, { type: 'item.complete', itemKey: `resolved:${decision.approvalId}`, kind: 'approval.resolved', nativeTurnId: session.turnId, data: { ...decision, by: 'user' } });
  }
  async cancelPending(sessionId: string, stillRelevant?: () => boolean): Promise<void> {
    const session = this.session(sessionId);
    for (const [id, permission] of session.permissions) { if (stillRelevant?.() === false) return; await session.rpc.reply(permission.id, { outcome: { outcome: 'cancelled' } }); session.permissions.delete(id); }
  }
  async setModel(sessionId: string, model: string): Promise<void> {
    const session = this.session(sessionId); if (session.turnId !== undefined) throw new Error('请在 Antigravity 空闲时切换模型');
    await session.rpc.request('session/set_model', { sessionId: session.nativeId, modelId: model });
  }
  async setAccessMode(sessionId: string, mode: string): Promise<{ accessMode: string }> {
    const session = this.session(sessionId); if (session.turnId !== undefined) throw new Error('请在 Antigravity 空闲时切换权限');
    if (mode === 'inherit') return { accessMode: 'inherit' };
    if (!session.modes.some(option => option.id === mode)) throw new Error('Antigravity 没有提供此权限模式');
    await session.rpc.request('session/set_mode', { sessionId: session.nativeId, modeId: mode });
    this.emit(sessionId, { type: 'permissions', observation: { effective: mode, source: 'Antigravity ACP session/set_mode', scope: 'session' } });
    return { accessMode: mode };
  }
  async setReasoningEffort(sessionId: string, effort: string): Promise<void> {
    const session = this.session(sessionId); if (session.turnId !== undefined) throw new Error('请在 Antigravity 空闲时切换思考等级');
    const option = session.configOptions.find(option => option['category'] === 'thought_level' || option['id'] === 'thought_level');
    if (option === undefined || !Array.isArray(option['options']) || !option['options'].some(value => record(value)['value'] === effort)) throw new Error('Antigravity 没有提供此思考等级');
    await session.rpc.request('session/set_config_option', { sessionId: session.nativeId, configId: option['id'], value: effort });
  }
  async nativeCatalog(sessionId: string): Promise<unknown> { const session = this.session(sessionId); return { agentCapabilities: session.capabilities, models: this.models, modes: session.modes, configOptions: session.configOptions }; }
  async slashCommands(sessionId: string): Promise<SlashCommand[]> { return this.session(sessionId).commands; }
  async dispose(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId); if (session === undefined) return;
    session.disposed = true; session.rpc.stop(); this.sessions.delete(sessionId);
  }
}
