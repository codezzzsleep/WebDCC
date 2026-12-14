import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

type HtmlPreviewProps = { path: string; external: boolean; onExternal: (enabled: boolean) => void; onEscape?: () => void } & (
  { workspaceId: string; fileId?: never; version?: string; content?: string } | { fileId: string; workspaceId?: never; version?: never; content?: never });

export function HtmlPreview(props: HtmlPreviewProps): React.ReactElement {
  const [revision, setRevision] = useState(0);
  const identity = JSON.stringify([props.workspaceId, props.fileId, props.path, props.version, props.content, props.external, revision]);
  return <HtmlPreviewContent key={identity} {...props} onRefresh={() => setRevision(value => value + 1)} />;
}

function HtmlPreviewContent({ workspaceId, fileId, path, content, external, onExternal, onEscape, onRefresh }: HtmlPreviewProps & { onRefresh: () => void }): React.ReactElement {
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState('');
  const [resourceError, setResourceError] = useState('');
  const [loading, setLoading] = useState(true);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => { live = false; setError('页面预览请求超时，请刷新预览重试。'); setLoading(false); }, 30_000);
    void (fileId === undefined ? api.previewWorkspaceFile(workspaceId, path, content, external) : api.previewUploadedHtml(fileId, external)).then(value => { if (live) { clearTimeout(timer); setUrl(value.url); } })
      .catch(cause => { if (live) { clearTimeout(timer); setError(cause instanceof Error ? cause.message.replace(/^\d+ /, '') : '无法打开页面预览'); setLoading(false); } });
    return () => { live = false; clearTimeout(timer); };
  }, [workspaceId, fileId, path, content, external]);
  useEffect(() => {
    if (url === undefined || !loading) return;
    const timer = setTimeout(() => { setError('页面加载超时，请刷新预览或在新窗口打开。'); setLoading(false); }, 30_000);
    return () => clearTimeout(timer);
  }, [url, loading]);
  useEffect(() => {
    const message = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === 'webdcc-preview-escape') { onEscape?.(); return; }
      if (event.data?.type !== 'webdcc-preview-error' || typeof event.data.message !== 'string') return;
      setResourceError(event.data.message.slice(0, 240));
    };
    window.addEventListener('message', message);
    return () => window.removeEventListener('message', message);
  }, [onEscape]);
  return <div className="html-file-preview" data-testid="html-preview" style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
    <div className="file-preview-actions" style={{ flexWrap: 'wrap' }}>
      <span className="muted">{content === undefined ? '页面效果' : '正在预览未保存的编辑'}</span>
      <button type="button" className="btn small" onClick={onRefresh}>刷新预览</button>
      <label><input type="checkbox" checked={external} onChange={event => onExternal(event.target.checked)} />允许页面联网</label>
      {url === undefined ? null : <a href={url} target="_blank" rel="noopener noreferrer">新窗口预览</a>}
    </div>
    {loading ? <p role="status">正在加载页面…</p> : null}
    {error ? <p className="file-editor-error" role="alert">{error}</p> : null}
    {resourceError ? <p className="file-editor-error" role="status">{resourceError}</p> : null}
    {url === undefined ? null : <iframe ref={frame} src={url} tabIndex={0} title={`${path} 页面效果`} sandbox="allow-scripts" referrerPolicy="no-referrer" style={{ colorScheme: 'light' }} onLoad={() => { setLoading(false); setError(''); }} onError={() => { setLoading(false); setError('无法加载页面，请刷新预览或在新窗口打开。'); }} />}
  </div>;
}
