import { useEffect, useRef, useState } from 'react';
import type { NativeTerminalDirectory } from '@webdcc/protocol';
import { api } from '../lib/api.js';

export function DshRetainedTerminals({ sessionId, nativeId }: { sessionId: string; nativeId: string }): React.ReactElement {
  const [directory, setDirectory] = useState<NativeTerminalDirectory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const read = async (): Promise<void> => {
    if (busy) return;
    const version = ++generation.current; setBusy(true); setError('');
    try {
      const value = await api.nativeRetainedTerminals(sessionId);
      if (generation.current !== version) return;
      if (value.nativeId !== nativeId) throw new Error('原生会话身份已变化，请刷新原生控制');
      setDirectory(value);
    } catch (failure) { if (generation.current === version) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (generation.current === version) setBusy(false); }
  };
  return <details><summary>DSH 保留终端</summary>
    <p>读取此原生会话保留的终端目录。屏幕连接会取得原生输入控制权，当前只读页面不建立此连接。</p>
    <button type="button" className="btn" disabled={busy} onClick={() => void read()}>读取原生终端目录</button>
    {error ? <p role="alert">{error}。先前读取的结果未更新。</p> : null}
    {directory === undefined ? null : directory.terminals.length === 0 ? <p>此原生会话没有保留终端。</p> : <ul>{directory.terminals.map(terminal => {
      const current = terminal;
      return <li key={terminal.id}>
        <strong>{current.title} · {current.state === 'running' ? '运行中' : current.state === 'exited' ? '已退出' : '失败'}</strong>
        <p>Shell：{current.shell.name} · {current.shell.path} {current.shell.args.join(' ')}</p>
        <p>初始目录：<code>{current.cwd}</code>（Shell 后续切换目录不更新此字段）</p>
        {current.exitCode === null ? null : <p>原生退出码：{current.exitCode}</p>}{current.error ? <p role="status">{current.error}</p> : null}
      </li>;
    })}</ul>}
  </details>;
}
