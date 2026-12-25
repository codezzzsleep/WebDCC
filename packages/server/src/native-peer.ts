import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { once } from 'node:events';
import * as pty from 'node-pty';
import WebSocket, { WebSocketServer } from 'ws';
import type { RuntimeIdentity } from '@webdcc/protocol';
import { NativeTerminalOutput } from './native-terminal-buffer.js';
import { nativeSurfaceError } from './native-surface.js';
import { tokenEquals } from './auth.js';

export interface NativePeerContext {
  identity: RuntimeIdentity; nativeId: string; nativeVersion: string; socketPath: string;
  executable: string; cwd: string; env: Record<string, string>;
  assert(): void;
  hold(): () => void;
  record(direction: 'in' | 'out', channel: string, frame: Record<string, unknown>): boolean;
}
export interface NativePeerView {
  id: string; sourceSessionId: string; ownerSessionId: string; generation: number;
  agent: 'codex'; intent: 'live-session'; nativeId: string | null; nativeVersion: string;
  nativeIdentityVerified: boolean; cwd: string; rows: number; cols: number;
  state: 'running' | 'closing' | 'exited' | 'uncertain'; exitCode: number | null;
  outputTruncated: boolean; logDownloadAvailable: boolean;
}
interface Client { send(frame: unknown): void; close(code: number, reason: string): void }
interface Peer {
  context: NativePeerContext; view: NativePeerView; process: pty.IPty; output: NativeTerminalOutput;
  clients: Set<Client>; release(): void; closeTransport(): void;
  exited: Promise<void>; check: ReturnType<typeof setInterval>;
  stopping?: Promise<void>;
}

const MAX_PEERS = 8;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_QUEUE_BYTES = 1024 * 1024;
const MAX_QUEUE_ENTRIES = 1024;
const identityMethods = new Set(['thread/resume', 'thread/start', 'thread/fork']);

function frameBytes(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  return Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
}

function forward(socket: WebSocket, data: Buffer, binary: boolean): void {
  // A large history response may fill one native frame. Never stack more
  // frames behind a slow consumer or retry a partially delivered request.
  const limit = socket.bufferedAmount === 0 ? MAX_FRAME_BYTES : MAX_QUEUE_BYTES;
  if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount + data.length > limit) throw nativeSurfaceError('原生视图连接背压');
  socket.send(data, { binary });
}

/** A native TUI peer shares the hosted process. It never acquires or releases
 * the structured session's writer, and peer frames never enter its handler. */
export class NativePeerSupervisor {
  private readonly peers = new Map<string, Peer>();
  private readonly retired = new Map<string, Pick<Peer, 'view' | 'output'>>();
  private readonly opening = new Set<string>();
  private disposed = false;
  constructor(private readonly resolve: (sessionId: string) => Promise<NativePeerContext>, private readonly logRoot: string) {}
  list(sessionId: string): NativePeerView[] { return [...this.peers.values()].filter(p => p.view.sourceSessionId === sessionId).map(p => ({ ...p.view })); }
  get(id: string): NativePeerView { return { ...(this.retired.get(id) ?? this.require(id)).view }; }
  private require(id: string): Peer { const value = this.peers.get(id); if (!value) throw nativeSurfaceError('原生视图已关闭', 404); return value; }
  async create(sessionId: string, _intent: 'live-session', options: { rows?: number; cols?: number; recordOutput?: boolean } = {}): Promise<NativePeerView> {
    if (this.disposed) throw nativeSurfaceError('原生视图服务已关闭', 503);
    const previous = [...this.peers.values()].find(p => p.view.sourceSessionId === sessionId && p.view.state === 'running');
    if (previous) { previous.context.assert(); return { ...previous.view }; }
    if (this.opening.has(sessionId) || this.peers.size + this.opening.size >= MAX_PEERS) throw nativeSurfaceError('原生视图正在启动或数量已达上限');
    this.opening.add(sessionId);
    let peer: Peer | undefined; let release: (() => void) | undefined;
    const server = createServer((_request, reply) => { reply.writeHead(404); reply.end(); });
    const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
    const upstream = new Set<WebSocket>();
    let disconnect: (() => void) | undefined;
    let transportClosed = false;
    const closeTransport = (): void => {
      if (transportClosed) return;
      transportClosed = true;
      disconnect?.();
      for (const wire of sockets.clients) wire.terminate();
      sockets.close();
      server.close();
      server.closeAllConnections();
    };
    let output: NativeTerminalOutput | undefined;
    try {
      const context = await this.resolve(sessionId);
      if (this.disposed) throw nativeSurfaceError('原生视图服务已关闭', 503);
      context.assert(); release = context.hold();
      const id = `peer-${randomUUID()}`; const token = randomBytes(32).toString('base64url');
      const view: NativePeerView = { id, sourceSessionId: sessionId, ownerSessionId: sessionId, generation: context.identity.generation,
        agent: 'codex', intent: 'live-session', nativeId: null, nativeVersion: context.nativeVersion, nativeIdentityVerified: false,
        cwd: context.cwd, rows: options.rows ?? 30, cols: options.cols ?? 100, state: 'running', exitCode: null,
        outputTruncated: false, logDownloadAvailable: options.recordOutput === true };
      if (!Number.isInteger(view.rows) || view.rows < 2 || view.rows > 200 || !Number.isInteger(view.cols) || view.cols < 2 || view.cols > 400) throw nativeSurfaceError('终端尺寸无效', 400);
      output = new NativeTerminalOutput(undefined, options.recordOutput ? this.logRoot : undefined);
      server.on('upgrade', (request, socket, head) => {
        if (this.disposed || view.state !== 'running') { socket.destroy(); return; }
        try { context.assert(); } catch { socket.destroy(); return; }
        if (request.url !== '/' || !tokenEquals(request.headers.authorization?.replace(/^Bearer /, '') ?? '', token) || upstream.size) { socket.destroy(); return; }
        sockets.handleUpgrade(request, socket, head, client => {
          const native = new WebSocket('ws://localhost/', { createConnection: () => connect(context.socketPath), maxPayload: MAX_FRAME_BYTES });
          upstream.add(native); const queue: { data: Buffer; binary: boolean }[] = [];
          const pending = new Map<string | number, { method: string; threadId?: string; bytes: number }>();
          let queuedBytes = 0, pendingBytes = 0;
          let initialIdentityVerified = false;
          let closed = false;
          const stop = (): void => {
            if (closed) return;
            closed = true;
            disconnect = undefined;
            pending.clear(); queue.length = 0; queuedBytes = pendingBytes = 0;
            upstream.delete(native);
            native.terminate(); client.terminate();
            if (view.state === 'running' && view.nativeIdentityVerified) {
              view.nativeIdentityVerified = false;
              if (peer) this.broadcast(peer, { type: 'state', terminal: { ...view } });
            }
          };
          disconnect = stop;
          client.on('error', stop); native.on('error', stop); client.once('close', stop); native.once('close', stop);
          client.on('message', (raw, binary) => {
            if (closed) return;
            try {
              context.assert();
              const data = frameBytes(raw);
              if (native.readyState === WebSocket.CONNECTING && (queue.length >= MAX_QUEUE_ENTRIES || queuedBytes + data.length > MAX_QUEUE_BYTES)) {
                throw nativeSurfaceError('原生视图请求队列已满');
              }
              const frame = JSON.parse(data.toString()) as Record<string, unknown>;
              if (!context.record('out', `rpc-peer:${id}`, frame)) throw nativeSurfaceError('原生请求未持久化');
              if ((typeof frame['id'] === 'number' || typeof frame['id'] === 'string') && typeof frame['method'] === 'string') {
                const params = frame['params'] as { threadId?: string } | undefined;
                const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined;
                const bytes = Buffer.byteLength(String(frame['id'])) + Buffer.byteLength(frame['method']) + Buffer.byteLength(threadId ?? '');
                if (pending.has(frame['id']) || pending.size >= MAX_QUEUE_ENTRIES || pendingBytes + bytes > MAX_QUEUE_BYTES) {
                  throw nativeSurfaceError('原生视图请求身份重复或超限');
                }
                pending.set(frame['id'], { method: frame['method'], threadId, bytes });
                pendingBytes += bytes;
                if (identityMethods.has(frame['method'])) {
                  view.nativeIdentityVerified = false;
                  if (peer) this.broadcast(peer, { type: 'state', terminal: { ...view } });
                }
              }
              if (native.readyState === WebSocket.CONNECTING) { queue.push({ data, binary }); queuedBytes += data.length; }
              else forward(native, data, binary);
            } catch { stop(); }
          });
          native.once('open', () => {
            if (closed) return;
            try {
              context.assert();
              for (const { data, binary } of queue) forward(native, data, binary);
              queue.length = 0; queuedBytes = 0;
            } catch { stop(); }
          });
          native.on('message', (raw, binary) => {
            if (closed) return;
            try {
              context.assert(); const data = frameBytes(raw); const frame = JSON.parse(data.toString()) as Record<string, unknown>;
              if (!context.record('in', `rpc-peer:${id}`, frame)) throw nativeSurfaceError('原生响应未持久化');
              const request = pending.get(frame['id'] as string | number);
              if (request && frame['method'] === undefined) {
                pending.delete(frame['id'] as string | number);
                pendingBytes -= request.bytes;
                if (identityMethods.has(request.method) && frame['error'] === undefined) {
                  const thread = (frame['result'] as { thread?: { id?: string } } | undefined)?.thread;
                  if (!thread?.id || request.method === 'thread/resume' && thread.id !== request.threadId
                    || !initialIdentityVerified && (request.method !== 'thread/resume' || thread.id !== context.nativeId)) throw nativeSurfaceError('原生视图会话身份不一致');
                  initialIdentityVerified = true;
                  view.nativeId = thread.id; view.nativeIdentityVerified = true; if (peer) this.broadcast(peer, { type: 'state', terminal: { ...view } });
                }
              }
              forward(client, data, binary);
            } catch { stop(); }
          });
        });
      });
      server.listen(0, '127.0.0.1'); await once(server, 'listening'); context.assert();
      if (this.disposed) throw nativeSurfaceError('原生视图服务已关闭', 503);
      const address = server.address(); if (!address || typeof address === 'string') throw nativeSurfaceError('原生视图连接未启动');
      const process = pty.spawn(context.executable, ['--remote', `ws://127.0.0.1:${address.port}`, '--remote-auth-token-env', 'WEB_DCC_NATIVE_PEER_TOKEN', 'resume', context.nativeId, '--no-alt-screen'], {
        cwd: context.cwd, env: { ...context.env, WEB_DCC_NATIVE_PEER_TOKEN: token, TERM: 'xterm-256color', COLORTERM: 'truecolor' }, rows: view.rows, cols: view.cols,
      });
      let resolveExit!: () => void; const exited = new Promise<void>(r => { resolveExit = r; });
      const check = setInterval(() => { try { context.assert(); } catch { if (peer) { clearInterval(peer.check); peer.view.state = 'uncertain'; this.broadcast(peer, { type: 'state', terminal: { ...peer.view } }); void this.close(id).catch(() => undefined); } } }, 500); check.unref();
      peer = { context, view, process, output, clients: new Set(), release, closeTransport, exited, check };
      this.peers.set(id, peer);
      const dataSubscription = process.onData(data => {
        if (!peer) return; const chunk = peer.output.append(data); view.outputTruncated = peer.output.truncated; this.broadcast(peer, { type: 'output', chunk });
      });
      const exitSubscription = process.onExit(event => {
        if (!peer || !this.peers.delete(id)) return;
        clearInterval(check); dataSubscription.dispose(); exitSubscription.dispose();
        view.state = 'exited'; view.exitCode = event.exitCode;
        closeTransport();
        peer.release();
        peer.output.seal();
        // Exit evidence and the optional transcript outlive the peer. No
        // process, transport, client or manager context occupies a live slot.
        this.retired.set(id, { view, output: peer.output });
        resolveExit();
        this.broadcast(peer, { type: 'state', terminal: { ...view } });
        for (const client of peer.clients) client.close(1000, '原生视图已关闭');
        peer.clients.clear();
        while (this.retired.size > MAX_PEERS) this.forget(this.retired.keys().next().value!);
      });
      return { ...view };
    } catch (error) { closeTransport(); release?.(); output?.dispose(); throw error; }
    finally { this.opening.delete(sessionId); }
  }
  private broadcast(peer: Peer, frame: unknown): void { for (const client of peer.clients) { try { client.send(frame); } catch { peer.clients.delete(client); client.close(1013, '原生视图连接背压'); } } }
  input(id: string, generation: number, data: string): void {
    const peer = this.require(id); peer.context.assert();
    if (generation !== peer.view.generation || peer.view.state !== 'running' || typeof data !== 'string' || Buffer.byteLength(data) > 64 * 1024) throw nativeSurfaceError('原生视图输入或代际无效');
    // Device replies let the TUI finish initialization; user text requires its
    // acknowledged native thread identity, rather than the requested argv.
    const replies = data.split(String.fromCharCode(27));
    const deviceReply = replies[0] === '' && replies.length > 1 && replies.slice(1).every(part => /^\[[0-9;?=>]*[cRn]$/u.test(part));
    if (!peer.view.nativeIdentityVerified && !deviceReply) throw nativeSurfaceError('原生会话身份尚未确认');
    peer.process.write(data);
  }
  resize(id: string, generation: number, rows: number, cols: number): void {
    const peer = this.require(id); peer.context.assert(); if (peer.view.state !== 'running' || generation !== peer.view.generation || !Number.isInteger(rows) || rows < 2 || rows > 200 || !Number.isInteger(cols) || cols < 2 || cols > 400) throw nativeSurfaceError('原生视图尺寸或代际无效');
    peer.process.resize(cols, rows); peer.view.rows = rows; peer.view.cols = cols;
  }
  attach(id: string, generation: number, client: Client, after = 0): () => void {
    const peer = this.require(id); peer.context.assert(); if (generation !== peer.view.generation) throw nativeSurfaceError('原生视图代际已变化');
    if (peer.clients.size >= 4) throw nativeSurfaceError('原生视图连接数已达到上限', 429);
    client.send({ type: 'snapshot', terminal: { ...peer.view }, ...peer.output.snapshot(after) }); peer.clients.add(client); return () => peer.clients.delete(client);
  }
  log(id: string): { path: string; truncated: boolean } { const peer = this.retired.get(id) ?? this.require(id); if (!peer.output.logPath) throw nativeSurfaceError('未启用原生视图日志', 404); return { path: peer.output.logPath, truncated: peer.output.truncated }; }
  private forget(id: string): void {
    this.retired.get(id)?.output.dispose();
    this.retired.delete(id);
  }
  private async stopPeer(peer: Peer): Promise<void> {
    if (peer.view.state === 'exited') return;
    if (peer.stopping) return peer.stopping;
    peer.view.state = 'closing';
    peer.stopping = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        peer.process.kill('SIGKILL');
        await Promise.race([peer.exited, new Promise((_, reject) => { timer = setTimeout(() => reject(nativeSurfaceError('原生视图进程退出未确认')), 7000); })]);
      }
      catch (error) {
        // Fence RPC traffic even when the PTY cannot be confirmed dead.
        clearInterval(peer.check);
        peer.view.state = 'uncertain';
        peer.closeTransport();
        this.broadcast(peer, { type: 'state', terminal: { ...peer.view } });
        throw error;
      }
      finally { if (timer) clearTimeout(timer); }
    })();
    return peer.stopping;
  }
  async stop(id: string, generation: number): Promise<NativePeerView> {
    const view = this.get(id);
    if (view.generation !== generation) throw nativeSurfaceError('原生视图代际已变化');
    if (view.state === 'exited') return view;
    const peer = this.require(id);
    await this.stopPeer(peer);
    return { ...peer.view };
  }
  async close(id: string): Promise<NativePeerView> {
    const peer = this.peers.get(id);
    if (peer) await this.stopPeer(peer);
    const result = peer?.view ?? this.get(id);
    this.forget(id);
    return { ...result, logDownloadAvailable: false };
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    const results = await Promise.allSettled([...this.retired.keys(), ...this.peers.keys()].map(id => this.close(id)));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, '原生视图关闭未完成');
  }
}
