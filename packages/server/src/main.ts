import { join } from 'node:path';
import type { AgentAdapter } from '@webdcc/protocol';
import { buildApp } from './app.js';
import { closeNativeSurfaces, shutdownStep } from './native-surfaces-integration.js';
import { loadConfig, tokenUrl, type Config } from './config.js';
import { openDb } from './db.js';
import { FileStore } from './files.js';
import { SessionManager } from './manager.js';
import { ProviderRegistry } from './providers.js';
import { DshConnectionStore } from './dsh-connection.js';
import { Store } from './store.js';
import { assertTestIsolation } from './test-isolation.js';
import { discoverRunningDsh } from './dsh-discovery.js';
import { attachToDshCredentials } from '@webdcc/adapter-dsh';
import { InteractionRecorder } from './interaction-recorder.js';
import { ModelRecording } from './model-recording.js';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncHostConfigSkills } from './platform-extensions.js';
import { TitleGenerator } from './title-generator.js';

export interface ServerOptions {
  /** 注册到服务端的 adapter；测试注入 fake-adapter，生产由 adapters.ts 组装 */
  adapters?: AgentAdapter[];
  webDist?: string;
}

export interface RunningServer {
  close: () => Promise<void>;
  url: string;
  config: Config;
  /** 供开发/e2e 播种数据；生产代码不要依赖 */
  store: Store;
  manager: SessionManager;
  recorder?: InteractionRecorder;
}

export async function start(config: Config = loadConfig(), options: ServerOptions = {}): Promise<RunningServer> {
  // 测试模式下先检查家目录隔离，必须在任何配置扫描之前（SPEC-M8 1.6.2 / S-04）
  assertTestIsolation();
  const file = config.dataDir === ':memory:' ? ':memory:' : join(config.dataDir, 'webdcc.db');
  const db = openDb(file);
  const store = new Store(db);
  const files = new FileStore(config.dataDir, store);
  await files.init();
  const providers = new ProviderRegistry(store, config.dataDir);
  await providers.init();
  const dshStore = new DshConnectionStore(config.dataDir);
  await dshStore.init();
  if (config.dataDir !== ':memory:' && process.env['WDCC_TEST_HOOKS'] !== '1' && process.env['VITEST'] === undefined) {
    try { await syncHostConfigSkills(); }
    catch { process.stderr.write('webdcc: webdcc-config Skill 同步失败，继续使用现有原生配置\n'); }
  }
  let candidateRecorder = config.recordInteractions !== true || config.dataDir === ':memory:' || process.env['WDCC_TEST_HOOKS'] === '1' ? undefined : new InteractionRecorder(config.dataDir, config.diagnosticLimits);
  try { await candidateRecorder?.init(); } catch { candidateRecorder = undefined; process.stderr.write('webdcc: 诊断目录不可用，继续使用原生运行配置\n'); }
  const recorder = candidateRecorder;
  recorder?.addSecret(config.token);
  const modelRecording = recorder === undefined ? undefined : new ModelRecording(recorder);
  const titleGenerator = config.dataDir === ':memory:' || process.env['WDCC_TEST_HOOKS'] === '1' || process.env['VITEST'] !== undefined || process.env['WDCC_AUTO_TITLE'] === '0'
    ? undefined
    : new TitleGenerator(providers);
  const manager = new SessionManager(store, {
    idleDisposeMin: config.idleDisposeMin,
    watchdogDataDir: config.dataDir,
    resolveProvider: (id) => providers.runtimeConfig(id),
    saveDiff: (name, diff) => files.putBufferSync(Buffer.from(diff, 'utf8'), name, 'text/x-diff').id,
    recorder,
    modelRecording,
    ...(titleGenerator === undefined ? {} : { generateTitle: (input) => titleGenerator.generate(input) }),
  });

  let adapters = options.adapters;
  if (adapters === undefined) {
    const { adapters: build } = await import('./adapters.js');
    let connection = dshStore.connection;
    const requestedMode = process.env['WDCC_DSH_MODE'] ?? 'auto';
    let dshMode: 'attach' | 'spawn' = requestedMode === 'spawn' ? 'spawn' : 'attach';

    // DSH's launch token exists only in its process memory. For a local
    // systemd-managed DSH, discover the startup URL from its journal and
    // exchange it immediately; the user only sees the manual fallback when
    // discovery is unavailable.
    if (process.env['WDCC_ENABLE_DSH'] !== '0' && requestedMode !== 'spawn') {
      const discovered = await discoverRunningDsh({ service: process.env['WDCC_DSH_SERVICE'] }).catch(() => null);
      if (discovered !== null) {
        try {
          const credentials = await attachToDshCredentials(discovered.origin, discovered.token);
          connection = {
            url: discovered.origin,
            ...credentials,
            connectedAt: new Date().toISOString(),
          };
          await dshStore.save(connection);
        } catch (error) {
          process.stderr.write(`webdcc: 自动连接 DSH 失败：${error instanceof Error ? error.message : String(error)}\n`);
        }
      } else if (connection === null && requestedMode === 'auto') {
        dshMode = 'spawn';
      }
    }
    adapters = await build({
      ...(recorder === undefined ? {} : { traceSink: (sessionId: string) => recorder.sink(sessionId), nativeRecorder: { directory: recorder.directory, module: process.env['WDCC_NATIVE_RECORDER_MODULE'] ?? join(dirname(fileURLToPath(import.meta.url)), 'native-http-recorder.cjs'), env: {
        WDCC_TRACE_MAX_CAPTURE_BYTES: String(config.diagnosticLimits?.maxCaptureBytes ?? 8 * 1024 * 1024),
        WDCC_TRACE_MAX_CAPTURE_CHUNKS: String(config.diagnosticLimits?.maxCaptureChunks ?? 4096),
        WDCC_TRACE_MAX_ACTIVE_CAPTURE_BYTES: String(config.diagnosticLimits?.maxActiveCaptureBytes ?? 64 * 1024 * 1024),
        WDCC_TRACE_MAX_FILE_BYTES: String(config.diagnosticLimits?.maxFileBytes ?? 64 * 1024 * 1024),
        WDCC_TRACE_MAX_QUEUED_BYTES: String(config.diagnosticLimits?.maxQueuedBytes ?? 32 * 1024 * 1024),
        WDCC_TRACE_MAX_ACTIVE_QUEUED_BYTES: String(config.diagnosticLimits?.maxActiveQueuedBytes ?? 64 * 1024 * 1024),
        WDCC_TRACE_MAX_DIRECTORY_BYTES: String(config.diagnosticLimits?.maxDirectoryBytes ?? 512 * 1024 * 1024),
      } } }),
      dsh: {
        mode: dshMode,
        ...(connection === null ? {} : { url: connection.url, cookie: connection.cookie, browserCookie: connection.browserCookie }),
      },
    });
  }
  for (const adapter of adapters) manager.registerAdapter(adapter);

  const { app, hub } = await buildApp({
    config,
    store,
    files,
    manager,
    providers,
    dsh: dshStore,
    recorder,
    webDist: options.webDist ?? process.env['WDCC_WEB_DIST'] ?? join(process.cwd(), 'packages/web/dist'),
    commit: process.env['WDCC_COMMIT'] ?? 'dev',
    builtAt: process.env['WDCC_BUILT_AT'] ?? new Date().toISOString(),
  });

  manager.setHooks({
    onFeed: (sessionId, patch, feedSeq) => hub.broadcastFeed(sessionId, patch, feedSeq),
    onEvent: (event) => hub.broadcastEvent(event),
    onDelta: (sessionId, itemKey, field, append, turnId) => hub.broadcastDelta(sessionId, itemKey, field, append, turnId),
    onUpdate: (sessionId, itemKey, data, turnId) => hub.broadcastUpdate(sessionId, itemKey, data, turnId),
    onStatus: () => undefined,
  });

  await app.listen({ host: config.host, port: config.port });
  if (config.port === 0) {
    const address = app.server.address();
    if (address !== null && typeof address !== 'string') config.port = address.port;
  }
  // F16：启动时只读扫描一次本机配置并导入 Provider
  const scan = await providers.scanLocal().catch(() => ({ imported: 0, skipped: 0 }));
  if (scan.imported > 0) process.stdout.write(`webdcc: 从本机导入了 ${scan.imported} 个 Provider\n`);
  store.pruneCommands();
  try { store.compactFeedStatus(); }
  catch { process.stderr.write('webdcc: 状态通知清理未完成，现有记录继续保留\n'); }

  // The CLI and production service wrappers both enter here. Injected adapters
  // belong to embedded/test servers and do not take over the host process.
  const unbindProcessFaults = options.adapters === undefined ? bindProcessFaults(manager) : undefined;

  let closing: Promise<void> | undefined;
  const shutdown = async (): Promise<void> => {
    const errors: unknown[] = [];
    const attempt = async (name: string, run: () => void | Promise<void>): Promise<void> => {
      try { await shutdownStep(name, run); }
      catch (error) { errors.push(error); }
    };
    // Fastify drains requests and disposes the native supervisors. A stuck
    // connection can prevent onClose from running, so join the same disposal
    // explicitly on failure before invalidating any runtime identities.
    try { await shutdownStep('HTTP', () => app.close()); }
    catch (error) {
      errors.push(error);
      await attempt('HTTP connections', () => {
        app.server.closeAllConnections();
        for (const socket of app.websocketServer.clients) socket.terminate();
      });
      try { await closeNativeSurfaces(app); }
      catch (failure) {
        if (!(error instanceof Error && error.cause === failure)) errors.push(failure);
      }
    }
    await attempt('session manager', () => manager.disposeAll());
    await attempt('recordings', () => recorder?.flush());
    await attempt('database', () => { db.close(); });
    await attempt('process listeners', () => unbindProcessFaults?.());
    if (errors.length) throw new AggregateError(errors, 'WebDCC shutdown failed');
  };

  return {
    url: tokenUrl(config),
    config,
    store,
    manager,
    recorder,
    close: () => closing ??= shutdown(),
  };
}

function bindProcessFaults(manager: SessionManager): () => void {
  let handlingProcessFault = false;
  const reportProcessFault = (kind: 'uncaughtException' | 'unhandledRejection', reason: unknown): void => {
    if (handlingProcessFault) {
      process.stderr.write(`webdcc: repeated ${kind} while fencing active runtimes\n`);
      return;
    }
    handlingProcessFault = true;
    try {
      const fenced = manager.handleProcessFault(kind, reason);
      let detail: string;
      try { detail = String(reason instanceof Error ? reason.stack ?? reason.message : reason); }
      catch { detail = '异常详情无法格式化'; }
      process.stderr.write(`webdcc: ${kind}; fenced ${fenced} active runtime(s); native outcomes remain uncertain\n${detail.slice(0, 2_000)}\n`);
    } catch (failure) {
      process.stderr.write(`webdcc: ${kind} boundary failed; active native outcomes remain uncertain\n${failure instanceof Error ? failure.message : String(failure)}\n`);
    } finally {
      handlingProcessFault = false;
    }
  };
  const onUncaughtException = (error: Error): void => reportProcessFault('uncaughtException', error);
  const onUnhandledRejection = (reason: unknown): void => reportProcessFault('unhandledRejection', reason);
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);
  return () => {
    process.removeListener('uncaughtException', onUncaughtException);
    process.removeListener('unhandledRejection', onUnhandledRejection);
  };
}

const isEntrypoint = ((): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === `file://${entry}` || import.meta.url.endsWith(entry.replace(/^.*?(\/packages\/)/, '$1'));
})();

if (isEntrypoint) {
  let server: RunningServer;
  let config: Config;
  try {
    config = loadConfig();
    server = await start(config);
  } catch (error) {
    process.stderr.write(`webdcc: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  if (config.host === '0.0.0.0' || config.host === '::') {
    process.stderr.write(`webdcc: 正在所有网卡上监听 ${config.host}（端口 ${config.port}）。其他设备可使用本机 IP 和端口访问，需要 token。仅需本机访问时，设置 WDCC_HOST=127.0.0.1。\n`);
  }
  process.stdout.write(`webdcc: ${server.url}\n`);
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void server.close().then(() => process.exit(0), (error: unknown) => {
      const count = error instanceof AggregateError ? error.errors.length : 1;
      process.stderr.write(`webdcc: shutdown failed in ${count} cleanup step(s)\n`);
      process.exit(1);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
