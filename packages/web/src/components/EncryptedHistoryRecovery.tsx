import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { NativeActionReceipt } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { useAppData } from '../lib/appData.js';
import { store } from '../lib/store.js';
import { randomUuid } from '../lib/uuid.js';
import { useStoreVersion } from '../lib/hooks.js';
import { useModalFocus } from '../lib/modal-focus.js';

export function EncryptedHistoryRecovery({ sessionId, expanded = false, blocked = false }: { sessionId: string; expanded?: boolean; blocked?: boolean }): React.ReactElement {
  return <EncryptedHistoryRecoverySession key={sessionId} sessionId={sessionId} expanded={expanded} blocked={blocked} />;
}

function EncryptedHistoryRecoverySession({ sessionId, expanded = false, blocked = false }: { sessionId: string; expanded?: boolean; blocked?: boolean }): React.ReactElement {
  useStoreVersion();
  const { providers } = useAppData();
  const session = store.getSession(sessionId);
  const choices = providers.filter(provider => provider.protocols.includes('openai-responses'));
  const [open, setOpen] = useState(false);
  const [providerId, setProviderId] = useState(session?.providerId ?? choices[0]?.id ?? '');
  const provider = choices.find(provider => provider.id === providerId);
  const [model, setModel] = useState(session?.model ?? provider?.models[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [identityReady, setIdentityReady] = useState(false);
  const [identityError, setIdentityError] = useState('');
  const [commandId, setCommandId] = useState<string>();
  const [receipt, setReceipt] = useState<NativeActionReceipt>();
  const [error, setError] = useState('');
  const unavailable = blocked || !session?.nativeId || session.archived === true || ['running', 'waiting'].includes(session.status);
  const owner = useRef({ sessionId });
  if (owner.current.sessionId !== sessionId) owner.current = { sessionId };
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem('readable-continuation:' + sessionId);
      if (saved) setCommandId(saved);
    } catch (cause) {
      setIdentityError(cause instanceof Error ? cause.message : String(cause));
    } finally { setIdentityReady(true); }
  }, [sessionId]);
  const query = async () => {
    if (!commandId || busy) return;
    const scope = owner.current; setBusy(true); setError('');
    try { const value = await api.nativeActionReceipt(sessionId, commandId); if (owner.current === scope) setReceipt(value); }
    catch (cause) { if (owner.current === scope) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (owner.current === scope) setBusy(false); }
  };
  const create = async () => {
    if (!identityReady || identityError || busy || unavailable || !session?.nativeId || !providerId || !model.trim() || commandId && receipt?.state !== 'failed') return;
    const scope = owner.current, id = randomUuid(); setBusy(true); setError('');
    let dispatched = false;
    try {
      const saved = sessionStorage.getItem(`readable-continuation:${sessionId}`);
      if (saved && saved !== commandId) {
        const existing = await api.nativeActionReceipt(sessionId, saved);
        if (existing.state !== 'failed') { setCommandId(saved); setReceipt(existing); return; }
      }
      sessionStorage.setItem(`readable-continuation:${sessionId}`, id); setCommandId(id);
      dispatched = true;
      const response = await api.readableContinuation(sessionId, { commandId: id, action: { type: 'readable-continuation', sourceNativeId: session.nativeId, providerId, model: model.trim() } });
      if (owner.current === scope) setReceipt(response.receipt);
    } catch (cause) {
      if (owner.current !== scope) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      if (dispatched) {
        try { const value = await api.nativeActionReceipt(sessionId, id); if (owner.current === scope) setReceipt(value); }
        catch (receiptFailure) {
          if (owner.current === scope) setError((cause instanceof Error ? cause.message : String(cause)) + '；核对请求也失败：' + (receiptFailure instanceof Error ? receiptFailure.message : String(receiptFailure)));
        }
      }
    } finally { if (owner.current === scope) setBusy(false); }
  };
  const result = receipt?.state === 'completed' ? receipt.reference?.id : undefined;
  const pending = commandId !== undefined && receipt?.state !== 'failed' && !result;
  return <div className="encrypted-history-recovery" data-testid="encrypted-history-recovery">
    {expanded ? null : <button type="button" className="btn small" onClick={() => setOpen(value => !value)} aria-expanded={open}>用可读记录接续</button>}
    {open || expanded ? <div className="readable-continuation-form">
      <p>新建对话，通过文件查阅已保存的消息、工具结果和失败记录。原对话和密文保留；检查草稿后再发送。</p>
      <p data-testid="readable-context-notice">旧推理状态不会继承，模型缓存可能无法复用，读取历史的输入用量可能增加。隐藏推理和未保存的内容不会迁移。</p>
      <label>Provider<select className="text-input" aria-label="接续 Provider" disabled={busy || pending || Boolean(result)} value={providerId} onChange={event => { setProviderId(event.target.value); setModel(choices.find(provider => provider.id === event.target.value)?.models[0] ?? ''); }}>
        {choices.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
      </select></label>
      <label>模型<input className="text-input" aria-label="接续模型" disabled={busy || pending || Boolean(result)} value={model} onChange={event => setModel(event.target.value)} /></label>
      {result ? <Link to="/s/$sid" params={{ sid: result }} search={{}} data-testid="readable-continuation-link">打开接续对话，检查草稿</Link>
        : pending ? <button type="button" className="btn" disabled={busy} onClick={() => void query()}>查询接续结果</button>
        : <button type="button" className="btn" disabled={!identityReady || Boolean(identityError) || busy || unavailable || !provider || !model.trim()} onClick={() => void create()}>{busy ? '正在准备记录…' : '准备接续草稿'}</button>}
      {unavailable && !pending && !result ? <p role="status">请先结束当前轮次并核对未完成的切换，再准备接续。</p> : null}
      {error || receipt?.state === 'failed' || receipt?.state === 'uncertain' ? <p role="status">{error || (receipt?.state === 'failed' ? '准备未完成，请核对后重试' : '创建结果待核对，请查询结果，勿重复创建')}</p> : null}
      {identityError ? <p role="alert">无法读取浏览器中的接续请求身份：{identityError}</p> : null}
    </div> : null}
  </div>;
}

export function ReadableContinuationDialog({ sessionId, blocked, onClose }: { sessionId: string; blocked: boolean; onClose: () => void }): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref, onClose, true, () => document.querySelector<HTMLElement>('[data-testid="model-menu"]'));
  return <div className="modal-backdrop" onClick={onClose} data-testid="readable-continuation-dialog">
    <div ref={ref} tabIndex={-1} className="modal" role="dialog" aria-modal="true" aria-labelledby="readable-continuation-title" onClick={event => event.stopPropagation()}>
      <h2 id="readable-continuation-title">用可读历史切换 Provider</h2>
      <EncryptedHistoryRecovery sessionId={sessionId} expanded blocked={blocked} />
      <div className="modal-actions"><button type="button" className="btn" onClick={onClose}>关闭</button></div>
    </div>
  </div>;
}
