import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { copyText } from '../lib/copy-text.js';
import { Icon } from './Icon.js';

export function CopyAnswerButton({ text, label = '复制回答' }: { text: string; label?: string }): React.ReactElement {
  return <AnswerCopy key={JSON.stringify([text, label])} text={text} label={label} />;
}

function AnswerCopy({ text, label }: { text: string; label: string }): React.ReactElement {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const focusFrame = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    request.current += 1;
    clearTimeout(timer.current);
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
  }, []);
  const copy = async (): Promise<void> => {
    const current = ++request.current;
    clearTimeout(timer.current);
    setStatus('copying');
    let ok: boolean;
    try { ok = await copyText(text); } catch { ok = false; }
    if (current !== request.current) return;
    setStatus(ok ? 'copied' : 'manual');
    if (ok) timer.current = setTimeout(() => setStatus('idle'), 2500);
  };
  return <>
    <button ref={trigger} type="button" className="btn ghost" aria-label={label} title={label} disabled={status === 'copying'} onClick={() => void copy()}><Icon name={status === 'copied' ? 'check' : 'copy'} size={15} /></button>
    {status === 'copying' ? <span className="muted" role="status">正在复制…</span> : null}
    {status === 'copied' ? <span className="muted" role="status" data-testid="answer-copy-status">已复制</span> : null}
    {status === 'manual' ? <ManualAnswerCopy text={text} subject={label.replace(/^复制/, '')} onClose={() => { setStatus('idle'); focusFrame.current = requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true })); }} /> : null}
  </>;
}

function ManualAnswerCopy({ text, subject, onClose }: { text: string; subject: string; onClose: () => void }): React.ReactElement {
  const ref = useRef<HTMLDialogElement>(null), field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (typeof dialog?.showModal === 'function') dialog.showModal();
    else dialog?.setAttribute('open', '');
    field.current?.focus(); field.current?.select();
    return () => { if (dialog?.open && typeof dialog.close === 'function') dialog.close(); };
  }, []);
  return createPortal(<dialog ref={ref} className="modal answer-copy-dialog" role="dialog" aria-modal="true" aria-label={`手动复制${subject}`} style={{ maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100dvh - 32px)', overflow: 'auto' }} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    if (event.key === 'Tab') {
      const fields = ref.current?.querySelectorAll<HTMLElement>('textarea, button');
      const first = fields?.[0], last = fields?.[fields.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  }} onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2>手动复制{subject}</h2><p role="alert">浏览器未能自动复制，请复制下方已选中的原文。</p>
    <textarea ref={field} className="text-input" aria-label={`${subject}原文`} readOnly value={text} rows={10} />
    <div className="modal-actions"><button type="button" className="btn" onClick={() => { field.current?.focus(); field.current?.select(); }}>全选</button><button type="button" className="btn primary" onClick={onClose}>关闭</button></div>
  </dialog>, document.body);
}
