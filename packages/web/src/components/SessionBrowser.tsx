import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from '@tanstack/react-router';
import type { ConversationInput, SessionArtifact, SessionBrowserPage } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { Icon } from './Icon.js';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';

export function SessionBrowser({ sessionId, kind, onClose, onLocate }: {
  sessionId: string; kind: 'inputs' | 'artifacts'; onClose: () => void; onLocate: (seq: number) => Promise<void>; onLatest: () => void;
}): React.ReactElement {
  useStoreVersion();
  const newestInput = kind === 'inputs' ? store.getConversationEvents(sessionId).findLast(event => event.kind === 'user.message')?.seq : undefined;
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<SessionBrowserPage<ConversationInput | SessionArtifact>>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [locating, setLocating] = useState<number>();
  const [hover, setHover] = useState<{ entry: ConversationInput; top: number; left: number }>();
  const [original, setOriginal] = useState<{ seq: number; text?: string; error?: string }>();
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showPrompt = (entry: ConversationInput, element: HTMLElement): void => {
    clearTimeout(hideTimer.current);
    const box = element.getBoundingClientRect(); setHover({ entry, top: box.top, left: box.left });
  };
  const hidePrompt = (): void => { hideTimer.current = setTimeout(() => setHover(undefined), 180); };
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const title = kind === 'inputs' ? '对话目录' : '成果';
  useEffect(() => { setHover(undefined); }, [sessionId, kind, query, revision]);
  useEffect(() => () => clearTimeout(hideTimer.current), []);
  useEffect(() => {
    if (!hover?.entry.truncated) return;
    const controller = new AbortController(), seq = hover.entry.seq;
    const timer = setTimeout(() => {
      setOriginal({ seq });
      void api.inputText(sessionId, seq, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        if (result.sessionId !== sessionId || result.seq !== seq) throw new Error('原文来源不匹配');
        setOriginal({ seq, text: result.text });
      }).catch(cause => { if (!controller.signal.aborted) setOriginal({ seq, error: cause instanceof Error ? cause.message : String(cause) }); });
    }, 120);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [sessionId, hover?.entry.seq, hover?.entry.truncated]);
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
  }, [sessionId, kind, query, revision, newestInput]);
  useEffect(() => {
    const trigger = document.querySelector<HTMLElement>(kind === 'inputs' ? '[data-testid="open-outline"]' : '[data-testid="open-artifacts"]');
    const field = input.current;
    if (kind === 'artifacts') input.current?.focus(); else close.current?.focus({ preventScroll: true });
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
  useEffect(() => {
    if (kind === 'inputs' && page?.next && !loading && list.current && list.current.scrollHeight <= list.current.clientHeight + 8) void more();
  }, [kind, page?.next, loading]);
  const prompt = hover === undefined ? undefined : !hover.entry.truncated ? hover.entry.text : original?.seq === hover.entry.seq ? original.text : undefined;
  const bubbleWidth = Math.min(300, window.innerWidth - 96), bubbleHeight = Math.min(220, window.innerHeight - 32);
  return <><aside className={`session-browser ${kind === 'inputs' ? 'conversation-outline' : 'artifact-catalog'}`} aria-label={title} data-testid={kind === 'inputs' ? 'conversation-outline' : 'artifact-catalog'} onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
    <div className="browser-head"><div className="browser-title"><Icon name={kind === 'inputs' ? 'listChecks' : 'fileText'} /><strong>{title}</strong><span className="spacer" />
      <button ref={close} className="icon-btn" type="button" aria-label={`关闭${title}`} onClick={onClose}><Icon name="x" /></button></div>
      {kind === 'artifacts' ? <><label className="browser-search"><Icon name="search" size={16} /><input ref={input} value={query} maxLength={200} placeholder="搜索成果名称或路径" aria-label="搜索成果" onChange={event => setQuery(event.target.value)} /></label>
      <div className="browser-meta"><span>{page ? `${page.total} 项成果` : '正在读取…'}</span><button type="button" className="link-button" onClick={() => setRevision(value => value + 1)}>刷新</button></div></> : null}
    </div>
    <div className="browser-list" ref={list} tabIndex={0} onScroll={event => {
      setHover(undefined);
      if (kind === 'inputs' && event.currentTarget.scrollHeight - event.currentTarget.scrollTop - event.currentTarget.clientHeight < 80) void more();
    }}>
      {error ? <div className="error-card" role="alert">{error}<button type="button" className="btn small" onClick={() => setRevision(value => value + 1)}>重试</button></div> : null}
      {!loading && page?.total === 0 ? <div className="browser-empty"><Icon name={kind === 'inputs' ? 'listChecks' : 'fileText'} size={30} /><h3>{query ? '没有找到匹配内容' : kind === 'inputs' ? '还没有输入记录' : '还没有交付成果'}</h3><p>{kind === 'inputs' ? '目录来自本次对话保存的用户输入。' : 'Agent 明确交付的文件与表单会显示在这里。'}</p>{kind === 'artifacts' ? <Link to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'artifact-guide' }} className="btn small">查看交付指南</Link> : null}</div> : null}
      {page?.entries.map(entry => 'ordinal' in entry ? <button type="button" className="outline-entry" key={entry.seq} disabled={locating !== undefined} aria-label={`第 ${entry.ordinal} 条输入：${entry.text.slice(0, 120) || '附件输入'}`} aria-describedby={hover?.entry.seq === entry.seq ? 'outline-prompt-preview' : undefined}
        onPointerEnter={event => showPrompt(entry, event.currentTarget)} onPointerLeave={hidePrompt} onFocus={event => showPrompt(entry, event.currentTarget)} onBlur={hidePrompt} onClick={event => {
          if (window.matchMedia('(hover: none)').matches) showPrompt(entry, event.currentTarget);
          else void locate(entry.seq);
        }}>
        <span className="outline-number">{String(entry.ordinal).padStart(2, '0')}</span><span className="outline-entry-text">{entry.text || (entry.attachments ? '附件输入' : '空文本输入')}{entry.truncated ? '…' : ''}<small>{entry.attachments ? `${entry.attachments} 个附件 · ` : ''}{entry.intent === 'steer' ? '补充输入 · ' : ''}{new Date(entry.at).toLocaleString()}{locating === entry.seq ? ' · 正在定位…' : ''}</small></span><Icon name="chevronRight" size={14} />
      </button> : <article className="artifact-tile" key={entry.id}>
        <Link to="/s/$sid" params={{ sid: sessionId }} search={entry.kind === 'file' ? { dock: 'files', path: entry.path, source: entry.seq } : { dock: `artifact:${entry.seq}:${entry.offset}` }} className="artifact-open"><span className="artifact-cover"><Icon name={entry.kind === 'form' ? 'listChecks' : /\.html?$/i.test(entry.path ?? '') ? 'fileCode' : 'fileText'} size={30} /></span><strong>{entry.name}</strong><small>{entry.kind === 'form' ? '交互表单' : entry.path}</small></Link>
        <button type="button" className="link-button" disabled={locating !== undefined} onClick={() => void locate(entry.seq)}><Icon name="target" size={13} />定位原消息</button>
      </article>)}
      {loading ? <p role="status" className="browser-loading" aria-label="正在读取">{kind === 'inputs' ? '···' : '正在读取…'}</p> : page?.next && kind === 'artifacts' ? <button type="button" className="btn browser-more" onClick={() => void more()}>加载更多</button> : null}
    </div>
    {kind === 'artifacts' ? <div className="browser-foot"><Link to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'files' }} className="btn small"><Icon name="folder" size={14} />工作区文件</Link><span>文件与表单保留各自的来源</span></div> : null}
  </aside>{hover && kind === 'inputs' ? createPortal(<div id="outline-prompt-preview" className="outline-prompt-preview" role="tooltip" onPointerEnter={() => clearTimeout(hideTimer.current)} onPointerLeave={hidePrompt}
    onFocusCapture={() => clearTimeout(hideTimer.current)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hidePrompt(); }} onKeyDown={event => { if (event.key === 'Escape') setHover(undefined); }}
    style={{ width: bubbleWidth, maxHeight: bubbleHeight, left: Math.max(8, hover.left - bubbleWidth - 10), top: Math.max(8, Math.min(hover.top - 30, window.innerHeight - bubbleHeight - 16)) }}>
    <div className="outline-prompt-heading"><strong>第 {hover.entry.ordinal} 条输入</strong><span /><button type="button" className="icon-btn" aria-label="关闭原文气泡" onClick={() => setHover(undefined)}><Icon name="x" size={14} /></button></div>
    <div className="outline-prompt-text" tabIndex={0}>{prompt === undefined ? original?.seq === hover.entry.seq && original.error ? <span role="alert">原文读取失败：{original.error}</span> : <span role="status">正在读取原文…</span> : prompt || (hover.entry.attachments ? '附件输入' : '空文本输入')}</div>
    <button type="button" className="link-button" onClick={() => { setHover(undefined); void locate(hover.entry.seq); }}>定位原消息</button>
  </div>, document.body) : null}</>;
}
