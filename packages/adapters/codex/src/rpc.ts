/**
 * 换行分隔 JSON-RPC 的 stdio 客户端：给 `codex app-server` 这类"子进程 + JSON-RPC"的
 * 原生 Agent 用。SPEC 5.2：省略 `"jsonrpc":"2.0"`。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { connect } from 'node:net';
import WebSocket from 'ws';

export type Frame = Record<string, unknown>;

export interface NativeRpcErrorBody extends Frame { code: number; message: string }

/** A validated native error reply is distinct from a lost/malformed response.
 * Preserve its original text and payload; callers still prove effect scope. */
export class NativeRpcResponseError extends Error {
  readonly response: Readonly<NativeRpcErrorBody>;
  constructor(readonly method: string, response: NativeRpcErrorBody, readonly nativeVersion?: string) {
    super(`${method} 失败：${JSON.stringify(response)}`);
    this.response = Object.freeze({ ...response });
  }
}

export interface StartOptions {
  command: string;
  /** Executable version selects the reviewed incoming protocol contract. */
  nativeVersion?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** 每一帧（收/发）都会回调，用于录制 fixtures */
  onFrame?: (direction: 'in' | 'out', frame: Frame) => void | boolean;
  onStderr?: (line: string) => void;
  onCallbackFailure?: () => void;
  onTransportFailure?: (error: Error) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /** Raw diagnostic retention is opt-in and bounded. onFrame remains a stream. */
  maxFrames?: number;
  /** Official app-server Unix transports carry WebSocket JSON frames. */
  unixSocketPath?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
  method: string;
}

const EXIT_DRAIN_DEADLINE_MS = 1_000;

function unsentError(message: string, cause?: Error): Error {
  return Object.assign(new Error(message, { cause }), { code: 'not-sent', nativeAdmission: 'not-submitted' });
}

export type NotificationHandler = (frame: Frame) => void;
export type ServerRequestHandler = (frame: Frame) => unknown | Promise<unknown>;

export class JsonRpcStdio {
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private readonly serverRequestHandlers = new Set<ServerRequestHandler>();
  private readonly waiters = new Set<(error: Error) => void>();
  private readonly output: Interface;
  private readonly errors: Interface;
  private closed = false;
  private retiring = false;
  private exitObserved = false;
  private exitFinalization?: Promise<void>;
  private terminating?: { signal: NodeJS.Signals; done: Promise<void>; fail: (error: Error) => void };
  private readonly frames: Frame[] = [];
  private socket?: WebSocket;
  private connecting?: ReturnType<typeof setTimeout>;
  // Only client requests own numeric keys. A reverse reply can reuse the
  // same wire ID and must survive cancellation of an unrelated request.
  private readonly queued = new Map<number | symbol, string>();

  private constructor(child: ChildProcessWithoutNullStreams, private readonly options: StartOptions) {
    this.child = child;
    this.output = createInterface({ input: child.stdout });
    this.output.on('line', (line) => { if (options.unixSocketPath === undefined) this.inCallback(() => this.onLine(line)); });
    this.output.on('error', error => this.failTransport(error));
    this.errors = createInterface({ input: child.stderr });
    this.errors.on('line', (line) => this.inCallback(() => this.options.onStderr?.(line)));
    this.errors.on('error', error => this.failTransport(error));
    // 没装 codex（ENOENT）等启动失败：不能让未处理的 'error' 事件拖垮整个服务进程
    child.on('error', (error) => {
      if (child.pid !== undefined) {
        // A signal error belongs to the current kill attempt. It cannot
        // confirm exit or justify discarding buffered stdout.
        if (!this.terminating) this.failTransport(error);
        return;
      }
      this.inCallback(() => this.options.onStderr?.(`无法启动 ${options.command}：${error.message}`));
      this.closePending(new Error(`无法启动 ${options.command}：${error.message}`));
    });
    // A late EPIPE must not preempt the exit drain.
    child.stdin.on('error', error => { if (!this.exitObserved) this.failTransport(error); });
    child.once('exit', (code, signal) => {
      this.exitObserved = true;
      this.exitFinalization = this.drainAfterExit(code, signal);
    });
    if (options.unixSocketPath !== undefined) this.connectSocket(Date.now());
  }

  /** Keep the original readline parser alive through its final (possibly
   * unterminated) line. An inherited pipe may outlive the native process. */
  private async drainAfterExit(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    const { stdout } = this.child;
    let expired = false;
    if (!this.closed && this.options.unixSocketPath === undefined && !stdout.readableEnded && !stdout.closed) {
      await new Promise<void>(resolve => {
        const finish = (): void => {
          clearTimeout(timer);
          this.output.off('close', finish);
          stdout.off('close', finish);
          this.child.off('close', finish);
          resolve();
        };
        const timer = setTimeout(() => { expired = true; finish(); }, EXIT_DRAIN_DEADLINE_MS);
        this.output.once('close', finish);
        stdout.once('close', finish);
        this.child.once('close', finish);
      });
    }
    const message = `子进程退出（code=${String(code)}, signal=${String(signal)}）${expired ? '，标准输出排空超时' : ''}`;
    this.closePending(Object.assign(new Error(message), { code: 'uncertain' }));
    if (expired) { stdout.destroy(); this.child.stderr.destroy(); }
    this.inCallback(() => this.options.onExit?.(code, signal));
  }

  private connectSocket(started: number): void {
    if (this.isClosed) return;
    const socket = new WebSocket('ws://localhost/', { createConnection: () => connect(this.options.unixSocketPath!) });
    this.socket = socket;
    let opened = false;
    socket.once('open', () => {
      if (this.isClosed || this.socket !== socket) { socket.terminate(); return; }
      opened = true;
      for (const [key, serialized] of this.queued) {
        if (this.isClosed || this.socket !== socket) break;
        this.queued.delete(key);
        if (this.write(serialized, socket)) break;
      }
    });
    socket.on('message', data => this.inCallback(() => this.onLine(data.toString())));
    socket.on('error', error => { if (opened) this.failTransport(error); });
    socket.once('close', () => {
      if (this.isClosed || this.socket !== socket) return;
      if (!opened && Date.now() - started < 30_000) this.connecting = setTimeout(() => this.connectSocket(started), 50);
      else this.failTransport(new Error('Native Unix WebSocket connection closed'));
    });
  }

  /** Synchronous native callback errors own this RPC transport only. Close
   * admission and its child; never resume an unknown partially mapped frame. */
  private inCallback(run: () => void): void {
    try { run(); } catch (failure) {
      const error = new Error('Codex 原生回调处理失败；此连接已关闭，执行结果待核对', { cause: failure });
      this.closePending(error);
      try { this.options.onCallbackFailure?.(); } catch { /* Do not re-enter a failed reporting callback. */ }
      this.stopFailedTransport();
      try { this.options.onStderr?.(error.message); } catch { /* The diagnostic callback may be the failed boundary. */ }
    }
  }

  private closePending(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.connecting !== undefined) clearTimeout(this.connecting);
    this.socket?.terminate(); this.socket = undefined;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(this.queued.has(id) ? unsentError(error.message, error) : error);
    }
    this.queued.clear();
    this.pending.clear();
    for (const reject of [...this.waiters]) { try { reject(error); } catch { /* Continue rejecting other owned waiters. */ } }
    this.waiters.clear();
    this.notificationHandlers.clear();
    this.serverRequestHandlers.clear();
    this.output.close();
    this.errors.close();
    this.output.removeAllListeners('line');
    this.errors.removeAllListeners('line');
  }

  private stopFailedTransport(): void {
    if (this.retiring || this.exitObserved) return;
    void this.kill('SIGTERM').catch(error => {
      // No synchronous owner is awaiting this signal. Explicit kill() can
      // retry, and the adapter retains the process until its exit callback.
      process.emitWarning(error instanceof Error ? error : String(error));
    });
  }

  private failTransport(cause: unknown): Error {
    const message = cause instanceof Error ? cause.message : String(cause);
    const error = Object.assign(new Error(`Codex RPC transport failure: ${message}`, { cause }), { code: 'uncertain' });
    // A write callback and the stream's error event can report the same failure.
    if (!this.closed) {
      this.closePending(error);
      this.stopFailedTransport();
      this.inCallback(() => this.options.onTransportFailure?.(error));
    }
    return error;
  }

  get resourceCounts(): { pending: number; listeners: number; waiters: number; frames: number } {
    return { pending: this.pending.size, listeners: this.notificationHandlers.size + this.serverRequestHandlers.size, waiters: this.waiters.size, frames: this.frames.length };
  }

  static start(options: StartOptions): JsonRpcStdio {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    return new JsonRpcStdio(child, options);
  }

  get isClosed(): boolean {
    return this.closed || this.retiring || this.exitObserved;
  }

  get nativeVersion(): string | undefined {
    return this.options.nativeVersion;
  }

  /** 收到的原始帧（供 fixtures 使用） */
  get receivedFrames(): readonly Frame[] {
    return this.frames;
  }

  private onLine(line: string): void {
    if (this.closed) return;
    const trimmed = line.trim();
    if (trimmed === '') return;
    let frame: Frame;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('RPC frame must be an object');
      frame = value as Frame;
    } catch {
      this.options.onStderr?.(`非 JSON 输出：${trimmed.slice(0, 200)}`);
      return;
    }
    const maxFrames = Math.max(0, this.options.maxFrames ?? 0);
    if (maxFrames > 0) {
      this.frames.push(frame);
      if (this.frames.length > maxFrames) this.frames.shift();
    }
    if (this.options.onFrame?.('in', frame) === false) {
      this.failTransport(new Error('原生事件未持久化或运行代际已关闭'));
      return;
    }

    const id = frame['id'];
    const hasMethod = typeof frame['method'] === 'string';

    if (typeof id === 'number' && !hasMethod) {
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      const resultPresent = Object.hasOwn(frame, 'result');
      const errorPresent = Object.hasOwn(frame, 'error');
      const error = frame['error'];
      const validError = error !== null && typeof error === 'object' && !Array.isArray(error)
        && Number.isInteger((error as Frame)['code']) && typeof (error as Frame)['message'] === 'string';
      // A void native ACK still carries result:null. Never guess success from an ID alone.
      if (resultPresent === errorPresent || errorPresent && !validError) {
        pending.reject(Object.assign(new Error(`${pending.method} 原生响应格式无效`), { code: 'native-protocol-error' }));
      } else if (errorPresent) pending.reject(new NativeRpcResponseError(pending.method, error as NativeRpcErrorBody, this.options.nativeVersion));
      else pending.resolve(frame['result']);
      return;
    }

    if (hasMethod && (typeof id === 'number' || typeof id === 'string')) {
      void this.handleServerRequest(frame, id).catch(error => this.failTransport(error));
      return;
    }

    if (hasMethod) {
      for (const handler of this.notificationHandlers) handler(frame);
    }
  }

  private async handleServerRequest(frame: Frame, id: string | number): Promise<void> {
    const method = String(frame['method']);
    for (const handler of this.serverRequestHandlers) {
      try {
        const result = await handler(frame);
        // undefined 表示"稍后由 respond() 回包"（审批/提问会挂起）
        if (result === undefined || this.isClosed) return;
        this.send({ id, result });
        return;
      } catch (error) {
        if (!this.isClosed) this.send({ id, error: { code: (error as { code?: number }).code ?? -32000, message: String(error) } });
        return;
      }
    }
    if (!this.isClosed) this.send({ id, error: { code: -32601, message: `未实现的 server request: ${method}` } });
  }

  /** 由 adapter 在用户决策后回包（审批 / 提问 / 其它反向请求） */
  respond(id: string | number, result: unknown): void {
    this.send({ id, result });
  }

  private send(frame: Frame, requestId?: number): void {
    if (this.isClosed) throw new Error('RPC transport is closed');
    try {
      if (this.options.onFrame?.('out', frame) === false) throw new Error('原生事件未持久化或运行代际已关闭');
    } catch (error) { throw this.failTransport(error); }
    const serialized = JSON.stringify(frame);
    if (this.options.unixSocketPath !== undefined && this.socket?.readyState !== WebSocket.OPEN) {
      this.queued.set(requestId ?? Symbol(), serialized);
      return;
    }
    const failure = this.write(serialized, this.socket);
    if (failure) throw failure;
  }

  private write(serialized: string, socket?: WebSocket): Error | undefined {
    const written = (error?: Error | null): void => { if (error && !this.exitObserved) this.failTransport(error); };
    try {
      if (socket) socket.send(serialized, written);
      else this.child.stdin.write(serialized + '\n', written);
    } catch (error) { return this.failTransport(error); }
    return undefined;
  }

  onNotification(handler: NotificationHandler): () => void {
    if (this.isClosed) throw new Error('RPC transport is closed');
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onServerRequest(handler: ServerRequestHandler): () => void {
    if (this.isClosed) throw new Error('RPC transport is closed');
    this.serverRequestHandlers.add(handler);
    return () => this.serverRequestHandlers.delete(handler);
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
    if (this.isClosed) return Promise.reject(new Error('RPC transport is closed'));
    const id = this.nextId++;
    const frame: Frame = params === undefined ? { method, id } : { method, id, params };
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
        if (this.exitObserved) return;
        this.pending.delete(id);
        const message = `${method} 超时（${timeoutMs}ms）`;
        reject(this.queued.delete(id) ? unsentError(message + '，尚未发送')
          : Object.assign(new Error(message + '，执行结果待核对'), { code: 'uncertain' }));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
      });
      try { this.send(frame, id); } catch (error) { clearTimeout(timer); this.pending.delete(id); this.queued.delete(id); reject(error); }
    });
  }

  notify(method: string, params?: unknown): void {
    this.send(params === undefined ? { method } : { method, params });
  }

  /** 等第一个满足条件的通知帧 */
  waitForNotification(predicate: (frame: Frame) => boolean, timeoutMs = 120_000): Promise<Frame> {
    return this.collectUntil(predicate, timeoutMs).then(frames => frames[frames.length - 1] as Frame);
  }

  /** 收集通知直到 predicate 成立，返回期间的所有帧 */
  collectUntil(predicate: (frame: Frame) => boolean, timeoutMs = 120_000): Promise<Frame[]> {
    if (this.isClosed) return Promise.reject(new Error('RPC transport is closed'));
    return new Promise((resolve, reject) => {
      const collected: Frame[] = [];
      const cleanup = (): void => { clearTimeout(timer); this.notificationHandlers.delete(handler); this.waiters.delete(fail); };
      const fail = (error: Error): void => { cleanup(); reject(error); };
      const timer = setTimeout(() => { if (!this.exitObserved) fail(new Error(`收集通知超时（${timeoutMs}ms）`)); }, timeoutMs);
      const handler = (frame: Frame): void => {
        collected.push(frame);
        try { if (predicate(frame)) { cleanup(); resolve(collected); } } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
      };
      this.waiters.add(fail);
      this.notificationHandlers.add(handler);
    });
  }

  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
    // A closed protocol channel is not evidence that its process exited.
    this.retiring = true;
    if (this.child.pid === undefined) return;
    if (this.exitObserved) return this.exitFinalization;
    let attempt = this.terminating;
    if (attempt === undefined) {
      let fail!: (error: Error) => void;
      const exited = new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          clearTimeout(timer);
          this.child.off('exit', finish);
          this.child.off('error', fail);
        };
        const finish = (): void => { cleanup(); resolve(); };
        fail = error => { cleanup(); reject(error); };
        const timer = setTimeout(() => fail(new Error('原生子进程退出未确认，不能释放运行所有权')), 5_000);
        this.child.once('exit', finish);
        this.child.once('error', fail);
      });
      const done = exited.then(() => this.exitFinalization).finally(() => { this.terminating = undefined; });
      attempt = this.terminating = { signal, done, fail };
    } else if (signal === 'SIGKILL' && attempt.signal !== 'SIGKILL') {
      attempt.signal = signal;
    } else return attempt.done;
    try {
      if (!this.child.kill(signal) && !this.exitObserved) attempt.fail(new Error(`无法发送 ${signal}，原生子进程退出未确认`));
    } catch (error) { attempt.fail(error instanceof Error ? error : new Error(String(error))); }
    return attempt.done;
  }
}
