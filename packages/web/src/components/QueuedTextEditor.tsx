import { useState } from 'react';
import { ulid, type InputContent, type InputPart } from '@webdcc/protocol';
import { store } from '../lib/store.js';
import { api } from '../lib/api.js';
import { InputPreparationStore } from '../lib/input-preparation-store.js';
import { UploadController } from '../lib/upload-controller.js';

type Edit = NonNullable<ReturnType<typeof store.queuedTextEditor>> & { replacementId: string };
function editedContent(edit: Edit): InputContent | undefined {
  if (edit.contentParts === undefined) return undefined;
  if (edit.contentParts.parts.filter(part => part.type === 'text').map(part => part.text).join('') === edit.text) return edit.contentParts;
  let inserted = false;
  const parts = edit.contentParts.parts.flatMap((part): InputPart[] => {
    if (part.type !== 'text') return [part];
    if (inserted) return [];
    inserted = true; return [{ type: 'text', text: edit.text }];
  });
  if (!inserted && edit.text) parts.unshift({ type: 'text', text: edit.text });
  return { ...edit.contentParts, parts };
}
export function QueuedTextEditor({ sessionId, commandId }: { sessionId: string; commandId: string }): React.ReactElement {
  const [editing, setEditing] = useState<Edit>();
  const [uploads] = useState(() => new UploadController({ store: new InputPreparationStore(), scopeSession: id => id }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (editing === undefined) return <button type="button" className="btn" disabled={store.queuedTextEditor(sessionId, commandId) === undefined}
    onClick={() => {
      const snapshot = store.queuedTextEditor(sessionId, commandId);
      if (snapshot !== undefined) { setError(''); setEditing({ ...snapshot, replacementId: ulid() }); }
    }}>修改消息</button>;
  const content = editedContent(editing);
  const attachments = content?.parts.flatMap((part, index) => part.type === 'text' ? [] : [{ part, index }]);
  const attachmentCount = attachments?.length ?? editing.images.length;
  return <form className="queued-text-editor" onSubmit={event => {
    event.preventDefault(); if (busy) return;
    if (content !== undefined && content.parts.length > 32) { setError('消息内容超过 32 项上限'); return; }
    setBusy(true); setError('');
    void store.editQueuedText(sessionId, commandId, editing.text, editing.replacementId, editing.revision,
      content === undefined ? editing.images.map(image => image.fileId) : undefined, content)
      .then(() => setEditing(undefined)).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setBusy(false));
  }}>
    <label>修改待发送正文<textarea className="text-input" rows={3} disabled={busy} value={editing.text}
      onChange={event => setEditing({ ...editing, text: event.target.value, replacementId: ulid() })} /></label>
    {attachments !== undefined ? <ul aria-label="待发送附件">{attachments.map(({ part, index }) => <li key={index}>
      {part.type === 'resource' ? part.name ?? part.uri : part.name ?? part.type} <button type="button" className="btn" disabled={busy}
        onClick={() => setEditing({ ...editing, contentParts: { ...content!, parts: content!.parts.filter((_, position) => position !== index) }, replacementId: ulid() })}>移除</button>
    </li>)}</ul> : editing.images.length > 0 ? <ul aria-label="待发送图片">{editing.images.map((image, index) => <li key={image.fileId}>
      {image.name ?? `图片 ${index + 1}`} <button type="button" className="btn" disabled={busy}
        onClick={() => setEditing({ ...editing, images: editing.images.filter(item => item.fileId !== image.fileId), replacementId: ulid() })}>移除</button>
    </li>)}</ul> : null}
    <label>添加附件<input type="file" accept={content === undefined ? 'image/*' : undefined} multiple disabled={busy || attachmentCount >= (content === undefined ? 32 : 31)} onChange={event => {
      const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = '';
      if (busy || files.length === 0) return;
      if (files.length + attachmentCount > (content === undefined ? 32 : 31)) { setError('附件数量超过消息上限'); return; }
      setBusy(true); setError('');
      void (async () => {
        for (const file of files) {
          const kind = file.type.startsWith('image/') ? 'image' : file.type.startsWith('audio/') ? 'audio' : 'file';
          if (content === undefined && kind !== 'image') throw new Error('此旧格式消息仅支持图片附件');
          const task = await uploads.create(sessionId, file, kind);
          const completed = await uploads.resume(task.id);
          if (completed.state !== 'completed' || completed.fileId === undefined) throw new Error(completed.error ?? '附件尚未上传完成');
          await api.grantAttachment(sessionId, completed.fileId);
          const fileId = completed.fileId;
          setEditing(current => {
            if (current === undefined) return current;
            if (current.contentParts !== undefined) return { ...current, replacementId: ulid(), contentParts: {
              ...current.contentParts, parts: [...current.contentParts.parts, { type: kind, fileId, name: file.name }],
            } };
            return current.images.some(image => image.fileId === fileId) ? current
              : { ...current, images: [...current.images, { fileId, name: file.name }], replacementId: ulid() };
          });
        }
      })().catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false));
    }} /></label>
    <p>保存后保留队列位置；已开始发送时会拒绝修改。</p>
    {error ? <p role="alert">{error}</p> : null}
    <button type="submit" className="btn primary" disabled={busy || !editing.text.trim() && attachmentCount === 0}>保存队列消息</button>
    <button type="button" className="btn" disabled={busy} onClick={() => { setEditing(undefined); setError(''); }}>放弃修改</button>
  </form>;
}
