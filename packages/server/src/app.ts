import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { SlashControlResult } from '@webdcc/protocol';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { authorityOf, authState, cookieHeaderValue, cookieNameFor, isAuthenticated, issueCookie, tokenEquals, requestBoundaryError } from './auth.js';
import type { Config } from './config.js';
import { CommandDispatcher } from './dispatcher.js';
import type { FileStore } from './files.js';
import { LiveHub, type HubTiming } from './hub.js';
import type { SessionManager } from './manager.js';
import type { ProviderRegistry } from './providers.js';
import type { DshConnectionStore } from './dsh-connection.js';
import { registerRoutes } from './rest.js';
import { startSystemMetrics } from './system-metrics.js';
import type { Store } from './store.js';
import type { InteractionRecorder } from './interaction-recorder.js';
import { isImagePath, workspaceAsset, sendWorkspaceAsset } from './workspace-assets.js';
import { registerNativeSurfaces } from './native-surfaces-integration.js';
import { createDshNativeSurface, type DshSurfaceConnection } from './dsh-native-surface.js';
import { payloadHash } from './command-journal.js';
import { registerWorkspacePreview } from './workspace-preview.js';

// A 1M-character draft can appear in both text and contentParts, with up to
// six JSON bytes per character. File transfers use HTTP, not socket frames.
const MAX_WS_PAYLOAD = 16 * 1024 * 1024;
const SHELL_FILES = new Set(['/index.html', '/manifest.webmanifest', '/sw.js', '/registerSW.js', '/favicon.ico', '/theme-init.js']);

function hasUnsafePathCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || value[i] === '\\') return true;
  }
  return false;
}

function decodedPath(url: string): string | undefined {
  const raw = url.split('?', 1)[0];
  if (!raw?.startsWith('/') || /%2f/i.test(raw)) return undefined;
  let path: string;
  try { path = decodeURIComponent(raw); }
  catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  if (hasUnsafePathCharacter(path) || /%[\da-f]{2}|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/i.test(path)) return undefined;
  return path;
}

function validRecoveryTarget(target: unknown): boolean {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || hasUnsafePathCharacter(target)) return false;
  const url = new URL(target, 'http://webdcc.invalid');
  const path = decodedPath(url.pathname);
  return url.origin === 'http://webdcc.invalid' && path !== undefined && !/^\/api(?:\/|$)/.test(path);
}

function publicHttpRoute(method: string, route: FastifyRequest['routeOptions']): boolean {
  if (route.url === '/workspace-preview/:ticket/*') return ['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (route.url === '/') return true;
  // With wildcard:false @fastify/static records the exact file on each route.
  // An API or a fallback that merely looks like an asset is never public.
  if (!route.url || (route.config as { file?: string }).file !== route.url) return false;
  return SHELL_FILES.has(route.url) || /^\/(?:assets|fonts)\//.test(route.url) || /^\/workbox-[\w-]+\.js$/.test(route.url);
}

async function viteAssets(root: string): Promise<Set<string>> {
  const manifest = join(root, '.vite', 'manifest.json');
  const files = new Set<string>();
  if (!existsSync(manifest)) return files;
  const entries = JSON.parse(await readFile(manifest, 'utf8')) as Record<string, { file: string; css?: string[]; assets?: string[] }>;
  for (const entry of Object.values(entries)) {
    for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) {
      if (/^assets\/[^/\\]+-[\w-]{8}\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|jpe?g|webp|avif|gif|wasm)$/.test(file)) files.add(file);
    }
  }
  return files;
}

function applicationError(error: unknown, _request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const { statusCode, message, code } = (error ?? {}) as { statusCode?: number; message?: string; code?: unknown };
  const status = statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : 500;
  reply.status(status).type('application/json').header('cache-control', 'no-store');
  return reply.send({
    error: typeof message === 'string' && message.length > 0 ? message : (status >= 500 ? 'Internal Server Error' : 'Bad Request'),
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
  });
}

const APP_SHELL_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: http: https:",
  "connect-src 'self' ws: wss:",
].join('; ');

function appShellHeaders(reply: FastifyReply, nonce?: string): FastifyReply {
  const policy = nonce === undefined ? APP_SHELL_POLICY : `${APP_SHELL_POLICY}; script-src 'self' 'nonce-${nonce}'`;
  return reply.header('cache-control', 'no-store')
    .header('referrer-policy', 'no-referrer')
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', policy);
}

export interface BuildAppOptions {
  config: Config;
  store: Store;
  files: FileStore;
  manager: SessionManager;
  providers: ProviderRegistry;
  dsh: DshConnectionStore;
  webDist?: string;
  commit?: string;
  builtAt?: string;
  recorder?: InteractionRecorder;
  hubTiming?: HubTiming;
}

export interface BuiltApp {
  app: FastifyInstance;
  hub: LiveHub;
  dispatcher: CommandDispatcher;
}

const UNAUTHORIZED_HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WebDCC</title>
<style>:root{color-scheme:light dark;font-family:system-ui;color:#0f1115;background:#f9fafb}*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;line-height:1.8}.access-card{width:min(100%,400px);padding:32px;border:1px solid #e4e7ed;border-radius:16px;background:#fff;overflow-wrap:anywhere}.brand{font-size:24px;letter-spacing:-.8px}h1{font-size:21px;margin:28px 0 12px}p{font-size:13px;color:#61666b}.access-note{padding:14px;background:#f5f7fa;border-radius:8px}@media(prefers-color-scheme:dark){:root{background:#151517;color:#f9fafb}.access-card{background:#1b1b1c;border-color:#353638}p{color:#cfd3d6}.access-note{background:#232324}}</style>
<body><main class="access-card"><div class="brand">WebDCC</div><h1>需要有效的访问链接</h1>
<p>请用启动时打印的带 token 链接打开本页（终端里的 <code>dsh</code> 风格提示行）。</p><p class="access-note">使用该实例提供的访问链接重新打开。</p>
</main></body></html>`;

/** 过渡期：合法但旧名字的 Cookie 换发按 Host 派生的新名字（F18） */
function reissueIfLegacy(token: string, request: FastifyRequest, reply: FastifyReply, authority: string): void {
  if (authState(token, request.headers.cookie, authority) !== 'legacy') return;
  reply.header('set-cookie', cookieHeaderValue(cookieNameFor(authority), issueCookie(token), request.protocol === 'https'));
}

export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  const { config, store, files, manager } = options;
  store.nativeEvents.addSecret(config.token);
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024, trustProxy: config.trustProxy ?? false });
  const dispatcher = new CommandDispatcher(store, manager, files, options.recorder);
  const hub = new LiveHub(store, manager, dispatcher, config.token, `${config.host}:${config.port}`, options.hubTiming);

  app.setErrorHandler(applicationError);
  await app.register(websocket, { options: { maxPayload: MAX_WS_PAYLOAD } });
  const mainHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host.includes(':') ? `[${config.host}]` : config.host;
  const dshSurface = await createDshNativeSurface({ publicOrigin: config.nativeDshPublicOrigin,
    applicationOrigins: config.publicOrigins?.length ? config.publicOrigins : [`http://${mainHost}:${config.port}`],
    connection: () => {
      const adapter = manager.adapter('dsh') as { nativeBrowserConnection?: () => DshSurfaceConnection | null | undefined } | undefined;
      const runtime = adapter?.nativeBrowserConnection?.();
      // A stopped/cold owned Host explicitly revokes its surface. Only attach
      // mode or adapters without this capability use the persisted connection.
      return runtime === undefined ? options.dsh.connection : runtime;
    },
    authRevision: () => payloadHash(config.token),
  });
  if (config.nativeDshPublicOrigin) await dshSurface.start({ host: config.nativeDshListenHost ?? '127.0.0.1', port: config.nativeDshListenPort ?? 8788 });
  app.addHook('onClose', () => dshSurface.close());

  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const route = request.routeOptions;
    const upgrade = request.ws || request.headers.upgrade?.toLowerCase() === 'websocket';
    const boundaryError = requestBoundaryError(request.headers, request.protocol, request.method, upgrade || route.url === '/api/ws', config);
    if (boundaryError !== undefined) return reply.status(403).send({ error: boundaryError });
    const path = decodedPath(request.url);
    if (path === undefined) return reply.status(400).send({ error: 'invalid path' });
    if (!upgrade && publicHttpRoute(request.method, route)) return;
    // Fastify leaves route.url undefined for an unmatched method. Let invalid
    // preview methods reach the not-found handler instead of failing auth first.
    if (!upgrade && route.url === undefined && /^\/workspace-preview(?:\/|$)/.test(path)) return;
    const authority = authorityOf(request.headers, config.host, config.port);
    if (!isAuthenticated(config.token, request.headers.cookie, authority)) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    return undefined;
  });

  // 用 token 换 Cookie（SPEC 12.1）
  app.get('/', async (request, reply) => {
    appShellHeaders(reply);
    const query = request.query as { token?: string };
    const authority = authorityOf(request.headers, config.host, config.port);
    if (typeof query.token === 'string' && query.token !== '') {
      if (!tokenEquals(config.token, query.token)) return reply.status(403).type('text/html').send(UNAUTHORIZED_HTML);
      reply.header('set-cookie', cookieHeaderValue(cookieNameFor(authority), issueCookie(config.token), request.protocol === 'https'));
      return reply.redirect('/', 302);
    }
    if (options.webDist !== undefined && existsSync(join(options.webDist, 'index.html'))) {
      if (!isAuthenticated(config.token, request.headers.cookie, authority)) return reply.status(401).type('text/html').send(UNAUTHORIZED_HTML);
      reissueIfLegacy(config.token, request, reply, authority);
      return reply.type('text/html').sendFile('index.html');
    }
    if (!isAuthenticated(config.token, request.headers.cookie, authority)) return reply.status(401).type('text/html').send(UNAUTHORIZED_HTML);
    reissueIfLegacy(config.token, request, reply, authority);
    return reply
      .type('text/html')
      .send('<!doctype html><meta charset="utf-8"><title>WebDCC</title><body style="font-family:system-ui;padding:48px"><h1>WebDCC</h1><p>服务端已就绪。前端（M2）尚未构建。</p>');
  });

  // Existing service workers exclude /api/ navigations. This authenticated
  // entry can load the current shell even when an old worker serves index.
  app.get('/api/app', async (request, reply) => {
    if (options.webDist === undefined || !existsSync(join(options.webDist, 'index.html'))) return reply.status(404).send({ error: '前端尚未构建' });
    const to = (request.query as { to?: unknown }).to;
    if (to !== undefined && !validRecoveryTarget(to)) return reply.status(400).send({ error: '页面地址无效' });
    const target = JSON.stringify(to ?? '/').replaceAll('<', '\\u003c');
    const nonce = randomBytes(18).toString('base64');
    const bootstrap = `<script nonce="${nonce}">window.__wdccAppRecovery=(async()=>{history.replaceState(null,'',${target});try{if('serviceWorker' in navigator){const rows=await navigator.serviceWorker.getRegistrations();await Promise.all(rows.filter(r=>{const worker=r.active||r.waiting||r.installing;return r.scope===location.origin+'/'&&worker&&new URL(worker.scriptURL).pathname==='/sw.js'}).map(r=>r.unregister()));}}catch{/* Storage restrictions must not prevent the current page from opening. */}})();</script>`;
    const html = await readFile(join(options.webDist, 'index.html'), 'utf8');
    return appShellHeaders(reply, nonce).type('text/html').send(html.replace('<head>', '<head>' + bootstrap));
  });

  if (options.webDist !== undefined && existsSync(options.webDist)) {
    const root = options.webDist;
    const immutable = await viteAssets(root);
    await app.register(fastifyStatic, {
      root,
      prefix: '/',
      wildcard: false,
      index: false,
      cacheControl: false,
      setHeaders: (response, path) => {
        if (/[/\\]index\.html$/.test(path)) {
          appShellHeaders(response);
          return;
        }
        response.header('x-content-type-options', 'nosniff');
        if (immutable.has(relative(root, path).split(sep).join('/'))) {
          response.header('cache-control', 'public, max-age=31536000, immutable');
        }
      },
    });
  }

  registerRoutes(app, {
    store,
    files,
    manager,
    hub,
    dispatcher,
    version: config.version,
    ...(options.commit === undefined ? {} : { commit: options.commit }),
    ...(options.builtAt === undefined ? {} : { builtAt: options.builtAt }),
    dataDir: config.dataDir,
    providers: options.providers,
    dsh: options.dsh,
    recorder: options.recorder,
    recordFileOperation: options.recorder === undefined ? undefined : event => options.recorder?.file(event),
  });
  registerNativeSurfaces(app, store, manager, config, event => hub.broadcastEvent(event));
  registerWorkspacePreview(app, store, files);
  app.get('/api/dsh/native-surface', () => dshSurface.status());
  app.post('/api/dsh/native-surface/open', { bodyLimit: 1024 }, async request => {
    const body = request.body as { sessionId?: unknown };
    if (!body || typeof body !== 'object' || Object.keys(body).some(key => key !== 'sessionId') || typeof body.sessionId !== 'string') throw Object.assign(new Error('需要目标 DSH 会话'), { statusCode: 400 });
    const session = manager.requireSession(body.sessionId);
    if (session.agent !== 'dsh' || !session.nativeId) throw Object.assign(new Error('此会话没有可读的 DSH 原生身份'), { statusCode: 409 });
    return dshSurface.issueTicket({ nativeId: session.nativeId });
  });
  app.get('/api/sessions/:id/dsh-export', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { commandId?: unknown };
    if (typeof query.commandId !== 'string' || !query.commandId || Object.keys(query).some(key => key !== 'commandId')) throw Object.assign(new Error('需要已确认的导出指令'), { statusCode: 400 });
    const session = manager.requireSession(id);
    const receipt = manager.slashControlResult(id, query.commandId);
    const result = receipt.result as SlashControlResult | undefined;
    const nativeId = result?.download?.nativeId;
    if (session.agent !== 'dsh' || receipt.receipt.state !== 'completed' || result?.failed || result?.download?.kind !== 'dsh-session-log' || !nativeId || nativeId !== session.nativeId) throw Object.assign(new Error('原生导出未确认或会话身份已变化'), { statusCode: 409 });
    const response = await dshSurface.sessionExport(nativeId);
    if (manager.requireSession(id).nativeId !== nativeId) { await response.body?.cancel(); throw Object.assign(new Error('下载期间原生会话身份已变化'), { statusCode: 409 }); }
    if (response.status >= 500) { await response.body?.cancel(); throw Object.assign(new Error('原生导出失败'), { statusCode: response.status }); }
    if (response.ok && response.headers.get('content-type')?.split(';')[0] !== 'application/zip') { await response.body?.cancel(); throw Object.assign(new Error('原生导出没有返回 ZIP 文件'), { statusCode: 502 }); }
    reply.status(response.status).type(response.ok ? 'application/zip' : 'text/plain; charset=utf-8');
    if (response.ok && response.headers.has('content-disposition')) reply.header('content-disposition', response.headers.get('content-disposition')!);
    return response.body === null ? reply.send() : reply.send(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]));
  });
  hub.attach(app);

  app.setNotFoundHandler(async (request, reply) => {
    const path = decodedPath(request.url);
    if (path === undefined) return reply.status(400).send({ error: 'invalid path' });
    if (/^\/(?:api|files|workspace-preview)(?:\/|$)/.test(path)) return reply.status(404).send({ error: 'not found' });
    if (isImagePath(path)) {
      if (!isAuthenticated(config.token, request.headers.cookie, authorityOf(request.headers, config.host, config.port))) return reply.status(401).send({ error: 'unauthorized' });
      for (const workspace of store.listWorkspaces()) {
        const target = await workspaceAsset(workspace.path, path).catch(() => undefined);
        if (target !== undefined) return sendWorkspaceAsset(reply, target, workspace.path);
      }
      return reply.status(404).send({ error: '工作区内没有这张图片' });
    }
    if (options.webDist !== undefined && existsSync(join(options.webDist, 'index.html'))) {
      if (!isAuthenticated(config.token, request.headers.cookie, authorityOf(request.headers, config.host, config.port))) {
        return reply.status(401).send({ error: 'unauthorized' });
      }
      return appShellHeaders(reply).type('text/html').sendFile('index.html');
    }
    return reply.status(404).send({ error: 'not found' });
  });

  const stopMetrics = startSystemMetrics();
  app.addHook('onClose', async () => stopMetrics());
  return { app, hub, dispatcher };
}
