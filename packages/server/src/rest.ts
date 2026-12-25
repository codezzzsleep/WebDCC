import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  BrowseResponse,
  Command,
  DraftDto,
  EventsPageResponse,
  FsListResponse,
  FsReadResponse,
  MetaResponse,
  SessionDetailResponse,
  SessionUsageResponse,
  UploadCompleteResponse,
  UploadInitResponse,
  UploadStatusResponse,
  WorkspaceDto,
  InputContent,
  InteractionEventResponse,
  SlashControlRequest,
} from '@webdcc/protocol';
import type { CommandDispatcher } from './dispatcher.js';
import type { ProviderRegistry } from './providers.js';
import { parseDshLink, type DshConnection, type DshConnectionStore } from './dsh-connection.js';
import { attachToDshCredentials, verifiedDshHostClient, type DshHostClient, isAllowedEndpoint } from '@webdcc/adapter-dsh';
import { DshSettingsService } from './native-settings.js';
import type { FileStore } from './files.js';
import type { LiveHub } from './hub.js';
import type { SessionManager } from './manager.js';
import type { Store } from './store.js';
import { fileResponseHeaders, parseSingleRange } from './file-response.js';
import { CapabilityRegistry } from './capability-registry.js';
import { buildManifest } from './build-info.js';
import { isCommand, isInputContent } from '@webdcc/protocol';
import { SystemMetricsReader } from './system-metrics.js';
import { MAX_EDIT_BYTES, WorkspaceFiles, type FileOperation } from './workspace-files.js';
import { listWorkspaceDirectory } from './workspace-list.js';
import { copyWorkspaceAttachment, workspaceAttachmentFilename } from './workspace-attach.js';
import type { InteractionRecorder } from './interaction-recorder.js';
import { workspaceAsset, sendWorkspaceAsset } from './workspace-assets.js';
import { createWorkspaceEntry } from './workspace-create.js';
import { registerNativeControlRoutes } from './native-control-routes.js';
import { prepareSessionReference, sessionReferenceIdentity } from './session-reference.js';
import { SessionReferenceJobs } from './session-reference-jobs.js';
import { readArtifactSkill, readConfigSkill } from './artifact-guide.js';
import { registerArtifactFileRoutes } from './artifact-file-routes.js';

export interface RouteDeps {
  store: Store;
  providers: ProviderRegistry;
  dsh: DshConnectionStore;
  files: FileStore;
  manager: SessionManager;
  hub: LiveHub;
  dispatcher: CommandDispatcher;
  version: string;
  commit?: string;
  builtAt?: string;
  dataDir: string;
  recordFileOperation?: (event: FileOperation) => void;
  recorder?: InteractionRecorder;
}

export { dshCapabilities } from './dsh-capabilities.js';
function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

async function dshClient(connections: Pick<DshConnectionStore, 'connection'>): Promise<DshHostClient> {
  const connection = connections.connection;
  if (connection === null) throw Object.assign(new Error('DSH 尚未连接'), { statusCode: 503 });
  const { client } = await verifiedDshHostClient(connection.url, connection);
  return client;
}

function dshEndpoint(endpoint: string): void {
  if (!isAllowedEndpoint(endpoint)) throw new Error(`DSH 端点不在白名单内：${endpoint}`);
}

/** 解析符号链接后必须仍在工作区内（SPEC 11.1） */
export async function resolveInsideWorkspace(workspacePath: string, requested: string): Promise<string> {
  const root = await realpath(workspacePath);
  const target = await realpath(resolve(root, requested === '/' ? '' : requested));
  const rel = relative(root, target);
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) throw badRequest('路径必须在工作区内');
  return target;
}

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { store, files, manager, dispatcher } = deps;
  const ownedDshConnection = (): { url: string; browserCookie: string; connectedAt: string } | null | undefined => {
    const adapter = manager.adapter('dsh') as { nativeBrowserConnection?: () => { url: string; browserCookie: string; connectedAt: string } | null | undefined } | undefined;
    return adapter?.nativeBrowserConnection?.();
  };
  // Read the currently owned Host without starting one or persisting its
  // transient credential as an attach connection. Re-read for settings CAS.
  const dshConnections = {
    get connection(): DshConnection | null {
      const runtime = ownedDshConnection();
      return runtime === undefined ? deps.dsh.connection : runtime === null ? null : { ...runtime, cookie: runtime.browserCookie };
    },
  };
  registerNativeControlRoutes(app, manager, store);
  const metrics = new SystemMetricsReader(deps.dataDir);
  const referenceJobs = new SessionReferenceJobs(store);
  app.addHook('onClose', () => referenceJobs.close());
  const workspaceFiles = new WorkspaceFiles(deps.recordFileOperation);
  app.get('/api/sessions/:id/trace', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = store.getSession(id);
    if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    if (deps.recorder === undefined) throw Object.assign(new Error('原始轨迹记录未启用'), { statusCode: 503 });
    if ((request.query as { format?: string }).format === 'jsonl') {
      const trace = await deps.recorder.read(id, session.nativeId, session.workspaceId);
      reply.header('content-disposition', `attachment; filename="${id}-trace.jsonl"`);
      return reply.type('application/x-ndjson').send(trace);
    }
    return deps.recorder.summary(id, session.nativeId, session.workspaceId);
  });

  app.get('/api/watchdog', async () => manager.watchdog.view());
  app.get('/api/native-events', async request => {
    const query = request.query as { sessionId?: string; after?: string; limit?: string };
    const after = Number(query.after ?? 0); const limit = Number(query.limit ?? 50);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw badRequest('记录分页参数无效');
    const records = store.nativeEvents.list(query.sessionId, after, limit);
    return { records, next: records.at(-1)?.id ?? after, projectionVersion: 1 };
  });
  app.get('/api/native-events/:id', async request => {
    const id = Number((request.params as { id: string }).id);
    if (!Number.isSafeInteger(id) || id < 1) throw badRequest('原生记录 ID 无效');
    const record = store.nativeEvents.get(id);
    if (record === undefined) throw Object.assign(new Error('原生记录不存在'), { statusCode: 404 });
    return record;
  });
  app.get('/api/sessions/:id/events/:seq/evidence', async request => {
    const { id, seq: value } = request.params as { id: string; seq: string };
    const seq = Number(value);
    if (!Number.isSafeInteger(seq) || seq < 1) throw badRequest('Web 事件序号无效');
    manager.requireSession(id);
    const event = store.listEvents(id, { after: seq - 1, limit: 1 })[0];
    if (event === undefined || event.seq !== seq) throw Object.assign(new Error('Web 事件不存在'), { statusCode: 404 });
    return { event: { ...event, data: store.nativeEvents.diagnosticValue(event.data),
      ...(event.native === undefined ? {} : { native: store.nativeEvents.diagnosticValue(event.native) }) },
      envelope: event.nativeEnvelopeId === undefined ? null : store.nativeEvents.get(event.nativeEnvelopeId) ?? null };
  });
  app.get('/api/sessions/:id/native-terminal-results', async request => {
    const { id } = request.params as { id: string };
    manager.requireSession(id);
    return store.nativeTerminalResults(id);
  });
  app.get('/api/sessions/:id/runtime', async request => {
    const { id } = request.params as { id: string };
    manager.requireSession(id);
    return { owner: store.nativeOwners.get(id) ?? null };
  });
  app.get('/api/sessions/:id/reconciliation', async request => {
    const { id } = request.params as { id: string };
    manager.requireSession(id);
    return { reconciliation: store.reconciliations.get(id), capabilities: manager.recoveryCapabilities(id) };
  });
  app.post('/api/sessions/:id/reconciliation', async request => manager.reconcile((request.params as { id: string }).id));
  app.post('/api/sessions/:id/reconciliation/continue', async request => {
    const revision = (request.body as { revision?: unknown } | null)?.revision;
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw badRequest('需要已读取的接续版本');
    return manager.continueAfterLoss((request.params as { id: string }).id, revision);
  });
  app.post('/api/sessions/:id/reconciliation/apply', async request => {
    const revision = (request.body as { revision?: unknown } | null)?.revision;
    if (typeof revision !== 'string' || revision.length > 100 || revision.length < 1) throw badRequest('需要已读取的核对版本');
    return manager.applyReconciliation((request.params as { id: string }).id, revision);
  });
  app.patch('/api/watchdog', async (request) => {
    try { return manager.watchdog.configure(request.body); }
    catch (error) { throw badRequest(error instanceof Error ? error.message : '无效 Watchdog 设置'); }
  });
  app.post('/api/watchdog/sessions/:id/cancel', async (request) => {
    const { id } = request.params as { id: string };
    manager.requireSession(id);
    manager.watchdog.cancel(id);
    return manager.watchdog.view();
  });

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  app.get('/api/meta', async (): Promise<MetaResponse> => {
    const agents: MetaResponse['agents'] = {};
    for (const adapter of manager.adaptersList()) {
      const probe = await adapter.probe().catch(() => ({
        installed: false,
        pinnedVersion: 'unknown',
        auth: 'unknown' as const,
        notes: ['probe 失败'],
      }));
      const modes = adapter.listAccessModes === undefined ? adapter.accessModes() : await adapter.listAccessModes().catch(() => adapter.accessModes().map(option => ({ ...option, allowed: false, reason: '原生权限目录暂时不可用' })));
      agents[adapter.id] = {
        ...probe,
        adapterKind: adapter.kind ?? 'real',
        accessModes: adapter.kind === 'fake' ? modes : [{ id: 'inherit', label: '沿用原生权限', allowed: true, implemented: true, reason: '新建或恢复时不覆盖原生权限' }, ...modes],
        models: await adapter.listModels(null).catch(() => []),
      };
    }
    return {
      version: deps.version,
      commit: buildManifest?.commit ?? deps.commit ?? process.env['WDCC_COMMIT'] ?? 'unknown',
      builtAt: buildManifest?.builtAt ?? deps.builtAt ?? process.env['WDCC_BUILT_AT'] ?? new Date(0).toISOString(),
      ...(buildManifest === undefined ? {} : { build: buildManifest }),
      agents,
      runningAsRoot: typeof process.getuid === 'function' ? process.getuid() === 0 : false,
    };
  });

  const capabilities = new CapabilityRegistry(store, manager);
  app.get('/api/capabilities', async request => {
    const query = request.query as { workspaceId?: string; revision?: string; sessionId?: string };
    return query.revision === undefined ? capabilities.snapshot(query.workspaceId ?? null, query.sessionId) : capabilities.assertRevision(query.revision, query.workspaceId ?? null, query.sessionId);
  });

  app.get('/api/system/metrics', async () => metrics.read());

  // ---------- workspaces ----------
  app.post('/api/workspaces/:id/native-directory/:agent', { bodyLimit: 20_000 }, async request => {
    const { id, agent } = request.params as { id: string; agent: string };
    const workspace = store.getWorkspace(id); if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const query = (request.body ?? {}) as { offset?: unknown; query?: unknown; cursor?: unknown };
    const offset = query.offset === undefined ? 0 : Number(query.offset);
    if (query.cursor !== undefined && (typeof query.cursor !== 'string' || !query.cursor || query.cursor.length > 4096)) throw badRequest('原生目录游标无效');
    if (!Number.isSafeInteger(offset) || offset < 0 || query.query !== undefined && (typeof query.query !== 'string' || query.query.length > 4096)) throw badRequest('原生目录分页或搜索参数无效');
    const adapter = manager.adaptersList().find(candidate => candidate.id === agent);
    if (adapter?.listNativeSessionDirectory === undefined) throw Object.assign(new Error('此 Agent 未提供只读原生会话目录'), { statusCode: 501 });
    return store.nativeEvents.redact(await adapter.listNativeSessionDirectory(workspace.path, { offset, limit: 50, ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {}), ...(typeof query.query === 'string' && query.query ? { query: query.query } : {}) }));
  });
  app.post('/api/workspaces/:id/native-directory/:agent/preview', { bodyLimit: 4096 }, async request => {
    const { id, agent } = request.params as { id: string; agent: string };
    const workspace = store.getWorkspace(id); if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const body = request.body as { nativeId?: unknown; offset?: unknown; revision?: unknown; profileFingerprint?: unknown; cursor?: unknown } | null;
    if (body?.cursor !== undefined && (typeof body.cursor !== 'string' || !body.cursor || body.cursor.length > 4096)) throw badRequest('原生预览游标无效');
    if (typeof body?.nativeId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(body.nativeId)
      || !Number.isSafeInteger(body.offset) || Number(body.offset) < 0 || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)
      || typeof body.profileFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.profileFingerprint)) throw badRequest('原生预览身份或版本无效');
    const adapter = manager.adaptersList().find(candidate => candidate.id === agent);
    if (adapter?.previewNativeSession === undefined) throw Object.assign(new Error('此 Agent 未提供只读原生会话预览'), { statusCode: 501 });
    return store.nativeEvents.redact(await adapter.previewNativeSession(workspace.path, body.nativeId,
      { offset: Number(body.offset), limit: 50, revision: body.revision, profileFingerprint: body.profileFingerprint, ...(typeof body.cursor === 'string' ? { cursor: body.cursor } : {}) }));
  });

  app.get('/api/workspaces/:id/access-modes/:agent', async request => {
    const { id, agent } = request.params as { id: string; agent: string };
    const workspace = store.getWorkspace(id); if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const adapter = manager.adaptersList().find(candidate => candidate.id === agent);
    if (adapter === undefined) throw badRequest('Agent 不存在');
    const modes = adapter.listAccessModes === undefined ? adapter.accessModes() : await adapter.listAccessModes({ cwd: workspace.path });
    return { modes: adapter.kind === 'fake' ? modes : [{ id: 'inherit', label: '沿用原生权限', allowed: true, implemented: true, source: 'native', reason: '不覆盖原生权限' }, ...modes] };
  });

  app.get('/api/workspaces', async (): Promise<WorkspaceDto[]> => store.listWorkspaces());

  app.post('/api/workspaces', async (request) => {
    const body = request.body as { name?: string; path?: string };
    if (typeof body?.path !== 'string' || body.path.trim() === '') throw badRequest('path 必须是已存在目录的绝对路径');
    if (!isAbsolute(body.path)) throw badRequest('path 必须是绝对路径');
    const info = await stat(body.path).catch(() => undefined);
    if (info === undefined || !info.isDirectory()) throw badRequest('path 必须是已存在目录');
    const canonical = await realpath(body.path);
    const existing = store.findWorkspaceByPath(canonical);
    if (existing !== undefined) return existing.archived === true ? store.archiveWorkspace(existing.id, false) : existing;
    const name = body.name?.trim() !== undefined && body.name.trim() !== '' ? body.name.trim() : basename(canonical);
    return store.createWorkspace(name, canonical);
  });

  app.patch('/api/workspaces/:id', async request => {
    const body = request.body as { archived?: unknown } | null;
    if (typeof body?.archived !== 'boolean' || Object.keys(body).some(key => key !== 'archived')) throw badRequest('需要工作区 archived 状态');
    return store.archiveWorkspace((request.params as { id: string }).id, body.archived);
  });

  app.delete('/api/workspaces/:id', async (request, reply) => {
    store.removeEmptyWorkspace((request.params as { id: string }).id);
    return reply.status(204).send();
  });

  app.get('/api/fs/browse', async (request): Promise<BrowseResponse> => {
    const query = request.query as { path?: string };
    const home = homedir();
    const target = query.path === undefined || query.path === '' ? home : query.path;
    if (!isAbsolute(target)) throw badRequest('path 必须是绝对路径');
    const canonical = await realpath(target).catch(() => undefined);
    if (canonical === undefined) throw badRequest('目录不存在');
    const entries = await readdir(canonical, { withFileTypes: true }).catch(() => []);
    const crumbs: { name: string; path: string }[] = [];
    let cursor = canonical;
    for (;;) {
      crumbs.unshift({ name: cursor === sep ? '/' : basename(cursor), path: cursor });
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return {
      path: canonical,
      home,
      crumbs,
      entries: entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({
          name: entry.name,
          path: join(canonical, entry.name),
          hidden: entry.name.startsWith('.'),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  app.post('/api/fs/mkdir', async (request) => {
    const body = request.body as { parent?: string; name?: string };
    if (typeof body?.parent !== 'string' || !isAbsolute(body.parent)) throw badRequest('parent 必须是绝对路径');
    if (typeof body?.name !== 'string' || body.name.trim() === '' || body.name.includes('/') || body.name.includes('\\')) throw badRequest('目录名不合法');
    const parent = await realpath(body.parent).catch(() => undefined);
    if (parent === undefined) throw badRequest('父目录不存在');
    const target = join(parent, body.name.trim());
    await mkdir(target).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw badRequest('目录已存在');
      throw error;
    });
    return { path: target };
  });

  app.get('/api/workspaces/:id/fs', async (request): Promise<FsListResponse | FsReadResponse> => {
    const { id } = request.params as { id: string };
    const query = request.query as { path?: string; q?: string };
    if (query.path !== undefined && typeof query.path !== 'string' || query.q !== undefined && typeof query.q !== 'string') throw badRequest('目录路径和筛选必须为文本');
    const workspace = store.getWorkspace(id);
    if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const relativePath = query.path ?? '';
    const target = await resolveInsideWorkspace(workspace.path, relativePath).catch(() => undefined);
    if (target === undefined) throw badRequest('路径必须在工作区内');
    const info = await stat(target).catch(() => undefined);
    if (info === undefined) throw Object.assign(new Error('路径不存在'), { statusCode: 404 });

    if (info.isDirectory()) {
      const query2 = query.q?.toLowerCase();
      const { root, entries } = await listWorkspaceDirectory(workspace.path, target);
      return {
        path: relative(root, target) || '.',
        entries: entries
          .filter((entry) => (query2 === undefined ? true : entry.name.toLowerCase().includes(query2)))
          .map((entry) => ({
            name: entry.name,
            path: relative(root, join(target, entry.name)),
            type: entry.isDirectory() ? ('dir' as const) : ('file' as const),
          }))
          .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)),
      };
    }

    return workspaceFiles.read(id, workspace.path, relative(workspace.path, target));
  });

  app.put('/api/workspaces/:id/fs', { bodyLimit: 6 * MAX_EDIT_BYTES + 4096 }, async (request) => {
    const { id } = request.params as { id: string };
    const workspace = store.getWorkspace(id);
    if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const body = request.body as { path?: string; content?: string; version?: string };
    if (typeof body?.path !== 'string' || typeof body?.content !== 'string') throw badRequest('需要文件路径和文本内容');
    if (typeof body.version !== 'string') throw Object.assign(new Error('保存需要读取时的文件版本'), { statusCode: 428 });
    return workspaceFiles.save(id, workspace.path, body.path, body.content, body.version);
  });

  app.post('/api/workspaces/:id/fs', async (request) => {
    const { id } = request.params as { id: string };
    const workspace = store.getWorkspace(id);
    if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const body = request.body as { path?: string; kind?: string; content?: string };
    if (typeof body?.path !== 'string' || body.path.trim() === '') throw badRequest('需要文件路径');
    if (body.kind !== 'file' && body.kind !== 'dir') throw badRequest('kind 必须是 file 或 dir');
    if (body.content !== undefined && typeof body.content !== 'string') throw badRequest('content 必须是文本');
    return createWorkspaceEntry(workspace.path, body.path.trim(), body.kind, body.content ?? '');
  });

  app.get('/api/workspaces/:id/raw', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { path?: string; preview?: string };
    const workspace = store.getWorkspace(id);
    if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const target = await workspaceAsset(workspace.path, query.path ?? '').catch(() => undefined);
    if (target === undefined) throw badRequest('路径必须在工作区内');
    return sendWorkspaceAsset(reply, target, workspace.path, query.preview);
  });

  // ---------- feed / sessions ----------
  app.get('/api/feed', async (request) => {
    const query = request.query as { after?: string };
    const after = Number(query.after ?? '0');
    return { entries: store.feedSince(Number.isFinite(after) ? after : 0, 1000) };
  });

  app.post('/api/sessions/:id/use', async request => {
    const { id } = request.params as { id: string };
    const session = store.getSession(id);
    if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    return { lastUsedAt: session.lastUsedAt ?? session.createdAt };
  });

  app.get('/api/sessions/:id', async (request): Promise<SessionDetailResponse> => {
    const { id } = request.params as { id: string };
    const session = store.getSession(id);
    if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    const hot = manager.hotSnapshot(id);
    return {
      ...session,
      snapshot: hot.items,
      ...(hot.recovery === undefined ? {} : { recovery: hot.recovery }),
      ...(hot.completed === undefined ? {} : { completed: hot.completed }),
      ...(hot.completedRecovery === undefined ? {} : { completedRecovery: hot.completedRecovery }),
    };
  });

  app.get('/api/sessions/:id/usage', async (request, reply): Promise<SessionUsageResponse> => {
    const { id } = request.params as { id: string };
    const usage = store.sessionUsage(id);
    if (usage === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    reply.header('cache-control', 'no-store');
    return usage;
  });

  app.get('/api/sessions/:id/events', async (request): Promise<EventsPageResponse> => {
    const { id } = request.params as { id: string };
    const query = request.query as { before?: string; after?: string; limit?: string };
    if (store.getSession(id) === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    const limit = Math.min(Number(query.limit ?? '200') || 200, 500);
    const events = store.listEvents(id, {
      ...(query.before === undefined ? {} : { before: Number(query.before) }),
      ...(query.after === undefined ? {} : { after: Number(query.after) }),
      limit,
    });
    const first = events[0];
    return { events, hasMore: first !== undefined && first.seq > 1 };
  });

  app.get('/api/sessions/:id/resources', (request, reply) => {
    reply.header('cache-control', 'no-store');
    return store.sessionResources((request.params as { id: string }).id);
  });

  for (const kind of ['inputs', 'artifacts'] as const) app.get(`/api/sessions/:id/${kind}`, (request, reply) => {
    reply.header('cache-control', 'no-store');
    return store.browseSession((request.params as { id: string }).id, kind, request.query as { q?: string; cursor?: string; limit?: string });
  });
  registerArtifactFileRoutes(app, store, workspaceFiles);

  app.get('/api/artifact-skill', async (request, reply) => {
    const text = await readArtifactSkill();
    reply.header('cache-control', 'no-store');
    if ((request.query as { download?: string }).download === '1') {
      return reply.header('content-disposition', 'attachment; filename="SKILL.md"').type('text/markdown; charset=utf-8').send(text);
    }
    return { text };
  });

  app.get('/api/extensions', (request, reply) => {
    reply.header('cache-control', 'no-store');
    return store.extensionSettings((request.query as { scope?: string }).scope);
  });
  app.put('/api/extensions', { bodyLimit: 4096 }, (request, reply) => {
    const body = request.body as { scope?: unknown; revision?: unknown; preferences?: unknown } | null;
    if (typeof body?.scope !== 'string' || typeof body.revision !== 'string') throw badRequest('需要扩展范围与版本');
    reply.header('cache-control', 'no-store');
    return store.saveExtensionSettings(body.scope, body.revision, body.preferences);
  });

  const artifactLocation = (params: unknown) => {
    const { id, seq, offset } = params as { id: string; seq: string; offset: string };
    if (!/^\d+$/.test(seq) || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(seq)) || Number(seq) < 1 || !Number.isSafeInteger(Number(offset))) throw badRequest('Artifact 位置无效');
    return [id, Number(seq), Number(offset)] as const;
  };
  app.get('/api/sessions/:id/artifacts/:seq/:offset', (request, reply) => {
    const { before, beforeId } = request.query as { before?: string; beforeId?: string };
    if ((before !== undefined || beforeId !== undefined) && (typeof before !== 'string' || !Number.isFinite(Date.parse(before)) || typeof beforeId !== 'string' || !/^[a-f0-9-]{36}$/.test(beforeId))) throw badRequest('提交记录位置无效');
    reply.header('cache-control', 'no-store');
    return store.artifactState(...artifactLocation(request.params), before !== undefined && beforeId !== undefined ? { at: before, id: beforeId } : undefined);
  });
  app.post('/api/sessions/:id/artifacts/:seq/:offset/submissions', { bodyLimit: 2_000_000 }, (request, reply) => {
    reply.header('cache-control', 'no-store');
    return store.submitArtifact(...artifactLocation(request.params), request.body);
  });

  app.get('/api/sessions/:id/inputs/:seq', async (request, reply) => {
    const { id, seq } = request.params as { id: string; seq: string };
    reply.header('cache-control', 'no-store');
    return store.inputText(id, Number(seq));
  });
  app.get('/api/sessions/:id/turn-inputs', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { turnId } = request.query as { turnId?: string };
    const session = store.getSession(id);
    if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    if (typeof turnId !== 'string' || turnId.length === 0 || turnId.length > 512) throw Object.assign(new Error('轮次无效'), { statusCode: 400 });
    reply.header('cache-control', 'no-store');
    return { turnId, throughSeq: session.lastSeq, events: store.turnInputs(id, turnId) };
  });

  app.get('/api/sessions/:id/export', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (store.getSession(id) === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    const throughSeq = store.lastSeq(id);
    reply.header('content-type', 'application/x-ndjson; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${id}.jsonl"`);
    const disconnected = () => request.raw.aborted || reply.raw.destroyed || reply.raw.writableEnded;
    const stream = (async function* () {
      let after = 0;
      while (!disconnected()) {
        const page = store.listEvents(id, { after, before: throughSeq + 1, limit: 500 });
        if (page.length === 0) return;
        for (const event of page) {
          if (event.seq > throughSeq || disconnected()) return;
          yield `${JSON.stringify(event)}\n`;
          after = event.seq;
        }
        if (page.at(-1)!.seq >= throughSeq) return;
      }
    })();
    return Readable.from(stream);
  });

  app.get('/api/sessions/:id/reference', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return sessionReferenceIdentity(store, (request.params as { id: string }).id);
  });
  app.get('/api/sessions/:id/pins', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return store.messagePins((request.params as { id: string }).id);
  });
  for (const method of ['PUT', 'DELETE'] as const) app.route({ method, url: '/api/sessions/:id/pins/:seq', handler: async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { id, seq } = request.params as { id: string; seq: string };
    return store.setMessagePin(id, Number(seq), method === 'PUT');
  } });
  app.post('/api/sessions/:id/reference', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return prepareSessionReference(store, (request.params as { id: string }).id);
  });
  app.post('/api/sessions/:id/reference/link', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const link = await referenceJobs.prepare((request.params as { id: string }).id);
    reply.raw.once('finish', () => referenceJobs.start(link.id));
    return link;
  });

  app.get('/api/agents/codex/input-modes', async request => {
    const query = request.query as { sessionId?: string };
    if (query.sessionId !== undefined && (typeof query.sessionId !== 'string' || query.sessionId.length > 256 || query.sessionId === '')) throw badRequest('需要有效的会话身份');
    return manager.inputModes(query.sessionId);
  });

  app.get('/api/sessions/:id/slash-commands', async (request) => {
    const { id } = request.params as { id: string };
    const session = store.getSession(id);
    if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    return manager.slashCommandCatalog(id);
  });

  app.get('/api/agents/:agent/slash-commands', async request => {
    const { agent } = request.params as { agent: string };
    const query = request.query as { workspaceId?: string };
    if (query.workspaceId !== undefined && (typeof query.workspaceId !== 'string' || query.workspaceId === '' || query.workspaceId.length > 256)) throw badRequest('需要有效的工作区身份');
    return manager.previewSlashCommands(agent, query.workspaceId);
  });

  app.get('/api/agents/:agent/input-skills', request => {
    const { agent } = request.params as { agent: string };
    const query = request.query as { workspaceId?: string; sessionId?: string };
    if (typeof query.workspaceId !== 'string' || query.workspaceId === '') throw badRequest('请选择技能所在的工作区');
    return manager.inputSkillCatalog(agent, query.workspaceId, query.sessionId);
  });

  app.post('/api/sessions/:id/slash-commands', async request => {
    const { id } = request.params as { id: string };
    return manager.executeSlashControl(id, request.body as SlashControlRequest);
  });
  app.get('/api/sessions/:id/slash-commands/:commandId', async request => {
    const { id, commandId } = request.params as { id: string; commandId: string };
    return manager.slashControlResult(id, commandId);
  });

  app.get('/api/sessions/:id/subagents', request => {
    const { id } = request.params as { id: string };
    return manager.listSubagents(id);
  });

  app.get('/api/sessions/:id/subagents/:childId/history', request => {
    const { id, childId } = request.params as { id: string; childId: string };
    const query = request.query as { limit?: string; throughSeq?: string; beforeSeq?: string; includeActive?: string };
    if (query.includeActive !== undefined && query.includeActive !== 'true' && query.includeActive !== 'false') throw badRequest('当前输出参数无效');
    const integer = (value: string | undefined, fallback?: number): number | undefined => {
      if (value === undefined) return fallback;
      if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw badRequest('子会话历史分页参数无效');
      return Number(value);
    };
    return manager.readSubagentHistory(id, childId, { limit: integer(query.limit, 100)!,
      ...(query.throughSeq === undefined ? {} : { throughSeq: integer(query.throughSeq) }),
      ...(query.beforeSeq === undefined ? {} : { beforeSeq: integer(query.beforeSeq) }),
      ...(query.includeActive === undefined ? {} : { includeActive: query.includeActive === 'true' }) });
  });

  app.post('/api/sessions/:id/subagents/:childId/prompt', async (request) => {
    const { id, childId } = request.params as { id: string; childId: string };
    const body = request.body as { text?: string; commandId?: string; delivery?: 'queue' | 'steer'; clientTimeZone?: string };
    if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof body.text !== 'string' || body.text.trim() === ''
      || typeof body.commandId !== 'string' || !['queue', 'steer'].includes(body.delivery ?? '')
      || body.clientTimeZone !== undefined && typeof body.clientTimeZone !== 'string'
      || Object.keys(body).some(key => !['text', 'commandId', 'delivery', 'clientTimeZone'].includes(key))) throw badRequest('需要子消息正文、命令身份和交付方式');
    return await manager.sendSubagent(id, childId, body.text, { commandId: body.commandId, delivery: body.delivery!,
      ...(body.clientTimeZone === undefined ? {} : { clientTimeZone: body.clientTimeZone }) }) ?? { accepted: true };
  });

  app.get('/api/sessions/:id/subagents/:childId/prompts/:commandId', request => {
    const { id, childId, commandId } = request.params as { id: string; childId: string; commandId: string };
    return manager.subagentInputReceipt(id, childId, commandId);
  });

  app.post('/api/sessions/:id/subagents/:childId/interrupt', async (request) => {
    const { id, childId } = request.params as { id: string; childId: string };
    const body = request.body as { commandId?: string } | undefined;
    if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => key !== 'commandId') || typeof body.commandId !== 'string')) throw badRequest('停止请求需要有效的命令身份');
    return await manager.interruptSubagent(id, childId, body?.commandId) ?? { accepted: true };
  });

  app.get('/api/sessions/:id/draft', async (request): Promise<DraftDto> => {
    const { id } = request.params as { id: string };
    if (store.getSession(id) === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    return store.getDraft(id);
  });

  app.get('/api/sessions/:id/pending-approvals', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { id } = request.params as { id: string };
    const after = (request.query as { after?: unknown }).after;
    if (after !== undefined && (typeof after !== 'string' || after.length > 2048)) throw badRequest('审批分页身份无效');
    return store.pendingApprovalEvents(id, after as string | undefined);
  });

  app.get('/api/sessions/:id/interactions/:kind', async (request, reply): Promise<InteractionEventResponse> => {
    reply.header('cache-control', 'no-store');
    const { id, kind } = request.params as { id: string; kind: string };
    const interactionId = (request.query as { interactionId?: unknown }).interactionId;
    if (kind !== 'answer' && kind !== 'approve') throw badRequest('交互类型必须是 answer 或 approve');
    if (typeof interactionId !== 'string' || !interactionId || interactionId.length > 2048) throw badRequest('交互身份无效');
    return store.latestInteractionEvent(id, kind, interactionId);
  });

  app.get('/api/sessions/:id/dsh/approval-recovery', async request => {
    const { id } = request.params as { id: string };
    const approvalId = (request.query as { approvalId?: unknown }).approvalId;
    if (typeof approvalId !== 'string' || !approvalId || approvalId.length > 2048) throw badRequest('审批身份无效');
    return manager.dshApprovalRecovery(id, approvalId);
  });

  app.get('/api/sessions/:id/dsh/question-recovery', async request => {
    const { id } = request.params as { id: string };
    const questionId = (request.query as { questionId?: unknown }).questionId;
    if (typeof questionId !== 'string' || !questionId || questionId.length > 2048) throw badRequest('问题身份无效');
    return manager.dshQuestionRecovery(id, questionId);
  });

  app.put('/api/sessions/:id/draft', async (request): Promise<DraftDto> => {
    const { id } = request.params as { id: string };
    if (store.getSession(id) === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    const body = request.body as { text?: unknown; fileIds?: unknown; contentParts?: unknown; expectedRevision?: unknown };
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['text', 'fileIds', 'contentParts', 'expectedRevision'].includes(key)) || typeof body.text !== 'string') throw badRequest('草稿格式无效');
    if (body.expectedRevision === undefined) throw Object.assign(new Error('保存草稿需要已读取的 expectedRevision'), { statusCode: 428 });
    if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) throw badRequest('草稿版本无效');
    let contentParts: InputContent | undefined;
    if (body.contentParts !== undefined) {
      if (!isInputContent(body.contentParts, body.text)) throw badRequest('草稿结构化输入与正文不一致');
      contentParts = body.contentParts;
    }
    const referenced = contentParts?.parts.flatMap(part => 'fileId' in part ? [part.fileId] : []);
    const fileIds = body.fileIds ?? referenced ?? [];
    if (!Array.isArray(fileIds) || fileIds.length > 32 || fileIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id))) throw badRequest('草稿附件引用无效');
    if (referenced !== undefined && JSON.stringify(referenced) !== JSON.stringify(fileIds)) throw badRequest('草稿附件清单与结构化输入顺序不一致');
    // Saving a draft does not activate a native runtime. Only attachment CAS
    // and session grants are checked; capabilities are checked on send.
    for (const fileId of fileIds as string[]) await files.resolveAttachment({ type: 'file', fileId }, id);
    if (contentParts !== undefined) for (const part of contentParts.parts) if ('fileId' in part) await files.resolveAttachment(part, id);
    return store.setDraft(id, body.text, fileIds as string[], { expectedRevision: Number(body.expectedRevision), ...(contentParts === undefined ? {} : { contentParts }) });
  });

  app.post('/api/sessions/:id/attachments', async request => {
    const { id } = request.params as { id: string }; const body = request.body as { fileId?: unknown };
    if (!body || typeof body !== 'object' || Object.keys(body).some(key => key !== 'fileId') || typeof body.fileId !== 'string') throw badRequest('需要明确选择的 fileId');
    const attachment = await files.attachToSession(id, body.fileId);
    const { path: _path, type: _type, ...file } = attachment; return { attached: true, file };
  });

  app.post('/api/commands', async (request, reply) => {
    const body = request.body as { command?: Command; op?: string } & Partial<Command>;
    const command = (body?.command ?? (body as unknown as Command)) as Command;
    if (!isCommand(command)) throw badRequest('命令格式无效');
    const result = await dispatcher.dispatch(command);
    if (result.code === 'command-conflict' || result.code === 'conflict') return reply.status(409).send(result);
    return result;
  });

  app.get('/api/commands/:commandId', async request => {
    const { commandId } = request.params as { commandId: string };
    const command = store.journal.get(commandId);
    if (command === undefined) throw Object.assign(new Error('命令不存在'), { statusCode: 404 });
    return command;
  });

  app.get('/api/sessions/:id/queue', async request => {
    const { id } = request.params as { id: string };
    if (store.getSession(id) === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    return store.queueSnapshot(id);
  });

  app.patch('/api/sessions/:id/queue', async request => {
    const body = request.body as { commandIds?: unknown; expectedRevision?: unknown } | null;
    if (!Array.isArray(body?.commandIds) || body.commandIds.some(id => typeof id !== 'string' || id === '')
      || typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRevision)) throw badRequest('需要已读取的队列版本与命令顺序');
    return manager.reorderQueuedInputs((request.params as { id: string }).id, body.commandIds as string[], body.expectedRevision);
  });

  app.delete('/api/sessions/:id/queue/:commandId', async (request, reply) => {
    const { id, commandId } = request.params as { id: string; commandId: string };
    store.journal.cancel(id, commandId);
    manager.queueChanged(id);
    return reply.status(204).send();
  });

  app.patch('/api/sessions/:id/queue/:commandId', async request => {
    const { id, commandId } = request.params as { id: string; commandId: string };
    const body = request.body as { text?: unknown; replacementId?: unknown; expectedRevision?: unknown; images?: unknown; contentParts?: unknown } | null;
    if (typeof body?.text !== 'string' || body.text.length > 1_000_000 || typeof body.replacementId !== 'string'
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.replacementId) || body.replacementId === commandId
      || typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRevision)) throw badRequest('需要正文、独立修改编号及已读取的队列版本');
    if (body.images !== undefined && (!Array.isArray(body.images) || body.images.length > 32
      || body.images.some(image => typeof image !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(image))
      || new Set(body.images).size !== body.images.length)) throw badRequest('图片编号列表无效');
    if (body.contentParts !== undefined && (!isInputContent(body.contentParts, body.text) || body.images !== undefined)) throw badRequest('结构化消息无效或混合了旧图片字段');
    return manager.editQueuedText(id, commandId, body.replacementId, body.text, body.expectedRevision, body.images as string[] | undefined, body.contentParts as InputContent | undefined);
  });

  app.post('/api/sessions/:id/queue/:commandId/retry', async request => {
    const { id, commandId } = request.params as { id: string; commandId: string };
    await manager.retryQueuedInput(id, commandId); return { accepted: true };
  });

  app.post('/api/sessions/:id/queue/:commandId/recall', async request => {
    const { id, commandId } = request.params as { id: string; commandId: string };
    await manager.recallQueuedInput(id, commandId);
    return { accepted: true };
  });

  // ---------- 测试钩子（只在 WDCC_TEST_HOOKS=1 时存在，SPEC-M8 6.4） ----------
  if (process.env['WDCC_TEST_HOOKS'] === '1') {
    app.post('/api/__test/inject-event', async (request) => {
      const body = request.body as { sessionId?: string; events?: { turnId?: string; itemKey?: string; kind?: string; data?: unknown; native?: unknown; nativeSeq?: number }[] };
      if (typeof body?.sessionId !== 'string' || !Array.isArray(body.events)) throw badRequest('需要 sessionId 与 events');
      if (body.events.length > 1000) throw badRequest('一次最多 1000 条');
      const stored = [];
      for (const event of body.events) {
        stored.push(
          store.appendEvent({
            sessionId: body.sessionId,
            turnId: event.turnId ?? 'injected',
            itemKey: event.itemKey ?? `injected-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            kind: (event.kind ?? 'unknown') as never,
            data: (event.data ?? { nativeType: 'injected' }) as never,
            ...(event.native === undefined ? {} : { native: event.native }),
            ...(event.nativeSeq === undefined ? {} : { nativeSeq: event.nativeSeq }),
          }),
        );
      }
      for (const event of stored) deps.hub.broadcastEvent(event);
      return { ok: true, count: stored.length };
    });

    app.post('/api/__test/dispose', async (request) => {
      const body = request.body as { sessionId?: string };
      if (typeof body?.sessionId !== 'string') throw badRequest('需要 sessionId');
      await manager.dispose(body.sessionId);
      return { ok: true };
    });

    app.get('/api/__test/processes', async () => {
      const processes = manager.adaptersList().flatMap((adapter) =>
        (adapter.debugProcesses?.() ?? []).map((info) => ({ ...info, agent: adapter.id })),
      );
      return {
        server: {
          pid: process.pid,
          port: Number(process.env['WDCC_PORT'] ?? 0),
          dirs: {
            HOME: process.env['HOME'] ?? '',
            CODEX_HOME: process.env['CODEX_HOME'] ?? '',
            CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'] ?? '',
            DSH_HOME: process.env['DSH_HOME'] ?? '',
            WDCC_DATA_DIR: process.env['WDCC_DATA_DIR'] ?? '',
          },
        },
        processes,
      };
    });
  }

  // ---------- DSH 连接 ----------
  app.get('/api/dsh', async () => {
    const connection = dshConnections.connection;
    let version: string | undefined;
    let connected = connection !== null;
    for (const adapter of manager.adaptersList()) {
      if (adapter.id === 'dsh') {
        const probe = await adapter.probe().catch(() => undefined);
        version = probe?.version;
      }
    }
    // A saved attach Cookie can expire while the DSH process keeps running.
    // Validate the connection before advertising it as usable; otherwise the
    // settings page says "已连接" while the first real RPC fails with 401.
    if (connection !== null) {
      try {
        const client = await dshClient(dshConnections);
        dshEndpoint('session/modelCatalog');
        await client.rpc('session/modelCatalog', {});
      } catch {
        connected = false;
      }
    }
    return {
      mode: ownedDshConnection() !== undefined ? 'spawn' : deps.dsh.connection !== null || process.env['WDCC_DSH_MODE'] === 'attach' ? 'attach' : 'spawn',
      url: connection?.url ?? process.env['WDCC_DSH_URL'] ?? null,
      connected,
      ...(connection?.connectedAt === undefined ? {} : { connectedAt: connection.connectedAt }),
      ...(version === undefined ? {} : { version }),
    };
  });

  app.post('/api/dsh/history-search', { bodyLimit: 20_000 }, async request => {
    const { query } = (request.body ?? {}) as { query?: unknown };
    if (typeof query !== 'string' || !query.trim() || query.length > 4_096) throw badRequest('请输入 1–4096 字符的原生历史搜索内容');
    const adapter = manager.adaptersList().find(candidate => candidate.id === 'dsh');
    if (adapter?.searchNativeSessions === undefined) throw Object.assign(new Error('当前 DSH 未提供原生历史搜索'), { statusCode: 501 });
    return adapter.searchNativeSessions(query);
  });

  app.post('/api/dsh/account-view', { bodyLimit: 2048 }, async request => {
    const body = request.body as { locale?: unknown; timezoneOffsetSeconds?: unknown } | null;
    if (typeof body?.locale !== 'string' || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(body.locale) || body.locale.length > 80
      || !Number.isSafeInteger(body.timezoneOffsetSeconds) || Math.abs(Number(body.timezoneOffsetSeconds)) > 86400) throw badRequest('账号读取语言或时区无效');
    const adapter = manager.adaptersList().find(candidate => candidate.id === 'dsh');
    if (adapter?.readNativeAccount === undefined) throw Object.assign(new Error('当前 DSH 未提供账号读取'), { statusCode: 501 });
    return store.nativeEvents.redact(await adapter.readNativeAccount({ version: deps.version, locale: body.locale, timezoneOffsetSeconds: Number(body.timezoneOffsetSeconds) }));
  });

  app.post('/api/dsh/connect', async (request) => {
    const body = request.body as { link?: string };
    if (typeof body?.link !== 'string') throw badRequest('需要 link（DSH 的访问链接）');
    const { url, token } = parseDshLink(body.link);
    const credentials = await attachToDshCredentials(url, token);
    const persist = (): Promise<void> => deps.dsh.save({ url, ...credentials, connectedAt: new Date().toISOString() });
    let attached = false;
    for (const adapter of manager.adaptersList()) {
      if (adapter.id === 'dsh') {
        const dshAdapter = adapter as unknown as { setAttach?: (u: string, c: string, persist: () => Promise<void>, browserCookie?: string) => Promise<void> };
        if (dshAdapter.setAttach !== undefined) { await dshAdapter.setAttach(url, credentials.cookie, persist, credentials.browserCookie); attached = true; }
      }
    }
    if (!attached) await persist();
    return { ok: true, url };
  });

  app.delete('/api/dsh', async () => {
    await deps.dsh.clear();
    for (const adapter of manager.adaptersList()) if (adapter.id === 'dsh') await (adapter as unknown as { disconnect?: () => Promise<void> }).disconnect?.();
    return { ok: true };
  });

  // Native settings writes are scoped to one namespace and the editor's revision.
  const nativeSettings = new DshSettingsService(dshConnections);
  app.get('/api/dsh/presets', async () => {
    const adapter = manager.adaptersList().find(candidate => candidate.id === 'dsh');
    if (adapter?.listPresets === undefined) throw Object.assign(new Error('当前 DSH 未提供原生 Preset 目录'), { statusCode: 501 });
    return adapter.listPresets();
  });

  app.get('/api/dsh/provider', request => nativeSettings.read((request.query as { providerKey?: string }).providerKey));
  app.post('/api/dsh/provider/create-preview', request => nativeSettings.previewCreateProvider(request.body));
  app.post('/api/dsh/provider', request => nativeSettings.createProvider(request.body));
  app.post('/api/dsh/provider/setup', request => nativeSettings.setupProvider(request.body));
  app.patch('/api/dsh/provider/credential', request => nativeSettings.updateCredential(request.body));
  app.post('/api/dsh/provider/preview', request => nativeSettings.previewProvider(request.body));
  app.patch('/api/dsh/provider', request => nativeSettings.updateProvider(request.body));
  app.post('/api/dsh/default-model/preview', request => nativeSettings.previewDefault(request.body));
  app.patch('/api/dsh/default-model', request => nativeSettings.updateDefault(request.body));

  // ---------- config guide & agent self-configuration ----------
  app.get('/api/config/guide', async () => {
    const skillMarkdown = await readConfigSkill();
    return {
      skillName: 'webdcc-config',
      dataDir: deps.dataDir,
      configFiles: [
        { role: '数据库（Provider / 工作区 / 设置）', path: join(deps.dataDir, 'webdcc.db'), writableVia: 'REST API' },
        { role: 'Provider 密钥（0600，受锁保护）', path: join(deps.dataDir, 'secrets.json'), writableVia: 'REST API' },
        { role: '已忽略的本机扫描来源', path: join(deps.dataDir, 'provider-ignored.json'), writableVia: 'REST API' },
        { role: 'DSH Host 连接配置', path: join(deps.dataDir, 'dsh-connection.json'), writableVia: 'REST API' },
      ],
      agentAdaptations: [
        { agent: 'codex', protocol: 'openai-responses', nativeConfig: '~/.codex/config.toml', extraFields: ['endpoints.openai-responses', 'codexCatalogPath'], skillDelivery: '会话启动自动挂载 skillRoots (webdcc-config)' },
        { agent: 'claude-code', protocol: 'anthropic-messages', nativeConfig: '~/.claude/settings.json', extraFields: ['endpoints.anthropic-messages', 'claudeSonnetModel'], skillDelivery: '会话启动自动加载本地插件 .claude-plugin (webdcc-config)' },
        { agent: 'antigravity', protocol: 'gemini-api', nativeConfig: 'GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY', extraFields: ['endpoints.gemini-api', 'apiKey (required)'], skillDelivery: '会话 --add-dir 挂载 .agents/skills + 全局 ~/.gemini/config/skills/webdcc-config' },
        { agent: 'dsh', protocol: 'dsh-host', nativeConfig: 'DSH Host RPC (/api/dsh/provider*)', extraFields: ['api', 'input', 'contextWindow', 'maxTokens', 'reasoningEfforts'], skillDelivery: '自动同步至 $DSH_HOME/skills/webdcc-config（热加载）' },
      ],
      apiEndpoints: [
        { method: 'GET', path: '/api/config/guide', description: '读取实时配置路径、各 Agent 适配字段与 Skill 说明' },
        { method: 'GET', path: '/api/providers', description: '列出所有统一 Provider' },
        { method: 'POST', path: '/api/providers', description: '创建统一 Provider（支持多协议与分协议端点）' },
        { method: 'PATCH', path: '/api/providers/:id', description: '更新统一 Provider、协议、分协议端点或模型' },
        { method: 'DELETE', path: '/api/providers/:id', description: '删除未被引用的 Provider' },
        { method: 'POST', path: '/api/providers/scan', description: '扫描并导入本机 Codex / Claude / Antigravity 配置' },
        { method: 'GET', path: '/api/dsh/provider', description: '查看当前 DSH Provider 与模型能力' },
        { method: 'POST', path: '/api/dsh/provider/setup', description: '创建 DSH 第三方 Provider' },
      ],
      skillMarkdown,
    };
  });

  // ---------- providers / models ----------
  app.get('/api/providers', async () => deps.providers.list());

  app.post('/api/providers/scan', async () => deps.providers.scanLocal());

  app.post('/api/providers/restore-ignored', async () => {
    await deps.providers.restoreIgnored();
    return deps.providers.scanLocal();
  });

  app.post('/api/providers', async (request) => {
    const body = request.body as { name?: string; baseUrl?: string; protocols?: string[]; endpoints?: Record<string, string>; models?: string[]; modelDetails?: { id?: string; name?: string; reasoningEfforts?: string[] }[]; apiKey?: string; codexCatalogPath?: string; claudeSonnetModel?: string | null };
    if (typeof body?.name !== 'string' || typeof body?.baseUrl !== 'string') throw badRequest('需要 name 与 baseUrl');
    return deps.providers.create({
      name: body.name,
      baseUrl: body.baseUrl,
      protocols: Array.isArray(body.protocols) ? body.protocols : [],
      ...(typeof body.endpoints === 'object' && body.endpoints !== null ? { endpoints: body.endpoints } : {}),
      models: Array.isArray(body.models) ? body.models : [],
      ...(Array.isArray(body.modelDetails) ? { modelDetails: body.modelDetails.filter((model): model is { id: string; name: string; reasoningEfforts?: string[] } => typeof model.id === 'string' && typeof model.name === 'string') } : {}),
      ...(body.apiKey === undefined ? {} : { apiKey: body.apiKey }),
      ...(body.codexCatalogPath === undefined ? {} : { codexCatalogPath: body.codexCatalogPath }),
      ...(body.claudeSonnetModel === undefined ? {} : { claudeSonnetModel: body.claudeSonnetModel }),
    });
  });

  app.patch('/api/providers/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown>;
    const endpoint = body['endpoint'] as { protocol?: unknown; url?: unknown } | undefined;
    let endpointUpdate: { protocol: string; url: string } | undefined;
    if (endpoint !== undefined) {
      if (typeof endpoint?.protocol !== 'string' || typeof endpoint.url !== 'string') throw badRequest('需要协议和地址');
      endpointUpdate = { protocol: endpoint.protocol, url: endpoint.url };
    }
    const updated = await deps.providers.update(id, {
      ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
      ...(typeof body['baseUrl'] === 'string' ? { baseUrl: body['baseUrl'] } : {}),
      ...(typeof body['endpoints'] === 'object' && body['endpoints'] !== null ? { endpoints: body['endpoints'] as Record<string, string> } : {}),
      ...(endpointUpdate === undefined ? {} : { endpoint: endpointUpdate }),
      ...(Array.isArray(body['protocols']) ? { protocols: body['protocols'] as string[] } : {}),
      ...(Array.isArray(body['models']) ? { models: body['models'] as string[] } : {}),
      ...(Array.isArray(body['modelDetails']) ? { modelDetails: body['modelDetails'] as { id: string; name: string; reasoningEfforts?: string[] }[] } : {}),
      ...(typeof body['apiKey'] === 'string' ? { apiKey: body['apiKey'] } : {}),
      ...(typeof body['codexCatalogPath'] === 'string' ? { codexCatalogPath: body['codexCatalogPath'] } : {}),
      ...(body['claudeSonnetModel'] === undefined ? {} : { claudeSonnetModel: body['claudeSonnetModel'] as string | null }),
    });
    if (updated === undefined) throw Object.assign(new Error('Provider 不存在'), { statusCode: 404 });
    return updated;
  });

  app.post('/api/providers/:id/local-change', async request => {
    const { id } = request.params as { id: string };
    const { action } = (request.body ?? {}) as { action?: unknown };
    if (action !== 'update' && action !== 'ignore') throw badRequest('需要 update 或 ignore');
    const provider = await deps.providers.resolveLocalChange(id, action);
    if (provider === undefined) throw Object.assign(new Error('Provider 不存在'), { statusCode: 404 });
    return provider;
  });

  app.delete('/api/providers/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await deps.providers.remove(id);
    return reply.status(204).send();
  });

  app.get('/api/models', async (request) => {
    const query = request.query as { agent?: string; providerId?: string };
    const agent = query.agent ?? '';
    const providerId = query.providerId === undefined || query.providerId === '' ? null : query.providerId;
    if (providerId === null) {
      // 原生登录 / DSH 自己的设置：模型列表来自 adapter（DSH 用 session/modelCatalog）
      const adapter = manager.adaptersList().find((item) => item.id === agent);
      const models = adapter === undefined ? [] : await adapter.listModels(null).catch(() => []);
      return { models: models.map((model) => model.id), options: models };
    }
    const models = deps.providers.modelsFor(agent, providerId);
    const details = deps.providers.get(providerId)?.modelDetails ?? [];
    const provider = deps.providers.runtimeConfig(providerId);
    const adapter = manager.adaptersList().find(item => item.id === agent);
    // Read the same native Provider configuration used for session creation.
    // Legacy Provider rows may only contain model names, not capabilities.
    const nativeModels = agent === 'codex' && models.length > 0 && provider !== null && adapter !== undefined
      ? await adapter.listModels(providerId, provider).catch(() => []) : [];
    return { models, options: models.map(id => {
      const detail = details.find(model => model.id === id);
      const native = nativeModels.find(model => model.id === id);
      return { ...native, id, label: detail?.name ?? native?.label ?? id,
        ...(detail?.reasoningEfforts === undefined ? {} : { reasoningEfforts: detail.reasoningEfforts }),
        source: detail?.reasoningEfforts !== undefined || native === undefined ? 'provider-config' : native.source ?? 'codex:model/list' };
    }) };
  });

  // ---------- uploads ----------
  app.post('/api/uploads', async (request): Promise<UploadInitResponse & { existingFileId?: string }> => {
    const body = request.body as { name?: string; size?: number; sha256?: string; mime?: string; sessionId?: string };
    if (typeof body?.name !== 'string' || typeof body?.size !== 'number' || (body?.sha256 !== undefined && typeof body.sha256 !== 'string')) {
      throw badRequest('需要 name、size；sha256 可选');
    }
    if (body.sessionId !== undefined && typeof body.sessionId !== 'string') throw badRequest('上传会话身份无效');
    return files.initUpload({ name: body.name, size: body.size, sha256: body.sha256, mime: body.mime ?? 'application/octet-stream', ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }) });
  });

  app.put('/api/uploads/:uploadId/chunks/:index', async (request) => {
    const { uploadId, index } = request.params as { uploadId: string; index: string };
    const buffer = request.body as Buffer;
    if (!Buffer.isBuffer(buffer)) throw badRequest('chunk 必须是 application/octet-stream');
    return files.writeChunk(uploadId, Number(index), buffer);
  });

  app.get('/api/uploads/:uploadId', async (request): Promise<UploadStatusResponse> => {
    const { uploadId } = request.params as { uploadId: string };
    return files.uploadStatus(uploadId);
  });

  app.post('/api/uploads/:uploadId/complete', async (request): Promise<UploadCompleteResponse> => {
    const { uploadId } = request.params as { uploadId: string };
    return files.completeUpload(uploadId);
  });

  app.delete('/api/uploads/:uploadId', async (request, reply) => {
    const { uploadId } = request.params as { uploadId: string };
    await files.cancelUpload(uploadId);
    return reply.status(204).send();
  });

  // ---------- 附件：把上传的文件放进工作区（SPEC-M8 F7） ----------
  app.post('/api/workspaces/:id/attach', async (request) => {
    const { id } = request.params as { id: string };
    const body = request.body as { fileId?: string; name?: string };
    const workspace = store.getWorkspace(id);
    if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    if (typeof body?.fileId !== 'string') throw badRequest('需要 fileId');
    if (body.name !== undefined && typeof body.name !== 'string') throw badRequest('附件文件名必须为文本');
    const found = await files.readAll(body.fileId);
    if (found === undefined) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
    if (found.buffer.byteLength > 100 * 1024 * 1024) throw Object.assign(new Error('文件超过 100 MB 上限'), { statusCode: 413 });
    const original = body.name ?? found.file.name;
    const safeName = original.replace(/[/\\]/g, '_');
    const copied = await copyWorkspaceAttachment(workspace.path, workspaceAttachmentFilename(body.fileId, safeName), found.buffer);
    return {
      path: copied.path,
      name: safeName,
      fileId: body.fileId,
      size: found.buffer.byteLength,
      url: `/files/${body.fileId}`,
    };
  });

  // ---------- files ----------
  app.get('/files/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { preview } = request.query as { preview?: string };
    const file = files.metadata(id);
    if (file === undefined) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
    const etag = `"${file.sha256}"`;
    reply.header('cache-control', 'private, max-age=31536000, immutable');
    reply.header('etag', etag);
    reply.header('accept-ranges', 'bytes');
    const ifNoneMatch = request.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some(value => {
      const candidate = value.trim();
      return candidate === '*' || candidate === etag || candidate.replace(/^W\//, '') === etag;
    })) {
      const verified = await files.readPrefix(id, 16);
      if (verified === undefined) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
      fileResponseHeaders(reply, verified.file.name, verified.buffer, preview);
      return reply.status(304).send();
    }

    const parsedRange = parseSingleRange(typeof request.headers.range === 'string' ? request.headers.range : undefined, file.size);
    if (parsedRange !== undefined && 'unsatisfiable' in parsedRange) {
      const verified = await files.readPrefix(id, 16);
      if (verified === undefined) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
      fileResponseHeaders(reply, verified.file.name, verified.buffer, preview);
      reply.header('content-range', `bytes */${file.size}`);
      reply.header('content-length', '0');
      return reply.status(416).send();
    }
    const range = parsedRange !== undefined && !('unsatisfiable' in parsedRange) ? parsedRange : undefined;

    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    try {
      if (range !== undefined) {
        const found = await files.readRange(id, range.start, range.end, controller.signal);
        if (found === undefined) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
        fileResponseHeaders(reply, found.file.name, found.head, preview);
        reply.status(206);
        reply.header('content-range', `bytes ${range.start}-${range.end}/${file.size}`);
        reply.header('content-length', found.buffer.byteLength);
        return reply.send(found.buffer);
      }
      const found = await files.readAll(id, controller.signal);
      if (found === undefined) throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
      fileResponseHeaders(reply, found.file.name, found.buffer, preview);
      reply.header('content-length', found.buffer.byteLength);
      return reply.send(found.buffer);
    } finally {
      request.raw.off('aborted', abort);
    }
  });
}

export function sendJsonError(reply: FastifyReply, error: unknown): FastifyReply {
  const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
  const rawCode = (error as { code?: unknown }).code;
  const code = typeof rawCode === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(rawCode) ? rawCode : undefined;
  const nativeUncertainty = code === 'uncertain' || code === 'native-outcome-uncertain';
  if (statusCode >= 500 && ![501, 503].includes(statusCode) && !nativeUncertainty) {
    console.error('[webdcc] unexpected HTTP error', { statusCode, code, name: error instanceof Error ? error.name : typeof error });
    return reply.status(statusCode).send({ error: 'Internal Server Error' });
  }
  if (nativeUncertainty) {
    return reply.status(statusCode).send({ error: '原生执行结果待核对', code });
  }
  const message = error instanceof Error ? error.message : '请求无效';
  return reply.status(statusCode).send({ error: message, ...(code === undefined ? {} : { code }) });
}

export function requireQuery(request: FastifyRequest): (key: string) => string | undefined {
  const query = request.query as Record<string, string | undefined>;
  return (key) => query[key];
}
