import { useEffect, useRef, useState } from 'react';
import type { NativeActionReceipt } from '@webdcc/protocol';
import { api } from './api.js';
import { randomUuid } from './uuid.js';

/** Persist only the command identity. Reads recover a lost HTTP response;
 * refreshing or re-opening the model menu never repeats a native fork. */
export function useProviderSwitch(sessionId: string | null) {
  const generation = useRef({ sessionId });
  const starting = useRef(false);
  if (generation.current.sessionId !== sessionId) generation.current = { sessionId };
  const [operation, setOperation] = useState<{ sessionId: string; commandId: string; receipt?: NativeActionReceipt; busy?: boolean; error?: string }>();
  const current = operation?.sessionId === sessionId ? operation : undefined;
  useEffect(() => {
    if (sessionId === null) return;
    const owner = generation.current; let commandId: string | null = null;
    try { commandId = sessionStorage.getItem(`provider-switch:${sessionId}`); } catch { /* Read recovery is optional. */ }
    if (!commandId) return;
    const id = commandId;
    setOperation({ sessionId, commandId: id, busy: true });
    void api.nativeActionReceipt(sessionId, id).then(receipt => {
      if (generation.current === owner) setOperation({ sessionId, commandId: id, receipt });
    }).catch(() => {
      if (generation.current === owner) setOperation({ sessionId, commandId: id, error: '切换结果尚未取回，请查询结果；不会自动重发。' });
    });
  }, [sessionId]);
  const query = async (): Promise<void> => {
    if (!current || sessionId === null) return;
    const owner = generation.current;
    try {
      const receipt = await api.nativeActionReceipt(sessionId, current.commandId);
      if (generation.current === owner) setOperation({ sessionId, commandId: current.commandId, receipt });
    } catch {
      if (generation.current === owner) setOperation({ ...current, busy: false, error: '切换结果尚未取回，请稍后查询；原消息没有重发。' });
    }
  };
  const blocked = current !== undefined && (current.busy || !current.receipt || ['dispatching', 'submitted', 'uncertain'].includes(current.receipt.state));
  const run = async (providerId: string, model: string): Promise<void> => {
    if (sessionId === null || blocked || starting.current) return;
    starting.current = true;
    const owner = generation.current, commandId = randomUuid();
    setOperation({ sessionId, commandId, busy: true });
    let dispatched = false;
    try {
      await api.connectNativeControls(sessionId, randomUuid());
      const snapshot = await api.nativeControls(sessionId);
      if (generation.current !== owner) return;
      if (!snapshot.nativeId) throw new Error('原生会话尚未建立，不能切换 Provider');
      // Fail before dispatch when this browser cannot save its recovery identity.
      sessionStorage.setItem(`provider-switch:${sessionId}`, commandId);
      dispatched = true;
      const response = await api.nativeAction(sessionId, { commandId, revision: snapshot.revision,
        action: { type: 'provider-switch', providerId, model, sourceNativeId: snapshot.nativeId } });
      if (generation.current === owner) setOperation({ sessionId, commandId, receipt: response.receipt });
    } catch (failure) {
      if (generation.current !== owner) return;
      const error = failure instanceof Error ? failure.message : 'Provider 切换失败';
      if (!dispatched) {
        setOperation({ sessionId, commandId, error, receipt: { commandId, sessionId, type: 'provider-switch', state: 'failed', updatedAt: new Date().toISOString() } });
      } else {
        try {
          const receipt = await api.nativeActionReceipt(sessionId, commandId);
          if (generation.current === owner) setOperation({ sessionId, commandId, receipt,
            ...(receipt.state === 'completed' ? {} : { error: receipt.state === 'uncertain' ? `${error}；切换结果待确认，请查询结果，勿重复操作。` : error }) });
        } catch {
          if (generation.current === owner) setOperation({ sessionId, commandId, error: `${error}；切换结果待确认，请查询结果，勿重复操作。` });
        }
      }
    } finally { starting.current = false; }
  };
  const message = current?.error ?? (current?.receipt?.state === 'completed' ? 'Provider 已切换，下一条消息使用新连接。'
    : current?.receipt?.state === 'failed' ? '切换未完成，原连接与草稿保留，请核对后重新选择。'
    : current?.receipt?.state === 'uncertain' ? '原生切换结果待确认，请查询结果，勿重复操作。'
    : current ? '正在切换 Provider，历史和草稿会保留。' : undefined);
  return { run, query, blocked: Boolean(blocked), message, receipt: current?.receipt, commandId: current?.commandId };
}
