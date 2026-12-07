import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { NativeTerminalDirectory, NativeTerminalScreen } from '@webdcc/protocol';
import { api } from '../lib/api.js';

function TerminalScreen({ snapshot }: { snapshot: NativeTerminalScreen }): React.ReactElement {
  const container = useRef<HTMLDivElement>(null);
  const limited = snapshot.screen.length > 256 * 1024;
  useEffect(() => {
    if (container.current === null) return;
    const terminal = new Terminal({ cols: Math.min(400, Math.max(2, Math.trunc(snapshot.info.cols))), rows: Math.min(200, Math.max(2, Math.trunc(snapshot.info.rows))),
      disableStdin: true, screenReaderMode: true, scrollback: 2000, fontSize: 13 });
    terminal.open(container.current);
    // The snapshot is an original VT screen, not ordinary lines. Render its
    // terminal controls with xterm; never run it as HTML or send input back.
    terminal.write(snapshot.screen.slice(-256 * 1024));
    return () => terminal.dispose();
  }, [snapshot]);
  return <div>
    <p>只读屏幕 · 原生序号 {snapshot.sequence} · {snapshot.info.cols} × {snapshot.info.rows}</p>
    {limited ? <p role="status">屏幕较大，此处仅显示末尾 256 Ki 字符。</p> : null}
    {snapshot.info.cols > 400 || snapshot.info.rows > 200 ? <p>本页按最多 400 列、200 行显示。</p> : null}
    <div ref={container} aria-label="DSH 原生终端只读屏幕" style={{ maxHeight: 400, overflow: 'auto' }} />
  </div>;
}
export function DshRetainedTerminals({ sessionId, nativeId }: { sessionId: string; nativeId: string }): React.ReactElement {
  const [directory, setDirectory] = useState<NativeTerminalDirectory>();
  const [snapshot, setSnapshot] = useState<NativeTerminalScreen>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const read = async (terminalId?: string): Promise<void> => {
    if (busy) return;
    const version = ++generation.current; setBusy(true); setError('');
    try {
      if (terminalId === undefined) {
        const value = await api.nativeRetainedTerminals(sessionId);
        if (generation.current !== version) return;
        if (value.nativeId !== nativeId) throw new Error('原生会话身份已变化，请刷新原生控制');
        setDirectory(value); setSnapshot(undefined);
      } else if (directory !== undefined) {
        const value = await api.nativeRetainedTerminalScreen(sessionId, terminalId, directory.hostFingerprint);
        if (generation.current !== version) return;
        if (value.nativeId !== nativeId || value.info.id !== terminalId || value.hostFingerprint !== directory.hostFingerprint) throw new Error('原生终端或 Host 身份已变化，请刷新目录');
        setSnapshot(value);
      }
    } catch (failure) { if (generation.current === version) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (generation.current === version) setBusy(false); }
  };
  return <details><summary>DSH 保留终端</summary>
    <p>读取此原生会话保留的终端和屏幕快照。当前 WebDCC 原生页面入口也是只读，交互终端尚未接入。</p>
    <button type="button" className="btn" disabled={busy} onClick={() => void read()}>读取原生终端目录</button>
    {error ? <p role="alert">{error}。先前读取的结果未更新。</p> : null}
    {directory === undefined ? null : directory.terminals.length === 0 ? <p>此原生会话没有保留终端。</p> : <ul>{directory.terminals.map(terminal => {
      const current = snapshot?.info.id === terminal.id ? snapshot.info : terminal;
      return <li key={terminal.id}>
        <strong>{current.title} · {current.state === 'running' ? '运行中' : current.state === 'exited' ? '已退出' : '失败'}</strong>
        <p>Shell：{current.shell.name} · {current.shell.path} {current.shell.args.join(' ')}</p>
        <p>初始目录：<code>{current.cwd}</code>（Shell 后续切换目录不更新此字段）</p>
        {current.exitCode === null ? null : <p>原生退出码：{current.exitCode}</p>}{current.error ? <p role="status">{current.error}</p> : null}
        <button type="button" className="btn" disabled={busy} onClick={() => void read(terminal.id)}>读取屏幕快照</button>
      </li>;
    })}</ul>}
    {snapshot === undefined ? null : <TerminalScreen snapshot={snapshot} />}
  </details>;
}
