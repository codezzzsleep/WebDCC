/** WebSocket 同步客户端：续传、心跳、退避重连、发件箱重放（SPEC 7.3、7.4） */
import type { Command, ServerMessage, DshQuestionWaitRequest } from '@webdcc/protocol';

export type ConnectionState = 'connecting' | 'online' | 'reconnecting' | 'offline';

export interface Subscription {
  sessionId: string;
  afterSeq: number;
}

export interface SyncConnectionOptions {
  getSubscriptions: () => Subscription[];
  getFeedAfter: () => number;
  getFeedEpoch?: () => string | undefined;
  onMessage: (message: ServerMessage) => void;
  onState: (state: ConnectionState, attempt: number) => void;
  /** hello 发送成功后调用，用于重放发件箱 */
  onOpen?: () => void;
}

const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 15_000;
const DEAD_AFTER_MS = 35_000;

export class SyncConnection {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private lastMessageAt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private deadTimer: NodeJS.Timeout | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private connectingSince = 0;
  private stopped = false;
  private listenersAttached = false;
  private browserOffline = false;
  private readonly handleOnline = (): void => { this.browserOffline = false; this.reconnectNow(); };
  private readonly handleOffline = (): void => {
    this.browserOffline = true;
    this.disconnect();
    this.options.onState('offline', this.attempt);
  };
  private readonly handleVisibility = (): void => { if (document.visibilityState === 'visible') this.reconnectNow(); };
  private readonly handleFocus = (): void => this.reconnectNow();
  private readonly handleReconnectNow = (): void => this.reconnectNow();
  private readonly subscriptions = new Map<string, number>();

  constructor(private readonly options: SyncConnectionOptions) {}

  start(): void {
    if (!this.stopped && this.listenersAttached) return;
    this.stopped = false;
    this.browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (!this.listenersAttached) {
      window.addEventListener('online', this.handleOnline);
      window.addEventListener('offline', this.handleOffline);
      document.addEventListener('visibilitychange', this.handleVisibility);
      window.addEventListener('focus', this.handleFocus);
      window.addEventListener('wdcc:reconnect-now', this.handleReconnectNow);
      this.listenersAttached = true;
    }
    if (this.browserOffline) { this.options.onState('offline', this.attempt); return; }
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('focus', this.handleFocus);
    window.removeEventListener('wdcc:reconnect-now', this.handleReconnectNow);
    this.listenersAttached = false;
    this.disconnect();
  }

  private disconnect(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.deadTimer !== null) clearInterval(this.deadTimer);
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.reconnectTimer = null;
    this.deadTimer = null;
    this.connectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket?.readyState === WebSocket.CONNECTING || socket?.readyState === WebSocket.OPEN) socket.close();
  }

  get state(): ConnectionState {
    if (this.browserOffline) return 'offline';
    if (this.socket?.readyState === WebSocket.OPEN && this.connectTimer === null) return 'online';
    return this.attempt === 0 ? 'connecting' : 'reconnecting';
  }

  private connect(): void {
    if (this.stopped || this.browserOffline) return;
    this.disconnect();
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${window.location.host}/api/ws`);
    this.socket = socket;
    this.connectingSince = Date.now();
    this.connectTimer = setTimeout(() => {
      if (socket.readyState === WebSocket.CONNECTING) this.scheduleReconnect(socket);
    }, 20_000);

    socket.addEventListener('open', () => {
      if (this.stopped || this.socket !== socket || this.connectTimer === null) return;
      try {
        this.subscriptions.clear();
        for (const item of this.options.getSubscriptions()) this.subscriptions.set(item.sessionId, item.afterSeq);
        const feedEpoch = this.options.getFeedEpoch?.();
        const hello = JSON.stringify({
          op: 'hello',
          clientId: clientId(),
          feedAfter: this.options.getFeedAfter(),
          ...(feedEpoch === undefined ? {} : { feedEpoch }),
          subscribe: [...this.subscriptions].map(([sessionId, afterSeq]) => ({ sessionId, afterSeq })),
        });
        if (this.socket !== socket) return;
        socket.send(hello);
        // send() can silently discard data once the socket is closing.
        if (socket.readyState !== WebSocket.OPEN) throw new Error('Socket closed during hello');
      } catch {
        console.warn('[WebDCC] WebSocket hello failed, reconnecting.');
        this.scheduleReconnect(socket);
        return;
      }
      if (this.socket !== socket) return;
      if (this.connectTimer !== null) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.lastMessageAt = Date.now();
      this.deadTimer = setInterval(() => {
        if (Date.now() - this.lastMessageAt > DEAD_AFTER_MS) this.scheduleReconnect(socket);
      }, 5_000);
      this.attempt = 0;
      this.options.onState('online', 0);
      if (this.socket === socket) this.options.onOpen?.();
    });

    socket.addEventListener('message', (event) => {
      if (this.stopped || this.socket !== socket) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
        if (typeof message?.op !== 'string') throw new Error('Missing operation');
      } catch {
        // A skipped frame could leave a gap. Resume from the last applied cursors.
        console.warn('[WebDCC] Invalid WebSocket JSON frame, reconnecting.');
        this.scheduleReconnect(socket);
        return;
      }
      this.lastMessageAt = Date.now();
      if (message.op === 'ping') {
        this.sendRaw({ op: 'pong' });
        return;
      }
      this.options.onMessage(message);
    });

    socket.addEventListener('close', () => this.scheduleReconnect(socket));
    socket.addEventListener('error', () => this.scheduleReconnect(socket));
    this.options.onState(this.state, this.attempt);
  }

  private scheduleReconnect(socket: WebSocket): void {
    if (this.stopped || this.browserOffline || this.socket !== socket) return;
    this.disconnect();
    const base = Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** this.attempt, MAX_RECONNECT_DELAY_MS);
    const delay = Math.min(base * (0.8 + Math.random() * 0.4), MAX_RECONNECT_DELAY_MS);
    this.attempt += 1;
    const timer = setTimeout(() => {
      if (this.stopped || this.reconnectTimer !== timer) return;
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer = timer;
    this.options.onState('reconnecting', this.attempt);
  }

  reconnectNow(): void {
    if (this.stopped || this.browserOffline) return;
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.socket?.readyState === WebSocket.CONNECTING && Date.now() - this.connectingSince < 10_000) return;
    this.connect();
  }

  subscribe(sessionId: string, afterSeq: number): void {
    if (this.subscriptions.get(sessionId) === afterSeq) return;
    this.subscriptions.set(sessionId, afterSeq);
    this.sendRaw({ op: 'subscribe', subscribe: [{ sessionId, afterSeq }] });
  }

  unsubscribe(sessionId: string): void {
    this.subscriptions.delete(sessionId);
    this.sendRaw({ op: 'unsubscribe', sessionIds: [sessionId] });
  }

  sendCommand(command: Command): void {
    this.sendRaw({ op: 'command', command });
  }

  sendDshQuestionWait(message: DshQuestionWaitRequest): void { this.sendRaw(message); }

  private sendRaw(message: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}

let pageClientId: string | undefined;

function newClientId(): string {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function clientId(): string {
  if (pageClientId !== undefined) return pageClientId;
  const key = 'wdcc-client-id';
  try {
    const stored = sessionStorage.getItem(key);
    pageClientId = stored ?? newClientId();
    if (stored === null) sessionStorage.setItem(key, pageClientId);
  } catch {
    pageClientId ??= newClientId();
    console.warn('[WebDCC] Session storage unavailable, keeping the client ID in memory.');
  }
  return pageClientId;
}
