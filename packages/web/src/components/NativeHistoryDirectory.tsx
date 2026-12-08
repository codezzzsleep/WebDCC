import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { NativeSessionDirectory, NativeSessionDirectoryEntry, NativeSessionPreview } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { Icon } from './Icon.js';
import './NativeHistoryDirectory.css';

function messageText(message: unknown): string {
  if (message === null || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.flatMap(part => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') : '';
}
export function NativeHistoryDirectory({ workspaceId, workspaceName, agent }: {
  workspaceId: string;
  workspaceName: string;
  agent: 'codex' | 'claude-code';
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const agentName = agent === 'codex' ? 'Codex' : 'Claude Code';
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [page, setPage] = useState<NativeSessionDirectory>();
  const [offset, setOffset] = useState(0);
  const [preview, setPreview] = useState<NativeSessionPreview>();
  const [selected, setSelected] = useState<NativeSessionDirectoryEntry>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  useLayoutEffect(() => {
    if (!open) return;
    const panel = dialog.current;
    panel?.showModal();
    return () => panel?.close();
  }, [open]);
  const list = async (nextOffset: number, search: string, cursor?: string): Promise<void> => {
    const version = ++generation.current; setBusy(true); setError(''); setSelected(undefined); setPreview(undefined);
    try {
      const result = await api.nativeSessionDirectory(workspaceId, agent, nextOffset, search, cursor);
      if (version !== generation.current) return;
      setPage(result); setOffset(nextOffset); setSubmitted(search);
    } catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (version === generation.current) setBusy(false); }
  };
  const read = async (entry: NativeSessionDirectoryEntry, nextOffset = 0, cursor?: string): Promise<void> => {
    if (page === undefined) return;
    const version = ++generation.current; setBusy(true); setError('');
    if (nextOffset === 0) { setSelected(entry); setPreview(undefined); }
    try {
      const result = await api.nativeSessionPreview(workspaceId, agent, entry.nativeId, nextOffset, entry.revision, page.profileFingerprint, cursor);
      if (version !== generation.current) return;
      if (result.nativeId !== entry.nativeId || result.revision !== entry.revision || result.profileFingerprint !== page.profileFingerprint) throw new Error('原生预览身份或版本已变化');
      setPreview(result);
    } catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (version === generation.current) setBusy(false); }
  };
  const close = (): void => {
    generation.current++;
    dialog.current?.close();
    setBusy(false);
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  return <div className="native-history-entry">
    <button ref={trigger} type="button" className="btn ghost native-history-trigger" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { setOpen(true); void list(0, query); }}>
      <Icon name="history" size={16} /> 会话历史
    </button>
    {open ? createPortal(<dialog ref={dialog} className="native-history-drawer" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="native-history-panel">
        <header className="native-history-header">
          <div>
            <h2 id={titleId}>{agentName} 会话历史</h2>
            <p>{workspaceName}{agent === 'codex' ? ' · 默认配置' : ''}</p>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭会话历史" onClick={close}>
            <Icon name="x" size={18} />
          </button>
        </header>
        <div className="native-history-body">
          <form className="native-history-search" onSubmit={event => { event.preventDefault(); if (!busy) void list(0, query); }}>
            <input className="text-input" type="search" aria-label="搜索会话标题" placeholder="搜索会话标题"
              value={query} maxLength={4096} onChange={event => setQuery(event.target.value)} />
            <button type="submit" className="btn" disabled={busy}>搜索</button>
          </form>
          {busy ? <p className="muted" role="status">正在读取…</p> : null}
          {error ? <p role="alert">{error}</p> : null}
          {page === undefined ? null : <>
            {submitted && page.searchScope === 'page' ? <p className="muted">搜索范围为当前目录页。</p> : null}
            {page.entries.length === 0 ? <p className="muted">{submitted ? '此页没有匹配的会话。' : '当前工作区暂无可预览的会话。'}</p> :
              <ul className="native-history-list">{page.entries.map(entry => <li key={entry.nativeId}>
                <button type="button" className="native-history-item" disabled={busy} aria-expanded={selected?.nativeId === entry.nativeId}
                  onClick={() => {
                    if (selected?.nativeId === entry.nativeId) { setSelected(undefined); setPreview(undefined); }
                    else void read(entry);
                  }}>
                  <span>{entry.title || '未命名会话'}</span>
                  <Icon name="chevronRight" size={16} />
                </button>
                {selected?.nativeId === entry.nativeId ? <section className="native-history-preview" aria-label="原生会话预览">
                  {preview?.messages.length === 0 ? <p className="muted">此页没有可预览的消息。</p> : preview?.messages.map((message, index) => (
                    <article key={message.uuid + ':' + index}>
                      <strong>{message.type === 'user' ? '用户' : message.type === 'assistant' ? '助手' : '原生系统'}</strong>
                      <pre>{messageText(message.message)}</pre>
                      <details>
                        <summary className="btn ghost small">原始消息内容</summary>
                        <p><code>{message.uuid}</code></p>
                        <pre>{JSON.stringify(message.message, null, 2)}</pre>
                      </details>
                    </article>
                  ))}
                  <details>
                    <summary className="btn ghost small">会话信息</summary>
                    <p>会话 ID <code>{entry.nativeId}</code></p>
                    {entry.cwd ? <p>工作目录 <code>{entry.cwd}</code></p> : null}
                    {entry.tag ? <p>{entry.tag}</p> : null}
                    <p>配置指纹 <code>{page.profileFingerprint.slice(0, 12)}</code></p>
                  </details>
                  {preview !== undefined ? <div className="row-actions">
                    {agent === 'claude-code' && preview.nextOffset > 50 ? <button type="button" className="btn small" disabled={busy}
                      onClick={() => void read(entry, Math.max(0, preview.nextOffset - 100))}>上一页预览</button> : null}
                    {preview.hasMore ? <button type="button" className="btn small" disabled={busy}
                      onClick={() => void read(entry, preview.nextOffset, preview.nextCursor ?? undefined)}>下一页预览</button> : null}
                  </div> : null}
                </section> : null}
              </li>)}</ul>}
            <div className="row-actions">
              {agent === 'claude-code' && offset > 0 ? <button type="button" className="btn small" disabled={busy}
                onClick={() => void list(Math.max(0, offset - 50), submitted)}>上一页</button> : null}
              {page.hasMore ? <button type="button" className="btn small" disabled={busy}
                onClick={() => void list(page.nextOffset, submitted, page.nextCursor ?? undefined)}>下一页</button> : null}
            </div>
          </>}
        </div>
      </div>
    </dialog>, document.body) : null}
  </div>;
}
