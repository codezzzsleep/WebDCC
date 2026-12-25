import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { CreateOpts, RuntimeIdentity, StoredEvent, SessionDto } from '@webdcc/protocol';
import type { Store } from './store.js';
import type { SessionManager } from './manager.js';
import type { Config } from './config.js';
import inventory from './native-inventory.json' with { type: 'json' };
import { NativeTerminalSupervisor } from './native-terminal.js';
import { NativePeerSupervisor } from './native-peer.js';
import { NativeProcessSupervisor, type NativeProcessBridge } from './native-terminal-process.js';
import { registerNativeTerminalRoutes, type NativeTerminalControlAction } from './native-terminal-routes.js';
import { registerNativeProcessRoutes, type NativeProcessControlAction } from './native-terminal-process-routes.js';
import { nativeSurfaceError, resolveClaudeTerminalBinary, validateNativeTerminalTarget, type NativeTerminalTarget } from './native-surface.js';
import { captureNativeIdentitySnapshot, inspectNativeProcessIdentity, type NativeIdentitySnapshot } from './native-surface-identity.js';
import { payloadHash } from './command-journal.js';
import { holdsCodexWriter, releasedCodexWriter } from './codex-writer-lock.js';
import { claudeTerminalPermissionMode } from './claude-terminal-permissions.js';
import { registerReferenceResponseHook } from './session-reference-jobs.js';

const nativeClosers = new WeakMap<FastifyInstance, () => Promise<void>>();

/** Also reachable if HTTP draining stalls before Fastify runs its onClose hooks. */
export function closeNativeSurfaces(app: FastifyInstance): Promise<void> {
  return nativeClosers.get(app)?.() ?? Promise.resolve();
}

export async function shutdownStep(name: string, run: () => void | Promise<void>, timeoutMs = 15_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(name + ' shutdown timed out')), timeoutMs); }),
    ]);
  } catch (cause) {
    throw new Error(name + ' shutdown failed', { cause });
  } finally {
    clearTimeout(timer);
  }
}

const same = (a: RuntimeIdentity, b: RuntimeIdentity): boolean => a.generation === b.generation && a.ownerId === b.ownerId && a.hostId === b.hostId;
async function executablePath(command: string): Promise<string> {
  if (isAbsolute(command)) return command;
  if (command.includes('/') || command.includes('\\')) throw nativeSurfaceError('原生可执行文件必须使用已安装路径', 503);
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, command);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  throw nativeSurfaceError('原生可执行文件未安装', 503);
}

/** Fixed server-selected launches; the HTTP caller cannot supply argv/env/cwd. */
export function registerNativeSurfaces(app: FastifyInstance, store: Store, manager: SessionManager, config: Config, onEvent: (event: StoredEvent) => void): void {
  registerReferenceResponseHook(app);
  const baselines = new Map<string, NativeIdentitySnapshot>();
  const temporarySettings = new Map<string, string>();
  const releases = new Set<Promise<void>>();
  const releaseErrors: unknown[] = [];
  let closing: Promise<void> | undefined;
  const terminals = new NativeTerminalSupervisor({
    owners: store.nativeOwners,
    logRoot: join(config.dataDir, 'temporary-native-logs'),
    resolveTarget: async (sessionId, intent) => {
      const source = manager.requireSession(sessionId);
      const configuration = (value: SessionDto): unknown => [value.workspaceId, value.agent, value.providerId, value.model, value.reasoningEffort, value.accessMode];
      const sourceRevision = payloadHash(configuration(source));
      if (source.agent !== 'codex' && source.agent !== 'claude-code') throw nativeSurfaceError('此 Agent 使用原生 Web 入口', 400);
      if (intent === 'same-session' && source.agent !== 'codex') throw nativeSurfaceError('此版本 Claude 本地会话没有已验证的跨进程 writer 仲裁；请使用独立原生会话');
      const workspace = store.getWorkspace(source.workspaceId);
      const adapter = manager.adapter(source.agent);
      if (!workspace || !adapter) throw nativeSurfaceError('原生工作区或 Adapter 不可用', 404);
      const selectedEnv = adapter.nativeTerminalEnvironment?.() ?? process.env;
      const profileVariable = source.agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
      const profilePath = resolve(selectedEnv[profileVariable] ?? join(selectedEnv['HOME'] ?? homedir(), source.agent === 'codex' ? '.codex' : '.claude'));
      await mkdir(profilePath, { recursive: true, mode: 0o700 });
      const opts: CreateOpts = { sessionId, cwd: workspace.path, providerId: source.providerId ?? null,
        model: source.model, reasoningEffort: source.reasoningEffort, accessMode: source.accessMode };
      // Provider credentials stay in the server-selected launch environment.
      const provider = source.providerId ? manager.optionsProvider(source.providerId) : undefined;
      if (provider !== undefined) opts.provider = provider;
      const spec = adapter.buildLaunchSpec(opts);
      const env: Record<string, string> = {};
      for (const key of ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']) {
        if (selectedEnv[key] !== undefined) env[key] = selectedEnv[key]!;
      }
      Object.assign(env, spec.env, { HOME: env['HOME'] ?? homedir(), [profileVariable]: profilePath });
      // Honor native provider env_key references selected by the adapter;
      // the browser cannot nominate environment variable names or values.
      for (const option of spec.args ?? []) {
        const key = /^model_providers\.[A-Za-z0-9_.-]+\.env_key=["']([A-Za-z_][A-Za-z0-9_]*)["']$/.exec(option)?.[1];
        if (key && selectedEnv[key] !== undefined) env[key] = selectedEnv[key]!;
      }
      const executable = source.agent === 'codex' ? await executablePath(spec.command ?? 'codex') : resolveClaudeTerminalBinary();
      let settingsDirectory: string | undefined;
      const launchOptions = source.agent === 'codex' ? (spec.args ?? []).slice(1) : source.model ? ['--model', source.model] : [];
      if (source.agent === 'claude-code') {
        const permissionMode = claudeTerminalPermissionMode(source.accessMode);
        if (permissionMode !== undefined) launchOptions.push('--permission-mode', permissionMode);
        if (source.reasoningEffort) {
          if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(source.reasoningEffort)) throw nativeSurfaceError('原生 CLI 不支持当前思考强度', 400);
          launchOptions.push('--effort', source.reasoningEffort);
        }
        const settings = spec.sdkOptions?.['settings'];
        if (settings !== undefined) {
          const root = join(config.dataDir, 'temporary-native-settings'); await mkdir(root, { recursive: true, mode: 0o700 });
          settingsDirectory = await mkdtemp(join(root, 'launch-'));
          try {
            const file = join(settingsDirectory, 'settings.json');
            await writeFile(file, JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
            launchOptions.push('--settings', file);
          } catch (error) { await rm(settingsDirectory, { recursive: true, force: true }); throw error; }
        }
      }
      const nativeProbe = source.agent === 'codex' ? await adapter.probe() : undefined;
      if (nativeProbe !== undefined && (!nativeProbe.installed || nativeProbe.compatible !== true || !nativeProbe.version)) throw nativeSurfaceError('原生 Codex CLI 版本未确认兼容', 503);
      const authorized: NativeTerminalTarget = { sourceSessionId: sessionId, ownerSessionId: `pending:${sessionId}`, agent: source.agent,
        executable, nativeVersion: source.agent === 'codex' ? nativeProbe!.version! : inventory.baseline.claudeCli, cwd: workspace.path, profilePath, env,
        launchOptions };
      let baseline: NativeIdentitySnapshot;
      try {
        // Validate executable/config before releasing the structured writer.
        await validateNativeTerminalTarget(authorized, 'new-native');
        baseline = await captureNativeIdentitySnapshot(authorized);
        if (intent === 'same-session') {
          const previous = store.nativeOwners.managedProcess(sessionId);
          if (!source.nativeId || !previous || !await holdsCodexWriter(profilePath, source.nativeId, previous)) throw nativeSurfaceError('原生线程写锁未关联当前托管 writer，不能接管');
          if (!(await releasedCodexWriter(profilePath, source.nativeId)).verified) throw nativeSurfaceError('此环境无法核对原生线程写锁，旧 writer 保留');
          const release = await manager.releaseNativeWriter(sessionId);
          const lock = await releasedCodexWriter(profilePath, source.nativeId);
          if (!lock.released) throw nativeSurfaceError('原生写锁仍被占用或无法核对，接管未启动');
          authorized.ownerSessionId = sessionId; authorized.nativeId = source.nativeId;
          authorized.takeoverEvidence = { nativeId: source.nativeId, cwd: authorized.cwd, profilePath, nativeVersion: authorized.nativeVersion,
            checkedAt: new Date().toISOString(), previousOwnerReleased: true, previousProcess: release.previousProcess,
            historyReconciled: true, effectiveSettingsReconciled: true, externalWriter: 'released-verified',
            externalReleaseEvidence: { authority: 'native-lock', reference: lock.reference } };
          await validateNativeTerminalTarget(authorized, intent);
        }
      }
      catch (error) { if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true }); throw error; }
      let child: SessionDto;
      try {
        if (payloadHash(configuration(manager.requireSession(sessionId))) !== sourceRevision) throw nativeSurfaceError('原生启动配置已变化，请核对后重新打开');
        child = intent === 'same-session' ? source : store.createSession({ workspaceId: source.workspaceId, agent: source.agent, providerId: source.providerId,
          model: source.model, reasoningEffort: source.reasoningEffort, accessMode: source.accessMode, title: '新原生 CLI 会话' });
      } catch (error) { if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true }); throw error; }
      manager.updateSessionAndFeed(child.id, { status: 'idle' }, { ...(intent === 'new-native' ? { created: true } : {}), agent: child.agent, workspaceId: child.workspaceId, title: child.title, createdAt: child.createdAt, status: 'idle' });
      const target: NativeTerminalTarget = { ...authorized, ownerSessionId: child.id };
      baselines.set(child.id, baseline);
      if (settingsDirectory) temporarySettings.set(child.id, settingsDirectory);
      return target;
    },
    verifyNativeIdentity: async (target, process) => {
      const baseline = baselines.get(target.ownerSessionId);
      if (!baseline) return undefined;
      const result = await inspectNativeProcessIdentity(target, process, baseline);
      if (target.agent === 'codex' && target.takeoverEvidence && !await holdsCodexWriter(target.profilePath, target.nativeId!, process)) return undefined;
      return result.status === 'verified' ? { nativeId: result.nativeId!, evidence: result.evidence! } : undefined;
    },
    onNativeIdentity: (target, nativeId) => { manager.updateSessionAndFeed(target.ownerSessionId, { nativeId }, {}); },
    onIdentityInspection: (target, inspection) => {
      // Persist bounded identity changes only; launch environment and terminal
      // input/output are intentionally absent from this metadata event.
      const event = store.appendEvent({ sessionId: target.ownerSessionId, turnId: null,
        itemKey: `native-cli-identity-${inspection.generation}-${inspection.observedAt}`,
        kind: 'internal', data: { nativeType: 'native-cli-identity' }, native: inspection });
      onEvent(event);
    },
    onReleased: (target, verified) => {
      baselines.delete(target.ownerSessionId);
      const settings = temporarySettings.get(target.ownerSessionId); temporarySettings.delete(target.ownerSessionId);
      // The PTY exit callback schedules this work without awaiting it.
      const release = (async () => {
        try { manager.updateSessionAndFeed(target.ownerSessionId, { status: verified ? 'idle' : 'error' }, { status: verified ? 'idle' : 'error' }); }
        finally { if (settings) await rm(settings, { recursive: true, force: true }); }
      })();
      releases.add(release);
      void release.then(() => releases.delete(release), error => {
        releases.delete(release);
        if (closing) releaseErrors.push(error);
        else process.stderr.write('webdcc: 原生终端释放清理失败\n');
      });
      return release;
    },
  });
  const runtime = (sessionId: string) => {
    manager.requireSession(sessionId);
    const value = manager.getRuntime(sessionId);
    if (!value || value.disposing || !store.nativeOwners.current(sessionId, value.identity)) throw nativeSurfaceError('原生连接未激活或 owner 已更换');
    if (value.adapter.nativeProcessStart === undefined) throw nativeSurfaceError('此 Agent 未验证原生命令控制', 501);
    return value;
  };
  const bridge: NativeProcessBridge = {
    context: sessionId => {
      const value = runtime(sessionId);
      const policy = value.adapter.id === 'codex' ? store.getSession(sessionId)?.permissions?.policy as { sandbox?: { type?: string; networkAccess?: boolean; writableRoots?: string[] } } | undefined : undefined;
      const names: Record<string, string> = { readOnly: '只读', workspaceWrite: '工作区可写', dangerFullAccess: '完全访问', externalSandbox: '外部沙箱' };
      const sandbox = policy?.sandbox;
      return { identity: value.identity, nativeId: value.nativeId, agent: value.adapter.id as 'codex', cwd: value.workspacePath,
        permissions: { source: 'native-command-config', matchesSession: policy?.sandbox != null,
          description: `沙箱：${names[sandbox?.type ?? ''] ?? '未确认'}；网络：${sandbox?.networkAccess === true ? '允许' : sandbox?.networkAccess === false ? '受限' : '沿用原生规则'}；工作目录：${value.workspacePath}${sandbox?.writableRoots?.length ? `；可写目录：${sandbox.writableRoots.join('、')}` : ''}。` } };
    },
    assert: (sessionId, identity) => { if (!same(runtime(sessionId).identity, identity)) throw nativeSurfaceError('旧原生连接不能写入'); },
    start: async (sessionId, processId, params, output) => {
      const value = runtime(sessionId); const release = manager.holdNativeActivity(sessionId);
      try { return await value.adapter.nativeProcessStart!(sessionId, { processId, ...params }, output); }
      finally { release(); }
    },
    write: async (sessionId, params) => { await runtime(sessionId).adapter.nativeProcessWrite!(sessionId, params); },
    resize: async (sessionId, params) => { await runtime(sessionId).adapter.nativeProcessResize!(sessionId, params); },
    terminate: async (sessionId, params) => { await runtime(sessionId).adapter.nativeProcessTerminate!(sessionId, params); },
  };
  const processes = new NativeProcessSupervisor(bridge, {
    logRoot: join(config.dataDir, 'temporary-native-logs'),
    onState: view => {
      const value = manager.getRuntime(view.sessionId);
      if (view.confirmed && value && view.generation === value.identity.generation && view.nativeId === value.nativeId
        && (view.state === 'running' || view.state === 'exited')) store.nativeActions.confirmReference(view.sessionId, value.identity, view.nativeId, 'native-process-start', view.id);
    },
  });
  const executeControl = async <T>(action: NativeTerminalControlAction | NativeProcessControlAction, run: () => Promise<T>): Promise<T> => {
    manager.requireSession(action.sessionId);
    const { commandId, sessionId, kind, ...payload } = action;
    const response = await store.nativeActions.execute(sessionId, { commandId, action: { type: kind.replaceAll('.', '-'), ...payload } }, async () => {
      if (kind === 'native-process.start') { const value = runtime(sessionId); store.nativeActions.bind(commandId, value.identity, value.nativeId); }
      return run();
    });
    if (kind === 'native-process.start' && response.receipt.reference) {
      const view = processes.get(response.receipt.reference.id); const value = manager.getRuntime(sessionId);
      if (view.confirmed && value && view.nativeId === value.nativeId && view.generation === value.identity.generation) store.nativeActions.confirmReference(sessionId, value.identity, value.nativeId, 'native-process-start', view.id);
      return view as T;
    }
    if (response.result !== undefined) return response.result as T;
    if (kind === 'native-terminal.return' && response.receipt.state === 'completed') return await manager.nativeControls(sessionId, true) as T;
    if (response.receipt.state !== 'completed') throw nativeSurfaceError('原生命令仍在执行或结果未确认，禁止重发');
    if (kind.endsWith('.close')) return { closed: true } as T;
    const reference = response.receipt.reference;
    if (!reference) throw nativeSurfaceError('旧命令没有可恢复的资源身份，请核对原生状态', 410);
    try { return (kind.startsWith('native-terminal.') ? terminals.get(reference.id) : processes.get(reference.id)) as T; }
    catch { throw nativeSurfaceError('此原生资源已不在当前服务中，不能重复启动', 410); }
  };
  registerNativeTerminalRoutes(app, { supervisor: terminals, disposeOnClose: false, config, executeControl,
    takeoverStatus: sessionId => {
      const session = manager.requireSession(sessionId); const runtime = manager.getRuntime(sessionId);
      return { allowed: session.agent === 'codex' && runtime?.status === 'idle' && runtime.turnId === null && !store.journal.queue(sessionId).length,
        reason: session.agent !== 'codex' ? '此版本未验证本地会话跨进程仲裁，请使用独立原生会话' : '接管时将核对原生线程写锁、历史与设置；请先结束当前工作' };
    }, returnToStructured: sessionId => manager.returnFromNativeTerminal(sessionId) });
  registerNativeProcessRoutes(app, { supervisor: processes, disposeOnClose: false, config, executeControl });
  const peers = new NativePeerSupervisor(async sessionId => {
    const session = manager.requireSession(sessionId); const value = manager.getRuntime(sessionId);
    const connection = value?.adapter.nativePeerConnection?.(sessionId);
    if (session.agent !== 'codex' || !value || !connection || !store.nativeOwners.current(sessionId, value.identity)) throw nativeSurfaceError('当前原生服务未提供已验证的运行中界面');
    const selected = value.adapter.nativeTerminalEnvironment?.() ?? process.env;
    const env: Record<string, string> = {};
    for (const key of ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ']) if (selected[key] !== undefined) env[key] = selected[key]!;
    env['CODEX_HOME'] = connection.codexHome;
    return { ...connection, identity: value.identity, executable: await executablePath(connection.command), cwd: value.workspacePath, env,
      assert: () => { if (manager.getRuntime(sessionId) !== value || value.disposing || !store.nativeOwners.current(sessionId, value.identity) || value.adapter.nativePeerConnection?.(sessionId) === undefined) throw nativeSurfaceError('原生运行实例已更换'); },
      hold: () => manager.holdNativeActivity(sessionId),
    };
  }, join(config.dataDir, 'temporary-native-peer-logs'));
  registerNativeTerminalRoutes(app, { base: '/api/native-peer', supervisor: peers, disposeOnClose: false, config,
    executeControl: async (action, run) => {
      const { kind, commandId, sessionId, ...payload } = action;
      const response = await store.nativeActions.execute(sessionId, { commandId, action: { type: `native-peer-${kind.split('.').at(-1)}`, ...payload } }, run);
      if (response.result !== undefined) return response.result as Awaited<ReturnType<typeof run>>;
      throw nativeSurfaceError('原生视图结果未确认，不能重复启动');
    }, takeoverStatus: sessionId => {
      const value = manager.getRuntime(sessionId);
      return { allowed: !!value && !value.disposing && store.nativeOwners.current(sessionId, value.identity) && value.adapter.nativePeerConnection?.(sessionId) !== undefined,
        reason: '此原生版本或当前运行实例未提供并行界面；现有任务保持运行' };
    },
  });

  // All three still need live manager identities and the open store. Run them
  // together so one failed supervisor cannot prevent the other exits.
  const dispose = (): Promise<void> => closing ??= (async () => {
    const results = await Promise.allSettled([
      shutdownStep('native peers', () => peers.dispose(), 12_000),
      shutdownStep('native processes', () => processes.dispose(), 12_000),
      shutdownStep('native terminals', async () => {
        try { await terminals.dispose(); }
        finally { await Promise.allSettled(releases); }
      }, 12_000),
    ]);
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    errors.push(...releaseErrors);
    if (errors.length) throw new AggregateError(errors, 'Native surface shutdown failed');
  })();
  nativeClosers.set(app, dispose);
  app.addHook('onClose', dispose);
}
