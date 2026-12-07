import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { NativeTerminalAttachment, NativeTerminalInput, NativeTerminalOutput } from '@webdcc/protocol';
import type { SessionManager } from './manager.js';
import { nativeControlCommandId } from './native-terminal-routes.js';

/** Uses buildApp's authenticated, Origin-checked WebSocket boundary. No
 * attachment, input or resize is replayed after either carrier disconnects. */
export function registerDshTerminalRoutes(app: FastifyInstance, manager: SessionManager): void {
  app.get('/api/sessions/:id/native/terminals/:terminalId/stream', { websocket: true }, (socket: WebSocket, request) => {
    const { id, terminalId } = request.params as { id: string; terminalId: string };
    const lifetime = new AbortController();
    let attachment: NativeTerminalAttachment | undefined;
    let started = false;
    const cleanup = (): void => { lifetime.abort(); attachment?.close(); attachment = undefined; clearTimeout(openingTimer); };
    const send = (frame: NativeTerminalOutput): void => {
      if (lifetime.signal.aborted || socket.readyState !== 1) throw new Error('终端页面已断开');
      const data = JSON.stringify(frame);
      if (socket.bufferedAmount + Buffer.byteLength(data, 'utf8') > 2 * 1024 * 1024) throw new Error('终端输出接收过慢，请重新连接恢复屏幕');
      socket.send(data);
      if (frame.type === 'closed') { cleanup(); socket.close(1000, 'native terminal detached'); }
    };
    const fail = (reason: string): void => {
      if (!lifetime.signal.aborted) { try { send({ type: 'closed', reason }); } catch { /* carrier already gone */ } }
      cleanup(); socket.close(1008, 'terminal attachment closed');
    };
    const openingTimer = setTimeout(() => fail('未收到明确的终端连接请求'), 10_000);
    openingTimer.unref();
    socket.on('close', cleanup); socket.on('error', cleanup);
    socket.on('message', raw => {
      if (lifetime.signal.aborted) return;
      try {
        if (Buffer.byteLength(raw.toString(), 'utf8') > 128 * 1024) throw new Error('终端输入帧过大');
        const value: unknown = JSON.parse(raw.toString());
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('终端输入无效');
        const message = value as Record<string, unknown>;
        if (!started) {
          started = true;
          if (message['type'] !== 'attach' || Object.keys(message).some(key => !['type', 'commandId', 'nativeId', 'hostFingerprint'].includes(key))
            || typeof message['nativeId'] !== 'string' || !message['nativeId'] || message['nativeId'].length > 256
            || typeof message['hostFingerprint'] !== 'string' || !message['hostFingerprint'] || message['hostFingerprint'].length > 256
            || !terminalId || terminalId.length > 200) throw new Error('原生终端连接身份无效');
          const commandId = nativeControlCommandId(message['commandId']);
          void manager.attachNativeTerminal(id, commandId, { terminalId, nativeId: message['nativeId'], hostFingerprint: message['hostFingerprint'] }, send, lifetime.signal).then(result => {
            clearTimeout(openingTimer);
            if (lifetime.signal.aborted) result.close(); else attachment = result;
          }).catch(error => fail(error instanceof Error ? error.message : '原生终端连接失败'));
        } else {
          if (attachment === undefined) throw new Error('终端尚未连接');
          attachment.send(value as NativeTerminalInput);
        }
      } catch (error) { fail(error instanceof Error ? error.message : '终端输入失败'); }
    });
  });
}
