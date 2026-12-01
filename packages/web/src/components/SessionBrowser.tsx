import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { ConversationInput, SessionArtifact, SessionBrowserPage } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { Icon } from './Icon.js';

export function SessionBrowser({ sessionId, kind, onClose, onLocate, onLatest }: {
  sessionId: string; kind: 'inputs' | 'artifacts'; onClose: () => void; onLocate: (seq: number) => Promise<void>; onLatest: () => void;
}): React.ReactElement {
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<SessionBrowserPage<ConversationInput | SessionArtifact>>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [locating, setLocating] = useState<number>();
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const title = kind === 'inputs' ? '对话目录' : '成果';
  useEffect(() => {
    const controller = new AbortController();
    const run = ++generation.current;
    setPage(undefined); setLoading(true); setError('');
    const timer = setTimeout(() => {
      void (kind === 'inputs' ? api.sessionInputs : api.sessionArtifacts)(sessionId, query, undefined, controller.signal).then(result => {
        if (run === generation.current) setPage(result);
      }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); })
        .finally(() => { if (run === generation.current) setLoading(false); });
    }, query === '' ? 0 : 200);
    return () => { generation.current++; clearTimeout(timer); controller.abort(); };
  }, [sessionId, kind, query, revision]);
  useEffect(() => {
    const trigger = document.querySelector<HTMLElement>(kind === 'inputs' ? '[data-testid="open-outline"]' : '[data-testid="open-artifacts"]');
    const field = input.current;
    input.current?.focus();
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body || document.activeElement === field) trigger?.focus({ preventScroll: true });
      });
    };
  }, [kind]);
  const more = async (): Promise<void> => {
    if (loading || !page?.next) return;
    const run = generation.current; setLoading(true); setError('');
    try {
      const next = await (kind === 'inputs' ? api.sessionInputs : api.sessionArtifacts)(sessionId, query, page.next);
      if (run === generation.current) setPage(current => current && { ...next, entries: [...current.entries, ...next.entries] });
    } catch (cause) { if (run === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (run === generation.current) setLoading(false); }
  };
  const locate = async (seq: number): Promise<void> => {
    const run = generation.current; setLocating(seq); setError('');
    try { await onLocate(seq); } catch (cause) { if (run === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (run === generation.current) setLocating(undefined); }
  };
  return <aside className={`session-browser ${kind === 'inputs' ? 'conversation-outline' : 'artifact-catalog'}`} aria-label={title} data-testid={kind === 'inputs' ? 'conversation-outline' : 'artifact-catalog'} onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
    <div className="browser-head"><div className="browser-title"><Icon name={kind === 'inputs' ? 'listChecks' : 'fileText'} /><strong>{title}</strong><span className="spacer" />
      <button className="icon-btn" type="button" aria-label={`关闭${title}`} onClick={onClose}><Icon name="x" /></button></div>
      <label className="browser-search"><Icon name="search" size={16} /><input ref={input} value={query} maxLength={200} placeholder={kind === 'inputs' ? '搜索你的输入' : '搜索成果名称或路径'} aria-label={kind === 'inputs' ? '搜索你的输入' : '搜索成果'} onChange={event => setQuery(event.target.value)} /></label>
      <div className="browser-meta"><span>{page ? `${page.total} ${kind === 'inputs' ? '条输入' : '项成果'}` : '正在读取…'}</span><button type="button" className="link-button" onClick={() => setRevision(value => value + 1)}>刷新</button></div>
    </div>
    <div className="browser-list" tabIndex={0}>
      {error ? <div className="error-card" role="alert">{error}<button type="button" className="btn small" onClick={() => setRevision(value => value + 1)}>重试</button></div> : null}
      {!loading && page?.total === 0 ? <div className="browser-empty"><Icon name={kind === 'inputs' ? 'listChecks' : 'fileText'} size={30} /><h3>{query ? '没有找到匹配内容' : kind === 'inputs' ? '还没有输入记录' : '还没有交付成果'}</h3><p>{kind === 'inputs' ? '目录来自本次对话保存的用户输入。' : 'Agent 明确交付的文件与表单会显示在这里。'}</p>{kind === 'artifacts' ? <Link to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'artifact-guide' }} className="btn small">查看交付指南</Link> : null}</div> : null}
      {page?.entries.map(entry => 'ordinal' in entry ? <button type="button" className="outline-entry" key={entry.seq} disabled={locating !== undefined} onClick={() => void locate(entry.seq)}>
        <span className="outline-number">{String(entry.ordinal).padStart(2, '0')}</span><span className="outline-entry-text">{entry.text || (entry.attachments ? '附件输入' : '空文本输入')}{entry.truncated ? '…' : ''}<small>{entry.attachments ? `${entry.attachments} 个附件 · ` : ''}{entry.intent === 'steer' ? '补充输入 · ' : ''}{new Date(entry.at).toLocaleString()}{locating === entry.seq ? ' · 正在定位…' : ''}</small></span><Icon name="chevronRight" size={14} />
      </button> : <article className="artifact-tile" key={entry.id}>
        <Link to="/s/$sid" params={{ sid: sessionId }} search={entry.kind === 'file' ? { dock: 'files', path: entry.path, source: entry.seq } : { dock: `artifact:${entry.seq}:${entry.offset}` }} className="artifact-open"><span className="artifact-cover"><Icon name={entry.kind === 'form' ? 'listChecks' : /\.html?$/i.test(entry.path ?? '') ? 'fileCode' : 'fileText'} size={30} /></span><strong>{entry.name}</strong><small>{entry.kind === 'form' ? '交互表单' : entry.path}</small></Link>
        <button type="button" className="link-button" disabled={locating !== undefined} onClick={() => void locate(entry.seq)}><Icon name="target" size={13} />定位原消息</button>
      </article>)}
      {loading ? <p role="status" className="browser-loading">正在读取…</p> : page?.next ? <button type="button" className="btn browser-more" onClick={() => void more()}>加载更多</button> : null}
    </div>
    <div className="browser-foot">{kind === 'inputs' ? <button type="button" className="btn small" onClick={onLatest}><Icon name="arrowUp" size={14} />回到最新</button> : <Link to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'files' }} className="btn small"><Icon name="folder" size={14} />工作区文件</Link>}<span>{kind === 'inputs' ? '选择输入，定位原消息' : '文件与表单保留各自的来源'}</span></div>
  </aside>;
}
