import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyText } from '../lib/copy-text.js';
import { Icon } from './Icon.js';

export function CopyAnswerButton({ text }: { text: string }): React.ReactElement {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button" className="btn ghost" aria-label="复制回答" title="复制回答" disabled={status === 'copying'} onClick={() => {
      setStatus('copying'); void copyText(text).then(ok => setStatus(ok ? 'copied' : 'manual'));
    }}><Icon name={status === 'copied' ? 'check' : 'copy'} size={15} /></button>
    {status === 'copied' ? <span className="muted" role="status" data-testid="answer-copy-status">已复制</span> : null}
    {status === 'manual' ? <ManualAnswerCopy text={text} onClose={() => { setStatus('idle'); requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true })); }} /> : null}
  </>;
}

function ManualAnswerCopy({ text, onClose }: { text: string; onClose: () => void }): React.ReactElement {
  const ref = useRef<HTMLDialogElement>(null), field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { const dialog = ref.current; dialog?.showModal(); field.current?.focus(); field.current?.select(); return () => dialog?.close(); }, []);
  return createPortal(<dialog ref={ref} className="modal answer-copy-dialog" role="dialog" aria-modal="true" aria-label="手动复制回答" onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2>手动复制回答</h2><p role="alert">浏览器未能自动复制，请复制下方已选中的原文。</p>
    <textarea ref={field} className="text-input" aria-label="回答原文" readOnly value={text} rows={10} />
    <div className="modal-actions"><button type="button" className="btn" onClick={() => { field.current?.focus(); field.current?.select(); }}>全选</button><button type="button" className="btn primary" onClick={onClose}>关闭</button></div>
  </dialog>, document.body);
}
