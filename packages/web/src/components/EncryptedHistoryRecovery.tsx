import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { NativeActionReceipt } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { useAppData } from '../lib/appData.js';
import { store } from '../lib/store.js';
import { randomUuid } from '../lib/uuid.js';

export function EncryptedHistoryRecovery({ sessionId }: { sessionId: string }): React.ReactElement {
  const { providers } = useAppData();
  const session = store.getSession(sessionId);
  const choices = providers.filter(provider => provider.protocols.includes('openai-responses'));
  const [open, setOpen] = useState(false);
  const [providerId, setProviderId] = useState(session?.providerId ?? choices[0]?.id ?? '');
  const provider = choices.find(provider => provider.id === providerId);
  const [model, setModel] = useState(session?.model ?? provider?.models[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [commandId, setCommandId] = useState<string>();
  const [receipt, setReceipt] = useState<NativeActionReceipt>();
  const [error, setError] = useState('');
  const owner = useRef({ sessionId });
  if (owner.current.sessionId !== sessionId) owner.current = { sessionId };
  useEffect(() => {
    try { const saved = sessionStorage.getItem(`readable-continuation:${sessionId}`); if (saved) setCommandId(saved); } catch { /* Creation below requires durable browser identity. */ }
  }, [sessionId]);
  const query = async () => {
    if (!commandId || busy) return;
    const scope = owner.current; setBusy(true); setError('');
    try { const value = await api.nativeActionReceipt(sessionId, commandId); if (owner.current === scope) setReceipt(value); }
    catch { if (owner.current === scope) setError('接续结果尚未取回，请稍后查询；没有重新创建或发送消息。'); }
    finally { if (owner.current === scope) setBusy(false); }
  };
  const create = async () => {
    if (busy || !session?.nativeId || !providerId || !model.trim() || commandId && receipt?.state !== 'failed') return;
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
        try { const value = await api.nativeActionReceipt(sessionId, id); if (owner.current === scope) setReceipt(value); } catch { /* Query the same identity; never repeat an unknown creation. */ }
      }
    } finally { if (owner.current === scope) setBusy(false); }
  };
  const result = receipt?.state === 'completed' ? receipt.reference?.id : undefined;
  const pending = commandId !== undefined && receipt?.state !== 'failed' && !result;
  return <div className="encrypted-history-recovery" data-testid="encrypted-history-recovery">
    <button type="button" className="btn small" onClick={() => setOpen(value => !value)} aria-expanded={open}>用可读记录接续</button>
    {open ? <div className="readable-continuation-form">
      <p>新建对话，通过文件查阅原消息、工具结果和失败记录。原对话和密文保留，隐藏推理不会迁移；检查草稿后再发送。</p>
      <label>Provider<select className="text-input" aria-label="接续 Provider" disabled={busy || pending || Boolean(result)} value={providerId} onChange={event => { setProviderId(event.target.value); setModel(choices.find(provider => provider.id === event.target.value)?.models[0] ?? ''); }}>
        {choices.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
      </select></label>
      <label>模型<input className="text-input" aria-label="接续模型" disabled={busy || pending || Boolean(result)} value={model} onChange={event => setModel(event.target.value)} /></label>
      {result ? <Link to="/s/$sid" params={{ sid: result }} search={{}} data-testid="readable-continuation-link">打开接续对话，检查草稿</Link>
        : pending ? <button type="button" className="btn" disabled={busy} onClick={() => void query()}>查询接续结果</button>
        : <button type="button" className="btn" disabled={busy || !provider || !model.trim()} onClick={() => void create()}>{busy ? '正在准备记录…' : '准备接续草稿'}</button>}
      {error || receipt?.state === 'failed' || receipt?.state === 'uncertain' ? <p role="status">{error || (receipt?.state === 'failed' ? '准备未完成，请核对后重试' : '创建结果待核对，请查询结果，勿重复创建')}</p> : null}
    </div> : null}
  </div>;
}
