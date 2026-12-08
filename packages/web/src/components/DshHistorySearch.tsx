import { useEffect, useRef, useState } from 'react';
import type { NativeSessionSearchResult } from '@webdcc/protocol';
import { api } from '../lib/api.js';

export function DshHistorySearch(): React.ReactElement {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{ query: string; page: NativeSessionSearchResult }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  return <details><summary>搜索 DSH 原生历史</summary>
    <p>搜索当前 Host 允许访问的原生会话消息，包含尚未关联 WebDCC 的会话。</p>
    <form onSubmit={event => {
      event.preventDefault(); if (busy || !query.trim()) return;
      const version = ++request.current; const submitted = query;
      setBusy(true); setError(''); setResult(undefined);
      void api.dshHistorySearch(submitted).then(page => {
        if (request.current === version) setResult({ query: submitted, page });
      }).catch(failure => {
        if (request.current === version) setError(failure instanceof Error ? failure.message : String(failure));
      }).finally(() => { if (request.current === version) setBusy(false); });
    }}>
      <label>原生消息内容<input className="text-input" value={query} maxLength={4096} required
        onChange={event => setQuery(event.target.value)} /></label>
      <button type="submit" className="btn" disabled={busy || !query.trim()}>{busy ? '正在搜索' : '搜索原生历史'}</button>
    </form>
    {error ? <p role="alert">{error}</p> : null}
    {result === undefined ? null : <div role="status">
      <p>“{result.query}” · {result.page.items.length} 条可见结果 · Host {result.page.host.fingerprint?.slice(0, 12) ?? '身份未确认'}</p>
      {result.page.items.length === 0 ? <p>原生返回的扫描范围内没有可见匹配。</p> : <ul>{result.page.items.map((item, index) => <li key={`${item.sessionId}:${index}`}>
        <p>原生会话：<code>{item.sessionId}</code></p><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.snippet}</p>
      </li>)}</ul>}
      {result.page.hasMore ? <p>原生扫描范围内还可能有结果，请缩小搜索范围。原生接口未提供搜索分页。</p> : null}
    </div>}
  </details>;
}
