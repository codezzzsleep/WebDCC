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
  /** 连接建立后（hello 之前）调用，用于重放发件箱 */
  onOpen?: () => void;
}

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
  private delay = 1000;
  private browserOffline = false;
  private readonly handleOnline = (): void => { this.browserOffline = false; this.reconnectNow(); };
  private readonly handleOffline = (): void => {
    this.browserOffline = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (this.deadTimer !== null) clearInterval(this.deadTimer);
    this.deadTimer = null;
    socket?.close();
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
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.deadTimer !== null) clearInterval(this.deadTimer);
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.reconnectTimer = null;
    this.deadTimer = null;
    this.connectTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  get state(): ConnectionState {
    if (this.browserOffline) return 'offline';
    if (this.socket?.readyState === WebSocket.OPEN) return 'online';
    return this.attempt === 0 ? 'connecting' : 'reconnecting';
  }

  private connect(): void {
    if (this.stopped || this.browserOffline) return;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.deadTimer !== null) clearInterval(this.deadTimer);
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.reconnectTimer = null;
    this.deadTimer = null;
    this.connectTimer = null;
    const previous = this.socket;
    this.socket = null;
    previous?.close();
    this.options.onState(this.state, this.attempt);
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${window.location.host}/api/ws`);
    this.socket = socket;
    this.connectingSince = Date.now();
    this.connectTimer = setTimeout(() => {
      if (this.stopped || this.socket !== socket || socket.readyState !== WebSocket.CONNECTING) return;
      this.connectTimer = null;
      this.socket = null;
      socket.close();
      if (this.deadTimer !== null) clearInterval(this.deadTimer);
      this.deadTimer = null;
      if (!this.browserOffline) this.scheduleReconnect();
    }, 20_000);

    socket.addEventListener('open', () => {
      if (this.stopped || this.socket !== socket) return;
      if (this.connectTimer !== null) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.attempt = 0;
      this.lastMessageAt = Date.now();
      this.options.onState('online', 0);
      this.subscriptions.clear();
      for (const item of this.options.getSubscriptions()) this.subscriptions.set(item.sessionId, item.afterSeq);
      this.sendRaw({
        op: 'hello',
        clientId: clientId(),
        feedAfter: this.options.getFeedAfter(),
        ...(this.options.getFeedEpoch?.() === undefined ? {} : { feedEpoch: this.options.getFeedEpoch() }),
        subscribe: [...this.subscriptions].map(([sessionId, afterSeq]) => ({ sessionId, afterSeq })),
      });
      this.options.onOpen?.();
      if (this.deadTimer !== null) clearInterval(this.deadTimer);
      this.deadTimer = setInterval(() => {
        if (this.stopped || this.socket !== socket) return;
        if (Date.now() - this.lastMessageAt > DEAD_AFTER_MS) {
          socket.close();
        }
      }, 5_000);
    });

    socket.addEventListener('message', (event) => {
      if (this.stopped || this.socket !== socket) return;
      this.lastMessageAt = Date.now();
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      if (message.op === 'ping') {
        this.sendRaw({ op: 'pong' });
        return;
      }
      this.options.onMessage(message);
    });

    socket.addEventListener('close', () => {
      if (this.stopped || this.socket !== socket) return;
      this.socket = null;
      if (this.connectTimer !== null) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      if (this.deadTimer !== null) clearInterval(this.deadTimer);
      this.deadTimer = null;
      if (this.browserOffline) this.options.onState('offline', this.attempt);
      else this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      if (this.stopped || this.socket !== socket) return;
      socket.close();
    });
  }

  private scheduleReconnect(): void {
    const base = Math.min(this.delay, MAX_RECONNECT_DELAY_MS) / 1000;
    const jitter = base * (0.8 + Math.random() * 0.4);
    this.attempt += 1;
    this.delay = Math.min(this.delay * 2, MAX_RECONNECT_DELAY_MS);
    this.options.onState('reconnecting', this.attempt);
    const timer = setTimeout(() => {
      if (this.stopped || this.reconnectTimer !== timer) return;
      this.reconnectTimer = null;
      this.connect();
    }, jitter * 1000);
    this.reconnectTimer = timer;
  }

  reconnectNow(): void {
    if (this.stopped || this.browserOffline) return;
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.attempt === 0 && this.socket?.readyState === WebSocket.CONNECTING && Date.now() - this.connectingSince < 10_000) return;
    if (this.socket?.readyState === WebSocket.CONNECTING) {
      const stale = this.socket;
      this.socket = null;
      if (this.connectTimer !== null) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      stale.close();
    }
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.delay = 1000;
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

export function clientId(): string {
  const key = 'wdcc-client-id';
  const existing = sessionStorage.getItem(key);
  if (existing !== null) return existing;
  const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  sessionStorage.setItem(key, id);
  return id;
}
