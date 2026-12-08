import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodexChildStopTarget, CodexSubagentView, NativeActionReceipt } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { randomUuid } from '../lib/uuid.js';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const labels: Record<NativeActionReceipt['state'], string> = {
  dispatching: '正在提交停止请求', submitted: '等待此轮原生终态', completed: '原生已确认此轮中断',
  failed: '停止请求已拒绝', uncertain: '停止效果尚未确认',
};
export function CodexChildStop({ sessionId, child }: { sessionId: string; child: CodexSubagentView }): React.ReactElement {
  const storageKey = `wdcc:codex-child-stop:${JSON.stringify([sessionId, child.parentThreadId, child.childId, child.nativeTurnId, child.rootTurnId])}`;
  const [commandId, setCommandId] = useState<string | undefined>(() => {
    try { const saved = sessionStorage.getItem(storageKey); return saved !== null && /^[a-zA-Z0-9_-]{8,100}$/.test(saved) ? saved : undefined; } catch { return undefined; }
  });
  const [receipt, setReceipt] = useState<NativeActionReceipt>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const submitting = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const accept = useCallback((value: NativeActionReceipt, expected: string): void => {
    if (value.commandId !== expected || value.sessionId !== sessionId || value.type !== 'codex-child-stop'
      || value.reference !== undefined && (value.reference.codexChild?.childId !== child.childId
        || value.reference.codexChild.turnId !== child.nativeTurnId || value.reference.codexChild.parentThreadId !== child.parentThreadId
        || value.reference.codexChild.rootTurnId !== child.rootTurnId)) throw new Error('停止回执目标不匹配');
    setReceipt(value);
  }, [sessionId, child.childId, child.nativeTurnId, child.parentThreadId, child.rootTurnId]);
  const terminalStatus = child.nativeTurnId === undefined ? undefined : child.turns[child.nativeTurnId]?.status;
  useEffect(() => {
    if (commandId === undefined || busy) return;
    let active = true; let timer: ReturnType<typeof setTimeout> | undefined; let reads = 0;
    const read = async (): Promise<void> => {
      try {
        const value = await api.nativeActionReceipt(sessionId, commandId);
        if (!active) return;
        accept(value, commandId);
        if (['dispatching', 'submitted'].includes(value.state) && ++reads < 30) timer = setTimeout(() => void read(), 2000);
      } catch (failure) { if (active) setError(failure instanceof Error ? failure.message : String(failure)); }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId, commandId, busy, terminalStatus, accept]);
  const stop = async (): Promise<void> => {
    if (submitting.current || commandId !== undefined && receipt?.state !== 'failed' || child.nativeTurnId === undefined) return;
    submitting.current = true; setBusy(true); setError('');
    let id: string | undefined;
    try {
      const snapshot = await api.nativeControls(sessionId);
      if (!mounted.current) return;
      const children = object(snapshot.state)['children'];
      const current = Array.isArray(children) ? children.map(object).find(value => value['childId'] === child.childId) : undefined;
      if (snapshot.agent !== 'codex' || !snapshot.nativeId || current === undefined || current['nativeTurnId'] !== child.nativeTurnId
        || current['parentThreadId'] !== child.parentThreadId || current['rootTurnId'] !== child.rootTurnId
        || !['running', 'waiting'].includes(String(current['nativeStatus']))) throw new Error('子任务轮次或状态已变化，请重新查看当前任务');
      const target: CodexChildStopTarget = { rootThreadId: snapshot.nativeId, parentThreadId: child.parentThreadId,
        childId: child.childId, turnId: child.nativeTurnId, ...(child.rootTurnId === undefined ? {} : { rootTurnId: child.rootTurnId }) };
      id = randomUuid(); setCommandId(id);
      try { sessionStorage.setItem(storageKey, id); } catch { /* The in-memory command still prevents resubmission. */ }
      const response = await api.nativeAction(sessionId, { commandId: id, revision: snapshot.revision, action: { type: 'codex-child-stop', ...target } });
      if (mounted.current) accept(response.receipt, id);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
      if (id !== undefined) await api.nativeActionReceipt(sessionId, id).then(value => { if (mounted.current) accept(value, id!); }).catch(() => undefined);
    } finally { submitting.current = false; if (mounted.current) setBusy(false); }
  };
  return <div className="codex-child-controls">
    <p>停止范围：此子任务的当前轮次。</p>
    <button type="button" className="btn small ghost danger-text" disabled={busy || commandId !== undefined && receipt?.state !== 'failed' || child.nativeTurnId === undefined || !['running', 'waiting'].includes(child.nativeStatus)}
      onClick={() => void stop()}>{receipt?.state === 'failed' ? '重新请求停止此轮' : '停止此轮'}</button>
    {commandId === undefined ? null : <button type="button" className="btn small ghost" disabled={busy} onClick={() => {
      setBusy(true); setError('');
      void api.nativeActionReceipt(sessionId, commandId).then(value => { if (mounted.current) accept(value, commandId); })
        .catch(failure => { if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure)); })
        .finally(() => { if (mounted.current) setBusy(false); });
    }}>查询停止回执</button>}
    {receipt === undefined ? null : <p role="status">{labels[receipt.state]}{receipt.callReturnedAt === undefined ? '' : '；原生调用已返回'}
      {receipt.error?.startsWith('child-ended-without-stop-confirmation:') ? '；此轮已自然结束，未取得中断确认' : ''}</p>}
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}
