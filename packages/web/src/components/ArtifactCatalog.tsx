import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { SessionArtifact, SessionBrowserPage } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { Icon } from './Icon.js';

export function ArtifactCatalog({ sessionId, resetSeq, onClose, onLocate }: {
  sessionId: string; resetSeq: number; onClose: () => void; onLocate: (seq: number) => Promise<void>;
}): React.ReactElement {
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<SessionBrowserPage<SessionArtifact>>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [locating, setLocating] = useState<number>();
  const generation = useRef(0);
  const loadingMoreRef = useRef(false);
  const locatingRef = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const controller = new AbortController(), run = ++generation.current;
    setPage(undefined); setLoading(true); setError('');
    const timer = setTimeout(() => {
      void api.sessionArtifacts(sessionId, query, undefined, controller.signal).then(result => {
        if (run === generation.current) setPage(result);
      }).catch(cause => { if (run === generation.current && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); })
        .finally(() => { if (run === generation.current) setLoading(false); });
    }, query === '' ? 0 : 200);
    return () => { generation.current++; clearTimeout(timer); controller.abort(); };
  }, [sessionId, resetSeq, query, revision]);
  useEffect(() => {
    const trigger = document.querySelector<HTMLElement>('[data-testid="open-artifacts"]'), field = input.current;
    field?.focus();
    return () => { requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement === field) trigger?.focus({ preventScroll: true });
    }); };
  }, []);
  const more = async (): Promise<void> => {
    if (loading || loadingMoreRef.current || !page?.next) return;
    const run = generation.current; setLoading(true); setError('');
    loadingMoreRef.current = true;
    try {
      const next = await api.sessionArtifacts(sessionId, query, page.next);
      if (run === generation.current) setPage(current => current && { ...next, entries: [...current.entries, ...next.entries] });
    } catch (cause) { if (run === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { loadingMoreRef.current = false; if (run === generation.current) setLoading(false); }
  };
  const locate = async (seq: number): Promise<void> => {
    if (locatingRef.current) return;
    locatingRef.current = true;
    const run = generation.current; setLocating(seq); setError('');
    try { await onLocate(seq); } catch (cause) { if (run === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { locatingRef.current = false; if (run === generation.current) setLocating(undefined); }
  };
  return <aside className="session-browser artifact-catalog" aria-label="成果" data-testid="artifact-catalog" onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
    <div className="browser-head"><div className="browser-title"><Icon name="fileText" /><strong>成果</strong><span className="spacer" />
      <button className="icon-btn" type="button" aria-label="关闭成果" onClick={onClose}><Icon name="x" /></button></div>
      <label className="browser-search"><Icon name="search" size={16} /><input ref={input} value={query} maxLength={200} placeholder="搜索成果名称或路径" aria-label="搜索成果" onChange={event => setQuery(event.target.value)} /></label>
      <div className="browser-meta"><span>{page ? `${page.total} 项成果` : '正在读取…'}</span><button type="button" className="link-button" onClick={() => setRevision(value => value + 1)}>刷新</button></div>
    </div>
    <div className="browser-list" tabIndex={0}>
      {error ? <div className="error-card" role="alert">{error}<button type="button" className="btn small" onClick={() => setRevision(value => value + 1)}>重试</button></div> : null}
      {!loading && page?.total === 0 ? <div className="browser-empty"><Icon name="fileText" size={30} /><h3>{query ? '没有找到匹配内容' : '还没有交付成果'}</h3><p>Agent 明确交付的文件与表单会显示在这里。</p><Link to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'artifact-guide' }} className="btn small">查看交付指南</Link></div> : null}
      {page?.entries.map(entry => <article className="artifact-tile" key={entry.id}>
        <Link to="/s/$sid" params={{ sid: sessionId }} search={entry.kind === 'file' ? { dock: 'files', path: entry.path, source: entry.seq } : { dock: `artifact:${entry.seq}:${entry.offset}` }} className="artifact-open"><span className="artifact-cover"><Icon name={entry.kind === 'form' ? 'listChecks' : /\.html?$/i.test(entry.path ?? '') ? 'fileCode' : 'fileText'} size={30} /></span><strong>{entry.name}</strong><small>{entry.kind === 'form' ? '交互表单' : entry.path}</small></Link>
        <button type="button" className="link-button" disabled={locating !== undefined} onClick={() => void locate(entry.seq)}><Icon name="target" size={13} />定位原消息</button>
      </article>)}
      {loading ? <p role="status" className="browser-loading">正在读取…</p> : page?.next ? <button type="button" className="btn browser-more" onClick={() => void more()}>加载更多</button> : null}
    </div>
    <div className="browser-foot"><Link to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'files' }} className="btn small"><Icon name="folder" size={14} />工作区文件</Link><span>文件与表单保留各自的来源</span></div>
  </aside>;
}
