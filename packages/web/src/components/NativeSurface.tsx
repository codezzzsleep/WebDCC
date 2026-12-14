import { randomUuid } from '../lib/uuid.js';
import { useEffect, useRef, useState } from 'react';
import { NativeTerminal, nativeSurfaceRequest, type NativeTerminalInfo } from './NativeTerminal.js';

export function NativeSurface(props: {
  sessionId: string;
  agent: 'codex' | 'claude-code';
  takeover?: { allowed: boolean; reason: string };
  initialCommand?: string;
}) {
  return <NativeSurfaceView key={JSON.stringify([props.sessionId, props.agent])} {...props} />;
}

function NativeSurfaceView({ sessionId, agent, takeover, initialCommand }: {
  sessionId: string; agent: 'codex' | 'claude-code'; takeover?: { allowed: boolean; reason: string }; initialCommand?: string;
}) {
  const [terminals, setTerminals] = useState<NativeTerminalInfo[]>([]);
  const [recordOutput, setRecordOutput] = useState(false);
  const [pending, setPending] = useState(false);
  const [reading, setReading] = useState(true);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [activity, setActivity] = useState('');
  const [takeoverState, setTakeoverState] = useState(takeover ?? { allowed: false, reason: '正在核对同会话接管条件' });
  const [peerState, setPeerState] = useState({ allowed: false, reason: '' });
  const [peers, setPeers] = useState<NativeTerminalInfo[]>([]);
  const [refresh, setRefresh] = useState(0);
  const identity = useRef({ sessionId, agent, generation: 0 });
  if (identity.current.sessionId !== sessionId || identity.current.agent !== agent)
    identity.current = { sessionId, agent, generation: identity.current.generation + 1 };
  const currentIdentity = identity.current;
  const submitting = useRef(false);
  const effectiveTakeover = takeover ?? takeoverState;
  useEffect(() => {
    let cancelled = false;
    setTerminals([]); setError(''); setReadError(''); setPending(false); setReading(true);
    setPeers([]); setPeerState({ allowed: false, reason: '' });
    let remaining = agent === 'codex' ? 3 : 1;
    const completeRead = (): void => { remaining--; if (!cancelled && remaining === 0) setReading(false); };
    if (agent === 'codex') {
      void nativeSurfaceRequest<{ allowed: boolean; reason: string }>(`/api/native-peer/takeover-status?sessionId=${encodeURIComponent(sessionId)}`).then(value => { if (!cancelled) setPeerState(value); }).catch(failure => { if (!cancelled) setReadError(failure instanceof Error ? failure.message : '原生界面状态读取失败'); }).finally(completeRead);
      void nativeSurfaceRequest<{ terminals: NativeTerminalInfo[] }>(`/api/native-peer?sessionId=${encodeURIComponent(sessionId)}`).then(value => { if (!cancelled) setPeers(value.terminals); }).catch(failure => { if (!cancelled) setReadError(failure instanceof Error ? failure.message : '原生界面读取失败'); }).finally(completeRead);
    }
    void nativeSurfaceRequest<{ terminals: NativeTerminalInfo[] }>(`/api/native-terminal?sessionId=${encodeURIComponent(sessionId)}`).then(result => { if (!cancelled) setTerminals(result.terminals); }).catch(failure => { if (!cancelled) setReadError(failure instanceof Error ? failure.message : '原生终端读取失败'); }).finally(completeRead);
    return () => { cancelled = true; };
  }, [sessionId, agent, refresh]);
  useEffect(() => {
    let active = true;
    if (takeover) { setTakeoverState(takeover); return; }
    void nativeSurfaceRequest<{ allowed: boolean; reason: string }>(`/api/native-terminal/takeover-status?sessionId=${encodeURIComponent(sessionId)}`).then(value => { if (active) setTakeoverState(value); }).catch(failure => { if (active) { setTakeoverState({ allowed: false, reason: '同会话接管条件无法核对' }); setReadError(failure instanceof Error ? failure.message : '同会话接管条件读取失败'); } });
    return () => { active = false; };
  }, [sessionId, terminals.length, takeover, refresh]);
  const openPeer = async (): Promise<void> => {
    if (submitting.current) return;
    submitting.current = true;
    const expected = currentIdentity;
    setPending(true); setError('');
    setActivity('正在打开原生界面…');
    try {
      const view = await nativeSurfaceRequest<NativeTerminalInfo>('/api/native-peer', { method: 'POST', body: JSON.stringify({ commandId: randomUuid(), sessionId, intent: 'live-session', recordOutput }) });
      if (identity.current === expected) setPeers(values => [...values.filter(value => value.id !== view.id), view]);
    } catch (failure) { if (identity.current === expected) setError(failure instanceof Error ? failure.message : '原生界面打开失败'); }
    finally { submitting.current = false; if (identity.current === expected) { setPending(false); setActivity(''); } }
  };
  const open = async (intent: 'new-native' | 'same-session'): Promise<void> => {
    if (submitting.current) return;
    submitting.current = true;
    const expected = currentIdentity;
    setPending(true); setError('');
    setActivity(intent === 'same-session' ? '正在接管原生会话…' : '正在创建原生会话…');
    try {
      const terminal = await nativeSurfaceRequest<NativeTerminalInfo>('/api/native-terminal', { method: 'POST', body: JSON.stringify({ commandId: randomUuid(), sessionId, intent, recordOutput }) });
      if (identity.current === expected) setTerminals(values => [...values.filter(value => value.id !== terminal.id), terminal]);
    } catch (failure) { if (identity.current === expected) setError(failure instanceof Error ? failure.message : '原生终端启动失败'); }
    finally { submitting.current = false; if (identity.current === expected) { setPending(false); setActivity(''); } }
  };
  return <section aria-label="原生 CLI" style={{ padding: 16, display: 'grid', gap: 12 }}>
    <strong>{agent === 'codex' ? 'Codex' : 'Claude Code'} 原生 CLI</strong>
    {initialCommand ? <p>待执行原生指令：<code>{initialCommand}</code>。请选择原生会话，再将指令填入终端并按 Enter 执行。</p> : null}
    <p style={{ margin: 0 }}>在浏览器中操作服务器上的原生终端。新建会话拥有独立历史；同会话接管需要确认原生身份、旧进程释放及历史与设置。</p>
    {agent === 'codex' ? <p style={{ margin: 0 }}>当前原生界面可在任务运行期间操作。关闭界面后，当前会话和任务继续运行。</p> : null}
    {reading ? <p className="muted" role="status">正在读取原生终端和界面…</p> : null}
    {pending ? <p role="status">{activity}</p> : null}
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
      {agent === 'codex' ? <button type="button" disabled={pending || !peerState.allowed} onClick={() => { void openPeer(); }}>打开当前原生界面</button> : null}
      <button type="button" disabled={pending} onClick={() => { void open('new-native'); }}>创建新原生会话</button>
      <button type="button" disabled={pending || !effectiveTakeover.allowed} onClick={() => { void open('same-session'); }}>接管当前原生会话</button>
    </div>
    {!effectiveTakeover.allowed && <p role="status" style={{ margin: 0 }}>当前会话接管受阻：{effectiveTakeover.reason}</p>}
    {agent === 'codex' && !peerState.allowed && peerState.reason ? <p role="status" style={{ margin: 0 }}>当前原生界面不可用：{peerState.reason}</p> : null}
    <label><input type="checkbox" checked={recordOutput} onChange={event => setRecordOutput(event.currentTarget.checked)} /> 临时保留日志供下载（可能含敏感内容，关闭终端时删除）</label>
    {error && <p role="alert">{error}</p>}
    {readError && <p role="alert">读取原生列表失败：{readError}</p>}
    {readError && <button type="button" disabled={pending} onClick={() => {
      setReading(true); setReadError(''); setPeerState({ allowed: false, reason: '' });
      if (!takeover) setTakeoverState({ allowed: false, reason: '正在核对同会话接管条件' });
      setRefresh(value => value + 1);
    }}>重试读取</button>}
    {peers.map(peer => <NativeTerminal key={peer.id} terminal={peer} endpoint="/api/native-peer" initialCommand={initialCommand} onChanged={next => setPeers(values => values.map(value => value.id === next.id ? next : value))} onClosed={() => setPeers(values => values.filter(value => value.id !== peer.id))} />)}
    {terminals.map(terminal => <NativeTerminal key={terminal.id} terminal={terminal} initialCommand={initialCommand} onChanged={next => setTerminals(values => values.map(value => value.id === next.id ? next : value))} onClosed={() => setTerminals(values => values.filter(value => value.id !== terminal.id))} />)}
  </section>;
}

export function NativeProcessSurface({ sessionId }: { sessionId: string }): React.ReactElement {
  return <NativeProcessSurfaceView key={sessionId} sessionId={sessionId} />;
}

function NativeProcessSurfaceView({ sessionId }: { sessionId: string }) {
  const [processes, setProcesses] = useState<NativeTerminalInfo[]>([]);
  const [argv, setArgv] = useState('["python3", "-i"]');
  const [recordOutput, setRecordOutput] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [activity, setActivity] = useState('');
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState('');
  const identity = useRef({ sessionId, generation: 0 });
  if (identity.current.sessionId !== sessionId) identity.current = { sessionId, generation: identity.current.generation + 1 };
  const currentIdentity = identity.current;
  const submitting = useRef(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let cancelled = false; setProcesses([]); setError(''); setReadError(''); setPending(false); setReading(true);
    void nativeSurfaceRequest<{ processes: NativeTerminalInfo[] }>(`/api/native-process?sessionId=${encodeURIComponent(sessionId)}`).then(result => { if (!cancelled) setProcesses(result.processes); }).catch(failure => { if (!cancelled) setReadError(failure instanceof Error ? failure.message : '原生进程读取失败'); }).finally(() => { if (!cancelled) setReading(false); });
    return () => { cancelled = true; };
  }, [sessionId, refresh]);
  const start = async (): Promise<void> => {
    if (submitting.current) return;
    submitting.current = true;
    const expected = currentIdentity;
    setPending(true); setError('');
    setActivity('正在启动原生命令…');
    try {
      const command: unknown = JSON.parse(argv);
      if (!Array.isArray(command) || !command.length || command.some(value => typeof value !== 'string')) throw new Error('请输入 JSON argv 数组，每个参数是一个字符串。');
      const process = await nativeSurfaceRequest<NativeTerminalInfo>('/api/native-process', { method: 'POST', body: JSON.stringify({ commandId: randomUuid(), sessionId, command, rows: 30, cols: 100, recordOutput }) });
      if (identity.current === expected) setProcesses(values => [...values.filter(value => value.id !== process.id), process]);
    } catch (failure) { if (identity.current === expected) setError(failure instanceof Error ? failure.message : '原生命令启动失败'); }
    finally { submitting.current = false; if (identity.current === expected) { setPending(false); setActivity(''); } }
  };
  return <section aria-label="原生进程终端" style={{ padding: 16, display: 'grid', gap: 12 }}>
    <strong>原生进程终端</strong>
    <p style={{ margin: 0 }}>命令由 Agent 的原生执行服务运行。原生命令沙箱与当前会话权限核对一致后才能启动。</p>
    {reading ? <p className="muted" role="status">正在读取原生进程…</p> : null}
    {readError ? <><p role="alert">读取原生进程失败：{readError}</p><button type="button" disabled={pending} onClick={() => setRefresh(value => value + 1)}>重试读取</button></> : null}
    <label>命令 argv 数组<textarea value={argv} onChange={event => setArgv(event.currentTarget.value)} rows={3} style={{ display: 'block', width: '100%' }} /></label>
    <label><input type="checkbox" checked={recordOutput} onChange={event => setRecordOutput(event.currentTarget.checked)} /> 临时保留输出供下载（关闭时删除）</label>
    <button type="button" disabled={pending} onClick={() => { void start(); }}>启动原生命令</button>
    {pending ? <p role="status">{activity}</p> : null}
    {error && <p role="alert">{error}</p>}
    {processes.map(process => <NativeTerminal key={process.id} terminal={process} endpoint="/api/native-process" onChanged={next => setProcesses(values => values.map(value => value.id === next.id ? next : value))} onClosed={() => setProcesses(values => values.filter(value => value.id !== process.id))} />)}
  </section>;
}
