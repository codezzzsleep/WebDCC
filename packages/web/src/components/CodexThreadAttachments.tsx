import { useEffect, useRef, useState } from 'react';
import type { NativeThreadAttachmentPage } from '@webdcc/protocol';
import { api } from '../lib/api.js';

export function CodexThreadAttachments({ sessionId, nativeId }: { sessionId: string; nativeId: string }): React.ReactElement {
  const [page, setPage] = useState<NativeThreadAttachmentPage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const read = async (cursor?: string): Promise<void> => {
    if (busy) return;
    const version = ++generation.current; setBusy(true); setError('');
    try {
      const result = await api.nativeThreadAttachments(sessionId, cursor);
      if (generation.current !== version) return;
      if (result.nativeId !== nativeId) throw new Error('原生会话身份已变化，请刷新原生控制');
      setPage(result);
    } catch (failure) { if (generation.current === version) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (generation.current === version) setBusy(false); }
  };
  return <details open={opened} onToggle={event => {
    if (event.target !== event.currentTarget) return;
    const open = event.currentTarget.open; setOpened(open);
    if (open && page === undefined && !busy) void read();
  }}><summary>原生会话关联元数据</summary>
    <p>显示 Codex 持久保存的 thread attachment 元数据；按原生类型和身份读取当前页。</p>
    <button type="button" className="btn" disabled={busy} onClick={() => void read()}>重新读取首页</button>
    {error ? <p role="alert">{error}</p> : null}
    {page === undefined ? null : <>
      {page.data.length === 0 ? <p>此原生目录页没有附件元数据。</p> : page.data.map(item => <details key={item.id}>
        <summary>{item.attachmentType} · {item.identityKey}</summary>
        <p>原生 ID：<code>{item.id}</code> · 创建时间：{Number.isFinite(item.createdAt) ? String(item.createdAt) : '原生未提供'}</p>
        <pre className="output">{JSON.stringify(item.payload, null, 2)}</pre>
      </details>)}
      {page.nextCursor === null ? null : <button type="button" className="btn" disabled={busy} onClick={() => void read(page.nextCursor!)}>下一原生目录页</button>}
    </>}
  </details>;
}
