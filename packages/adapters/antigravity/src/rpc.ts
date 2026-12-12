import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type Frame = Record<string, unknown>;
export const record = (value: unknown): Frame => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Frame : {};
export class AcpError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}
interface Pending { resolve: (value: Frame) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }

/** ACP uses one JSON-RPC object per UTF-8 line, without Content-Length headers. */
export class AcpConnection {
  readonly process: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private buffer = '';
  private readonly pending = new Map<number | string, Pending>();
  private stopped = false;
  private failure?: Error;

  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, private readonly incoming: (frame: Frame) => void,
    private readonly capture: (direction: 'in' | 'out', frame: Frame) => void, private readonly closed: (error: Error) => void) {
    this.process = spawn(command, args, { cwd, env, stdio: 'pipe', detached: process.platform !== 'win32' });
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 16 * 1024 * 1024) { this.fail(new Error('Antigravity ACP frame exceeds 16 MiB')); return; }
      let end: number;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end).trim(); this.buffer = this.buffer.slice(end + 1);
        if (line === '') continue;
        try { this.receive(record(JSON.parse(line))); }
        catch { this.fail(new Error('Antigravity returned invalid ACP JSON')); return; }
      }
    });
    // Drain diagnostics without exposing credentials or login codes in events/logs.
    this.process.stderr.resume();
    this.process.on('error', error => this.fail(error));
    this.process.stdin.on('error', error => this.fail(error));
    this.process.on('close', () => this.fail(new Error('Antigravity ACP process closed')));
  }

  private receive(frame: Frame): void {
    this.capture('in', frame);
    if (typeof frame['method'] === 'string') { this.incoming(frame); return; }
    const id = frame['id'];
    const pending = typeof id === 'number' || typeof id === 'string' ? this.pending.get(id) : undefined;
    if (pending === undefined) return;
    this.pending.delete(id as number | string); clearTimeout(pending.timer);
    if (frame['error'] !== undefined) {
      const error = record(frame['error']);
      pending.reject(new AcpError(String(error['message'] ?? 'Antigravity ACP request failed'), typeof error['code'] === 'number' ? error['code'] : undefined));
    } else pending.resolve(record(frame['result']));
  }

  write(frame: Frame): Promise<void> {
    if (this.stopped || this.failure !== undefined) return Promise.reject(this.failure ?? new Error('Antigravity ACP connection disposed'));
    this.capture('out', frame);
    return new Promise((resolve, reject) => this.process.stdin.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve()));
  }

  start(method: string, params: Frame, timeoutMs = 30_000, requestId?: string): { id: number | string; sent: Promise<void>; result: Promise<Frame> } {
    const id = requestId ?? ++this.nextId;
    const result = new Promise<Frame>((resolve, reject) => {
      const pending: Pending = { resolve, reject };
      if (timeoutMs > 0) pending.timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error(`Antigravity ACP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, pending);
    });
    // A caller can await transport acceptance before awaiting the response.
    void result.catch(() => undefined);
    const sent = this.write({ jsonrpc: '2.0', id, method, params });
    void sent.catch(error => {
      const pending = this.pending.get(id); this.pending.delete(id); clearTimeout(pending?.timer); pending?.reject(error as Error);
    });
    return { id, sent, result };
  }

  async request(method: string, params: Frame): Promise<Frame> {
    const request = this.start(method, params); await request.sent; return request.result;
  }
  notify(method: string, params: Frame): Promise<void> { return this.write({ jsonrpc: '2.0', method, params }); }
  reply(id: unknown, result: Frame): Promise<void> { return this.write({ jsonrpc: '2.0', id, result }); }
  reject(id: unknown, code: number, message: string): Promise<void> { return this.write({ jsonrpc: '2.0', id, error: { code, message } }); }

  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    if (!this.stopped) { this.closed(error); this.stop(); }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.fail(new Error('Antigravity ACP connection disposed'));
    const pid = this.process.pid;
    if (pid === undefined) return;
    const kill = (signal: NodeJS.Signals): void => {
      try { if (process.platform === 'win32') this.process.kill(signal); else process.kill(-pid, signal); } catch { /* Already exited. */ }
    };
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1000); timer.unref();
    this.process.once('close', () => clearTimeout(timer));
  }
}
