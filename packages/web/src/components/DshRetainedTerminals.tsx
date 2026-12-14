import { DshInteractiveTerminal } from './DshInteractiveTerminal.js';
import { useEffect, useRef, useState } from 'react';
import type { NativeTerminalDirectory } from '@webdcc/protocol';
import { api } from '../lib/api.js';

export function DshRetainedTerminals({ sessionId, nativeId }: { sessionId: string; nativeId: string }): React.ReactElement {
  const [selected, setSelected] = useState<{ terminalId: string; hostFingerprint: string }>();
  const [directory, setDirectory] = useState<NativeTerminalDirectory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const busyRef = useRef(false);
  useEffect(() => {
    generation.current++;
    busyRef.current = false;
    setBusy(false); setError(''); setDirectory(undefined); setSelected(undefined);
    return () => { generation.current++; };
  }, [sessionId, nativeId]);
  const read = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    const version = ++generation.current; setBusy(true); setError('');
    try {
      const value = await api.nativeRetainedTerminals(sessionId);
      if (generation.current !== version) return;
      if (value.nativeId !== nativeId) throw new Error('原生会话身份已变化，请刷新原生控制');
      if (directory !== undefined && directory.hostFingerprint !== value.hostFingerprint) setSelected(undefined);
      setDirectory(value);
    } catch (failure) { if (generation.current === version) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (generation.current === version) { busyRef.current = false; setBusy(false); } }
  };
  return <details><summary>DSH 保留终端</summary>
    <p>读取目录不会连接屏幕。点击连接会取得该终端的输入控制权，原有视图将变为只读；在 Agent 终端中首次输入会把控制方永久转交给你。当前交互连接支持 DSH 0.2.2-rc.5。</p>
    <button type="button" className="btn" disabled={busy} onClick={() => void read()}>读取原生终端目录</button>
    {error ? <p role="alert">{error}。先前读取的结果未更新。</p> : null}
    {directory === undefined ? null : directory.terminals.length === 0 ? <p>此原生会话没有保留终端。</p> : <ul>{directory.terminals.map(terminal => {
      const current = terminal;
      return <li key={terminal.id}>
        <strong>{current.title} · {current.state === 'running' ? '运行中' : current.state === 'exited' ? '已退出' : '失败'}</strong>
        <p>Shell：{current.shell.name} · {current.shell.path} {current.shell.args.join(' ')}</p>
        <p>初始目录：<code>{current.cwd}</code>（Shell 后续切换目录不更新此字段）</p>
        <button type="button" className="btn" disabled={selected !== undefined} onClick={() => setSelected({ terminalId: terminal.id, hostFingerprint: directory.hostFingerprint })}>连接并接管此终端输入</button>
        {current.exitCode === null ? null : <p>原生退出码：{current.exitCode}</p>}{current.error ? <p role="status">{current.error}</p> : null}
      </li>;
    })}</ul>}
    {selected === undefined ? null : <DshInteractiveTerminal key={`${selected.hostFingerprint}:${selected.terminalId}`} sessionId={sessionId} nativeId={nativeId} hostFingerprint={selected.hostFingerprint} terminalId={selected.terminalId} onClose={() => setSelected(undefined)} />}
  </details>;
}
