import { randomUuid } from '../lib/uuid.js';
import { useEffect, useRef, useState } from 'react';
import type { NativeActionReceipt, NativeActionResponse, SlashControlRequest, SlashControlResult } from '@webdcc/protocol';
import { api } from '../lib/api.js';

export function SlashControl({ sessionId, request, onAccepted, onClose, initialResponse }: { sessionId: string; request: SlashControlRequest; onAccepted(): void; onClose(): void; initialResponse?: NativeActionResponse }) {
  const [result, setResult] = useState<SlashControlResult>();
  const [receipt, setReceipt] = useState<NativeActionReceipt>();
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [objective, setObjective] = useState('');
  const [downloadStatus, setDownloadStatus] = useState('');
  const startedDownloads = useRef(new Set<string>());
  const callback = useRef(onAccepted); callback.current = onAccepted;
  const identity = useRef({ sessionId, commandId: request.commandId });
  identity.current = { sessionId, commandId: request.commandId };
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const isCurrent = (): boolean => mounted.current && identity.current.sessionId === sessionId && identity.current.commandId === request.commandId;
  const applyResponse = (response: NativeActionResponse): SlashControlResult | undefined => {
    if (!isCurrent()) return undefined;
    const value = response.result as SlashControlResult | undefined;
    setReceipt(response.receipt); setResult(value); setObjective(value?.objective ?? '');
    if (!value?.form && !value?.failed && ['completed', 'submitted'].includes(response.receipt.state)) callback.current();
    return value;
  };
  const download = async (commandId: string): Promise<void> => {
    if (isCurrent()) setDownloadStatus('');
    const { blob, filename } = await api.downloadDshSessionLog(sessionId, commandId);
    if (!isCurrent()) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename;
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (isCurrent()) setDownloadStatus('文件已交给浏览器下载。');
  };
  const readResult = async (response: NativeActionResponse): Promise<NativeActionResponse> => {
    const deadline = Date.now() + 10_000;
    while (isCurrent() && response.receipt.state === 'dispatching' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 150));
      response = await api.slashControlResult(sessionId, response.receipt.commandId);
    }
    return response;
  };
  const send = async (input: SlashControlRequest): Promise<void> => {
    if (!isCurrent()) return;
    setBusy(true); setError('');
    try {
      try { sessionStorage.setItem(`native-action:${sessionId}`, input.commandId); sessionStorage.setItem(`slash-action:${sessionId}`, input.commandId); } catch { /* Server receipt remains authoritative. */ }
      const response = await readResult(await api.slashControl(sessionId, input));
      if (!isCurrent()) return;
      const value = applyResponse(response);
      if (value?.download?.kind === 'dsh-session-log' && !value.failed && response.receipt.state === 'completed') {
        if (!startedDownloads.current.has(input.commandId)) { startedDownloads.current.add(input.commandId); await download(input.commandId); }
      }
    } catch (failure) {
      if (!isCurrent()) return;
      setError(failure instanceof Error ? failure.message : String(failure));
      await api.nativeActionReceipt(sessionId, input.commandId).then(value => { if (isCurrent()) setReceipt(value); }).catch(() => undefined);
    } finally { if (isCurrent()) setBusy(false); }
  };
  useEffect(() => {
    if (initialResponse) { applyResponse(initialResponse); }
    else void send(request);
  }, [sessionId, request.commandId]);
  const next = async (options: Partial<SlashControlRequest>): Promise<void> => {
    const catalog = await api.slashCommands(sessionId);
    const { contentParts: _parts, ...original } = request;
    // The edited objective is a new user input. Never reuse text/attachment
    // metadata describing the command that opened this form.
    const line = options.line ?? original.line;
    const attachments = options.replaceGoal === true ? result?.attachments : undefined;
    await send({ ...original, ...options, ...(attachments?.length ? { contentParts: { version: 1 as const, parts: [{ type: 'text' as const, text: line }, ...attachments] } } : {}), revision: catalog.revision, commandId: randomUuid() });
  };
  return <section aria-label="原生指令结果" className="panel" style={{ padding: 12 }}>
    <div className="row-actions"><strong>{request.line || '原生指令结果'}</strong><button type="button" disabled={busy} onClick={() => { try { sessionStorage.removeItem(`slash-action:${sessionId}`); } catch { /* Optional browser pointer. */ } onClose(); }}>关闭指令结果</button></div>
    {busy ? <p role="status">正在读取原生指令结果…</p> : null}
    {receipt ? <p role="status">{receipt.state === 'submitted' ? '已提交，等待原生完成' : receipt.state === 'uncertain' ? '结果未确认，请读取原生状态，勿重复执行' : receipt.state === 'completed' ? '原生调用已返回' : receipt.state === 'failed' ? '原生指令未成功' : '等待原生结果'}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {result?.text ? <pre style={{ whiteSpace: 'pre-wrap' }}>{result.text}</pre> : null}
    {result?.download?.kind === 'dsh-session-log' && !result.failed && receipt?.state === 'completed' ? <>
      <button type="button" disabled={busy} onClick={() => {
        setBusy(true); setError('');
        void download(receipt.commandId).catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false));
      }}>下载会话日志</button>
      {downloadStatus ? <p role="status">{downloadStatus}</p> : null}
    </> : null}
    {result?.form === 'goal-replace' ? <><pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(result.result, null, 2)}</pre><button type="button" disabled={busy} onClick={() => void next({ line: `/goal ${objective}`, replaceGoal: true }).catch(failure => setError(String(failure)))}>确认替换原生目标</button></> : null}
    {result?.form === 'goal-edit' || result?.form === 'rename' ? <form onSubmit={event => { event.preventDefault(); void next({ line: result.form === 'rename' ? `/rename ${objective}` : `/goal ${objective}`, editGoal: result.form === 'goal-edit' }).catch(failure => setError(String(failure))); }}>
      <label>{result.form === 'rename' ? '原生标题' : '原生目标'}<textarea aria-label={result.form === 'rename' ? '原生标题' : '原生目标'} value={objective} disabled={busy} onChange={event => setObjective(event.target.value)} /></label>
      <button type="submit" disabled={busy || !objective.trim()}>提交原生修改</button>
    </form> : null}
    {receipt?.state === 'uncertain' ? <button type="button" onClick={() => void api.nativeControls(sessionId).then(value => setResult({ text: JSON.stringify(value.state, null, 2) })).catch(failure => setError(String(failure)))}>读取原生状态</button> : null}
    {receipt && ['dispatching', 'submitted'].includes(receipt.state) ? <button type="button" disabled={busy} onClick={() => {
      setBusy(true); setError('');
      void api.slashControlResult(sessionId, receipt.commandId).then(readResult).then(response => {
        const value = applyResponse(response);
        if (value?.download?.kind === 'dsh-session-log' && !value.failed && response.receipt.state === 'completed'
          && !startedDownloads.current.has(response.receipt.commandId)) {
          startedDownloads.current.add(response.receipt.commandId); return download(response.receipt.commandId);
        }
      }).catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false));
    }}>读取指令回执</button> : null}
  </section>;
}
