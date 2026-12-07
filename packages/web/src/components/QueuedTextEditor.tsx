import { useState } from 'react';
import { ulid } from '@webdcc/protocol';
import { store } from '../lib/store.js';

export function QueuedTextEditor({ sessionId, commandId }: { sessionId: string; commandId: string }): React.ReactElement {
  const [editing, setEditing] = useState<{ text: string; revision: string; replacementId: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (editing === undefined) return <button type="button" className="btn" disabled={store.queuedTextEditor(sessionId, commandId) === undefined}
    onClick={() => {
      const snapshot = store.queuedTextEditor(sessionId, commandId);
      if (snapshot !== undefined) { setError(''); setEditing({ ...snapshot, replacementId: ulid() }); }
    }}>修改正文</button>;
  return <form className="queued-text-editor" onSubmit={event => {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError('');
    void store.editQueuedText(sessionId, commandId, editing.text, editing.replacementId, editing.revision)
      .then(() => setEditing(undefined)).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setBusy(false));
  }}>
    <label>修改待发送正文<textarea className="text-input" rows={3} disabled={busy} value={editing.text}
      onChange={event => setEditing({ ...editing, text: event.target.value, replacementId: ulid() })} /></label>
    <p>仅修改尚未发送的普通消息，原附件保持关联。保存后保留队列位置；已开始发送时会拒绝修改。</p>
    {error ? <p role="alert">{error}</p> : null}
    <button type="submit" className="btn primary" disabled={busy}>保存队列正文</button>
    <button type="button" className="btn" disabled={busy} onClick={() => { setEditing(undefined); setError(''); }}>放弃修改</button>
  </form>;
}
