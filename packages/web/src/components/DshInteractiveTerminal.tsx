import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { NativeRetainedTerminal, NativeTerminalEnvironment, NativeTerminalInput, NativeTerminalOutput } from '@webdcc/protocol';
import { randomUuid } from '../lib/uuid.js';

type Input = { type: 'write'; data: string; typed?: boolean } | { type: 'resize'; cols: number; rows: number };
const encoder = new TextEncoder();

/** One explicit mount is one physical native attachment. Reopening requires
 * a fresh click; neither pending keystrokes nor a native controller is replayed. */
export function DshInteractiveTerminal({ sessionId, nativeId, hostFingerprint, terminalId, onClose }: {
  sessionId: string; nativeId: string; hostFingerprint: string; terminalId: string; onClose: () => void;
}): React.ReactElement {
  const container = useRef<HTMLDivElement>(null);
  const controls = useRef<{ resize: (cols: number, rows: number) => void } | undefined>(undefined);
  const [info, setInfo] = useState<NativeRetainedTerminal>();
  const [status, setStatus] = useState('正在连接原生终端…');
  const [writable, setWritable] = useState(false);
  const [cols, setCols] = useState(100); const [rows, setRows] = useState(30);
  useEffect(() => {
    if (container.current === null) return;
    const node = container.current;
    const terminal = new Terminal({ disableStdin: true, screenReaderMode: true, scrollback: 2000, fontSize: 13, cursorBlink: true });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(node);
    terminal.textarea?.setAttribute('aria-label', 'DSH 原生交互终端输入');
    const url = new URL(`/api/sessions/${encodeURIComponent(sessionId)}/native/terminals/${encodeURIComponent(terminalId)}/stream`, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    let disposed = false; let ended = false; let ready = false; let canWrite = false; let latestWritable = false;
    let fitFrame = 0;
    let sequence = 0; let acknowledged = 0; let outputSequence = 0; let pending: { bytes: number; rawBytes: number } | undefined;
    let environment: NativeTerminalEnvironment | undefined;
    let inputWindow: { maxBytes: number; frameOverheadBytes: number } | undefined;
    const queue: { input: Input; bytes: number; rawBytes: number }[] = [];
    let buffered = 0; let rawBuffered = 0;
    let renderBytes = 0;
    let renderTail: Promise<void> = Promise.resolve();
    const rendering = new AbortController();
    const fitTerminal = (): void => {
      if (disposed || document.visibilityState !== 'visible' || node.clientWidth === 0 || node.clientHeight === 0) return;
      if (fitFrame) cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0;
        if (!disposed && document.visibilityState === 'visible' && node.clientWidth > 0 && node.clientHeight > 0) fit.fit();
      });
    };
    const observer = new ResizeObserver(fitTerminal);
    observer.observe(node);
    window.addEventListener('resize', fitTerminal);
    document.addEventListener('visibilitychange', fitTerminal);
    let connectTimeout: ReturnType<typeof setTimeout> | undefined = setTimeout(() => finish('终端连接超时；未确认的输入结果未知，不会重放'), 15_000);
    const discard = (): void => { queue.length = 0; pending = undefined; buffered = 0; rawBuffered = 0; };
    const finish = (message: string): void => {
      if (ended) return;
      ended = true; canWrite = false; latestWritable = false; discard(); rendering.abort(); terminal.options.disableStdin = true;
      if (connectTimeout !== undefined) { clearTimeout(connectTimeout); connectTimeout = undefined; }
      if (!disposed) { setWritable(false); setStatus(message); }
      socket.close();
    };
    const flush = (): void => {
      if (ended || !canWrite || pending !== undefined || socket.readyState !== WebSocket.OPEN) return;
      const next = queue.shift();
      if (next === undefined) return;
      const value: NativeTerminalInput = { ...next.input, sequence: ++sequence };
      if (socket.bufferedAmount > 128 * 1024) { finish('输入发送过慢，连接已释放；未确认的输入不会重放'); return; }
      pending = { bytes: next.bytes, rawBytes: next.rawBytes };
      try { socket.send(JSON.stringify(value)); }
      catch (failure) { finish('输入发送失败：' + (failure instanceof Error ? failure.message : String(failure)) + '；结果未知，不会重放'); }
    };
    const enqueue = (input: Input): void => {
      if (ended || !ready || !canWrite || environment === undefined) return;
      const bytes = encoder.encode(JSON.stringify({ ...input, sequence: Number.MAX_SAFE_INTEGER })).byteLength + (inputWindow?.frameOverheadBytes ?? 0);
      const rawBytes = input.type === 'write' ? encoder.encode(input.data).byteLength : 0;
      if (rawBuffered + rawBytes > environment.maxInputBytes || buffered + bytes > Math.min(environment.maxBufferedBytes, 256 * 1024)
        || inputWindow !== undefined && bytes > inputWindow.maxBytes) { finish('待发输入超过原生容量，连接已释放；待发内容已丢弃'); return; }
      queue.push({ input, bytes, rawBytes }); buffered += bytes; rawBuffered += rawBytes; flush();
    };
    controls.current = { resize: (cols, rows) => {
      if (environment === undefined || !Number.isSafeInteger(cols) || cols < 2 || cols > Math.min(environment.maxCols, 512)
        || !Number.isSafeInteger(rows) || rows < 1 || rows > Math.min(environment.maxRows, 300)) { setStatus('尺寸超出原生或本页显示限制'); return; }
      enqueue({ type: 'resize', cols, rows });
    } };
    let gestureAt = Number.NEGATIVE_INFINITY;
    const gesture = (): void => { gestureAt = performance.now(); };
    const gestures = ['keydown', 'beforeinput', 'paste', 'compositionend', 'drop', 'mousedown', 'touchstart'];
    for (const event of gestures) node.addEventListener(event, gesture, { capture: true, passive: true });
    const input = terminal.onData(data => {
      if (!data) return;
      // Match native UI's user-gesture window. Focus reports/protocol replies
      // and passive scrolling must not take input control from an Agent.
      const typed = performance.now() - gestureAt < 250 && data !== '\x1b[I' && data !== '\x1b[O';
      // JSON escaping can expand control input sixfold. Keep each chunk small
      // and split by Unicode scalar so paste never cuts a surrogate pair.
      let chunk = ''; let bytes = 0;
      for (const scalar of data) {
        const size = encoder.encode(scalar).byteLength;
        if (bytes + size > 512 && chunk) { enqueue({ type: 'write', data: chunk, typed }); chunk = ''; bytes = 0; }
        chunk += scalar; bytes += size;
      }
      if (chunk) enqueue({ type: 'write', data: chunk, typed });
    });
    const write = (text: string): Promise<void> => new Promise(resolve => {
      if (rendering.signal.aborted) { resolve(); return; }
      const done = (): void => { rendering.signal.removeEventListener('abort', done); resolve(); };
      rendering.signal.addEventListener('abort', done, { once: true });
      terminal.write(text, done);
    });
    const render = (bytes: number, operation: () => void | Promise<void>): void => {
      if (renderBytes + bytes > 2 * 1024 * 1024) throw new Error('终端渲染过慢，请显式重新连接读取屏幕');
      renderBytes += bytes;
      renderTail = renderTail.then(async () => { if (!ended && !disposed) await operation(); })
        .catch(error => finish(error instanceof Error ? error.message : '终端渲染失败'))
        .finally(() => { renderBytes -= bytes; });
    };
    socket.onopen = () => {
      if (disposed) { socket.close(); return; }
      try { socket.send(JSON.stringify({ type: 'attach', commandId: randomUuid(), nativeId, hostFingerprint })); }
      catch (failure) { finish('终端接管请求发送失败：' + (failure instanceof Error ? failure.message : String(failure)) + '；未确认的输入不会重放'); }
    };
    socket.onmessage = event => {
      if (disposed || ended) return;
      try {
        if (typeof event.data !== 'string' || event.data.length > 2 * 1024 * 1024) throw new Error('终端输出帧超出限制');
        const value = JSON.parse(event.data) as NativeTerminalOutput;
        if (value.type === 'closed') { finish(value.reason); return; }
        if (!ready && value.type !== 'snapshot' || ready && value.type === 'snapshot') throw new Error('终端屏幕基线顺序无效');
        if (value.type === 'snapshot') {
          if (connectTimeout !== undefined) { clearTimeout(connectTimeout); connectTimeout = undefined; }
          environment = value.environment; inputWindow = value.inputWindow;
          if (value.info.cols > 512 || value.info.rows > 300) throw new Error('终端尺寸超出本页显示限制，请在原生客户端调整后重连');
          render(encoder.encode(value.screen).byteLength, async () => {
            terminal.resize(value.info.cols, value.info.rows); terminal.reset(); await write(value.screen);
            if (!ended && !disposed) { setCols(value.info.cols); setRows(value.info.rows); }
          });
          ready = true; outputSequence = value.sequence;
        } else if (value.type === 'output') {
          if (value.sequence !== outputSequence + 1) throw new Error('输出有缺口，请重新连接恢复屏幕');
          outputSequence = value.sequence; render(encoder.encode(value.data).byteLength, () => write(value.data));
        } else if (value.type === 'ack') {
          if (pending === undefined || value.sequence !== acknowledged + 1 || value.sequence !== sequence) throw new Error('输入确认顺序无效');
          acknowledged = value.sequence; buffered -= pending.bytes; rawBuffered -= pending.rawBytes; pending = undefined;
          if (value.refusal !== undefined) { canWrite = false; latestWritable = false; discard(); terminal.options.disableStdin = true; setWritable(false); setStatus(`原生拒绝输入：${value.refusal}，待发输入已丢弃`); }
          flush();
        }
        if (value.type === 'snapshot' || value.type === 'state') {
          if (value.info.id !== terminalId) throw new Error('原生终端身份已变化');
          if (value.info.cols > 512 || value.info.rows > 300) throw new Error('原生终端尺寸超出本页显示限制');
          // Refusal applies immediately, even while older output is rendering.
          const nativeWritable = value.writable && value.info.state === 'running';
          latestWritable = nativeWritable;
          if (!nativeWritable) { canWrite = false; discard(); terminal.options.disableStdin = true; setWritable(false); }
          render(encoder.encode(JSON.stringify(value.info)).byteLength, () => {
            terminal.resize(value.info.cols, value.info.rows);
            setInfo(value.info); canWrite = nativeWritable && latestWritable;
            terminal.options.disableStdin = !canWrite; setWritable(canWrite);
            setStatus(canWrite ? '已连接，可输入；每条输入等待原生确认' : '原生终端当前不可写，待发输入已丢弃');
            if (!canWrite) discard();
          });
        }
      } catch (error) { finish(error instanceof Error ? error.message : '终端输出处理失败'); }
    };
    socket.onerror = () => finish('终端连接失败；未确认的输入结果未知，不会自动重连');
    socket.onclose = () => finish('终端连接已断开；待发输入已丢弃，未确认的输入结果未知');
    return () => {
      disposed = true; controls.current = undefined; finish('终端已断开');
      if (connectTimeout !== undefined) clearTimeout(connectTimeout);
      if (fitFrame) cancelAnimationFrame(fitFrame);
      observer.disconnect();
      window.removeEventListener('resize', fitTerminal);
      document.removeEventListener('visibilitychange', fitTerminal);
      for (const event of gestures) node.removeEventListener(event, gesture, { capture: true });
      input.dispose(); fit.dispose(); terminal.dispose();
    };
  }, [sessionId, nativeId, hostFingerprint, terminalId]);
  return <section aria-label="DSH 原生交互终端">
    <p role="status">{status}</p>
    {info ? <p>{info.title} · {info.state} · 初始目录：<code>{info.cwd}</code>{info.exitCode === null ? '' : ` · 退出码 ${info.exitCode}`}</p> : null}
    <div ref={container} style={{ height: 420, overflow: 'auto' }} />
    <label>列 <input type="number" min={2} max={512} value={cols} onChange={event => setCols(Number(event.target.value))} /></label>
    <label>行 <input type="number" min={1} max={300} value={rows} onChange={event => setRows(Number(event.target.value))} /></label>
    <button type="button" className="btn" disabled={!writable} onClick={() => controls.current?.resize(cols, rows)}>调整原生终端尺寸</button>
    <button type="button" className="btn" onClick={onClose}>断开终端连接</button>
    <p>断开只释放当前连接，Shell 继续存在。连接中断后不会重放输入；需要重新点击目录中的连接按钮。</p>
  </section>;
}
