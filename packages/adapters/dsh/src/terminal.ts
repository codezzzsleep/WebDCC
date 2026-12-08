import type { NativeTerminalAttachment, NativeTerminalEnvironment, NativeTerminalInput, NativeTerminalOutput, NativeTerminalTarget } from '@webdcc/protocol';
import type { DshHostClient } from './host.js';
import { validateDshResult } from './contracts.js';

/** Contract: official rc.5 terminal-controller/types.ts, terminal.ts and
 * api-gateway/stream-server.ts. One in-flight command bounds both native
 * raw-input and encoded uplink capacity; no reconnect or retry is allowed. */
export function attachDshTerminal(client: DshHostClient, target: NativeTerminalTarget, environment: NativeTerminalEnvironment,
  guard: () => void, onFrame: (frame: NativeTerminalOutput) => void, signal: AbortSignal): Promise<NativeTerminalAttachment> {
  return new Promise((resolve, reject) => {
    let streamId: string | undefined;
    let closed = false;
    let opening = true;
    let writable = false;
    let outputSequence = 0;
    let inputSequence = 0;
    let pending = false;
    let inputWindow: { maxBytes: number; frameOverheadBytes: number } | undefined;
    let acknowledgementTimer: ReturnType<typeof setTimeout> | undefined;
    const close = (): void => {
      if (closed) return;
      if (opening) reject(new Error('原生终端未建立屏幕基线，连接已释放'));
      closed = true; writable = false;
      clearTimeout(openingTimer); clearTimeout(acknowledgementTimer);
      signal.removeEventListener('abort', close);
      if (streamId !== undefined) client.closeStream(streamId);
    };
    const fail = (reason: string): void => {
      if (closed) return;
      reject(new Error(reason));
      close();
      try { onFrame({ type: 'closed', reason }); } catch { /* the consumer is gone */ }
    };
    const openingTimer = setTimeout(() => fail('原生终端未返回屏幕基线；连接已释放，未重试'), 10_000);
    openingTimer.unref?.();
    signal.addEventListener('abort', close, { once: true });
    const open = (): void => {
    try {
      signal.throwIfAborted(); guard();
      streamId = client.openEphemeralStream('terminal/attach', { agentId: target.nativeId, id: target.terminalId }, frame => {
        if (closed) return;
        try {
          guard(); signal.throwIfAborted();
          if (frame.type !== 'item') { fail('原生终端连接已结束。未确认的输入结果未知；不会自动重连或重放'); return; }
          validateDshResult('terminal/attach', frame.value, '0.2.2-rc.5');
          const value = frame.value as Exclude<NativeTerminalOutput, { type: 'closed' }>;
          if (opening && value.type !== 'snapshot' || !opening && value.type === 'snapshot') throw new Error('原生终端屏幕基线顺序无效');
          if (value.type === 'snapshot' || value.type === 'state') {
            if (value.info.id !== target.terminalId) throw new Error('原生终端身份已变化');
            writable = value.writable && value.info.state === 'running';
            if (!writable && pending) throw new Error('输入控制权已变化；未确认的输入结果未知');
          }
          if (value.type === 'snapshot') {
            if (!Number.isSafeInteger(value.sequence) || value.sequence < 0 || Buffer.byteLength(value.screen, 'utf8') > 1024 * 1024) throw new Error('原生终端屏幕超过显示边界');
            inputWindow = value.inputWindow;
            if (inputWindow !== undefined && (!Number.isSafeInteger(inputWindow.maxBytes) || inputWindow.maxBytes <= 0
              || !Number.isSafeInteger(inputWindow.frameOverheadBytes) || inputWindow.frameOverheadBytes < 0)) throw new Error('原生终端输入窗口无效');
            outputSequence = value.sequence; opening = false; clearTimeout(openingTimer);
            onFrame({ ...value, environment }); resolve(attachment); return;
          }
          if (value.type === 'output') {
            if (!Number.isSafeInteger(value.sequence) || value.sequence !== outputSequence + 1) throw new Error('原生终端输出有缺口，请重新连接读取完整屏幕');
            outputSequence = value.sequence;
          }
          if (value.type === 'ack') {
            if (!pending || value.sequence !== inputSequence) throw new Error('原生终端输入确认顺序无效');
            pending = false; clearTimeout(acknowledgementTimer);
            if (value.refusal !== undefined) writable = false;
          }
          onFrame(value);
        } catch (error) { fail(error instanceof Error ? error.message : '原生终端帧处理失败'); }
      });
    } catch (error) { reject(error); close(); }
    };
    const attachment: NativeTerminalAttachment = {
      close,
      send(input: NativeTerminalInput): void {
        try {
          signal.throwIfAborted(); guard();
          if (closed || opening || !writable || pending) throw new Error('原生终端尚不可写或上一条输入未确认');
          if (!Number.isSafeInteger(input.sequence) || input.sequence !== inputSequence + 1) throw new Error('原生终端输入序号无效');
          if (input.type === 'write') {
            if (Object.keys(input).some(key => !['type', 'sequence', 'data', 'typed'].includes(key)) || typeof input.data !== 'string'
              || input.typed !== undefined && typeof input.typed !== 'boolean' || Buffer.byteLength(input.data, 'utf8') > environment.maxInputBytes) throw new Error('原生终端输入超出限制');
          } else if (input.type === 'resize') {
            if (Object.keys(input).some(key => !['type', 'sequence', 'cols', 'rows'].includes(key)) || !Number.isSafeInteger(input.cols) || input.cols < 2 || input.cols > environment.maxCols
              || !Number.isSafeInteger(input.rows) || input.rows < 1 || input.rows > environment.maxRows) throw new Error('原生终端尺寸无效');
          } else throw new Error('原生终端输入类型无效');
          const bytes = Buffer.byteLength(JSON.stringify(input), 'utf8') + (inputWindow?.frameOverheadBytes ?? 0);
          if (bytes > environment.maxBufferedBytes || inputWindow !== undefined && bytes > inputWindow.maxBytes) throw new Error('原生终端输入帧超出容量');
          guard();
          // Mark pending before sending: any ambiguous carrier failure tears down
          // this attachment instead of inviting the same input to be retried.
          inputSequence = input.sequence; pending = true;
          client.sendStreamItem(streamId!, input);
          acknowledgementTimer = setTimeout(() => fail('原生输入尚未确认，结果未知；连接已释放且不会重放输入'), 30_000);
          acknowledgementTimer.unref?.();
        } catch (error) { fail(error instanceof Error ? error.message : '原生终端输入失败'); throw error; }
      },
    };
    open();
  });
}
