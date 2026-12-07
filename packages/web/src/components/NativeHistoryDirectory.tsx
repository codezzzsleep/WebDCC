import { useEffect, useRef, useState } from 'react';
import type { NativeSessionDirectory, NativeSessionDirectoryEntry, NativeSessionPreview } from '@webdcc/protocol';
import { api } from '../lib/api.js';

function messageText(message: unknown): string {
  if (message === null || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.flatMap(part => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') : '';
}
export function NativeHistoryDirectory({ workspaceId }: { workspaceId: string }): React.ReactElement {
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
  const list = async (nextOffset: number, search: string): Promise<void> => {
    const version = ++generation.current; setBusy(true); setError(''); setSelected(undefined); setPreview(undefined);
    try {
      const result = await api.nativeSessionDirectory(workspaceId, 'claude-code', nextOffset, search);
      if (version !== generation.current) return;
      setPage(result); setOffset(nextOffset); setSubmitted(search);
    } catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (version === generation.current) setBusy(false); }
  };
  const read = async (entry: NativeSessionDirectoryEntry, nextOffset = 0): Promise<void> => {
    if (page === undefined) return;
    const version = ++generation.current; setBusy(true); setError('');
    if (nextOffset === 0) { setSelected(entry); setPreview(undefined); }
    try {
      const result = await api.nativeSessionPreview(workspaceId, 'claude-code', entry.nativeId, nextOffset, entry.revision, page.profileFingerprint);
      if (version !== generation.current) return;
      if (result.nativeId !== entry.nativeId || result.revision !== entry.revision || result.profileFingerprint !== page.profileFingerprint) throw new Error('原生预览身份或版本已变化');
      setPreview(result);
    } catch (failure) { if (version === generation.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (version === generation.current) setBusy(false); }
  };
  return <details className="native-history-directory"><summary>查看 Claude 原生会话</summary>
    <p>读取当前工作区及原生 SDK 范围内的会话目录和历史预览。</p>
    <form onSubmit={event => { event.preventDefault(); if (!busy) void list(0, query); }}>
      <label>筛选原生会话标题/摘要<input className="text-input" value={query} maxLength={4096} onChange={event => setQuery(event.target.value)} /></label>
      <button type="submit" className="btn" disabled={busy}>{busy ? '正在读取' : '读取原生目录'}</button>
    </form>
    {error ? <p role="alert">{error}</p> : null}
    {page === undefined ? null : <>
      <p>Profile 指纹：<code>{page.profileFingerprint.slice(0, 12)}</code> · 原生目录偏移 {offset}
        {submitted ? ` · 当前页匹配“${submitted}”` : ''}</p>
      {page.searchScope === 'page' ? <p>筛选仅作用于当前原生目录页；没有匹配时仍可继续读取下一页。</p> : null}
      {page.entries.length === 0 ? <p>此目录页没有可见匹配。</p> : <ul>{page.entries.map(entry => <li key={entry.nativeId}>
        <button type="button" className="btn" disabled={busy} onClick={() => void read(entry)}>{entry.title || entry.nativeId}</button>
        <p><code>{entry.nativeId}</code>{entry.cwd ? ` · ${entry.cwd}` : ''}{entry.tag ? ` · ${entry.tag}` : ''}</p>
      </li>)}</ul>}
      <button type="button" className="btn" disabled={busy || offset === 0} onClick={() => void list(Math.max(0, offset - 50), submitted)}>上一目录页</button>
      <button type="button" className="btn" disabled={busy || !page.hasMore} onClick={() => void list(page.nextOffset, submitted)}>下一目录页</button>
    </>}
    {selected === undefined ? null : <section aria-label="原生会话预览">
      <h3>{selected.title || selected.nativeId}</h3>
      {preview === undefined ? null : <>
        {preview.messages.length === 0 ? <p>此历史页没有可读消息。</p> : preview.messages.map((message, index) => <article key={`${message.uuid}:${index}`}>
          <strong>{message.type === 'user' ? '用户' : message.type === 'assistant' ? '助手' : '原生系统'} · {message.uuid}</strong>
          <pre className="output">{messageText(message.message)}</pre>
          <details><summary>原始消息内容</summary><pre className="output">{JSON.stringify(message.message, null, 2)}</pre></details>
        </article>)}
        <button type="button" className="btn" disabled={busy || preview.nextOffset <= 50} onClick={() => void read(selected, Math.max(0, preview.nextOffset - preview.messages.length - 50))}>上一历史页</button>
        <button type="button" className="btn" disabled={busy || !preview.hasMore} onClick={() => void read(selected, preview.nextOffset)}>下一历史页</button>
      </>}
    </section>}
  </details>;
}
