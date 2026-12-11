import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';

type HtmlPreviewProps = { path: string; external: boolean; onExternal: (enabled: boolean) => void; onEscape?: () => void } & (
  { workspaceId: string; fileId?: never; version?: string; content?: string } | { fileId: string; workspaceId?: never; version?: never; content?: never });

export function HtmlPreview({ workspaceId, fileId, path, version, content, external, onExternal, onEscape }: HtmlPreviewProps): React.ReactElement {
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState('');
  const [resourceError, setResourceError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let live = true;
    setUrl(undefined); setError(''); setResourceError(''); setLoading(true);
    void (fileId === undefined ? api.previewWorkspaceFile(workspaceId, path, content, external) : api.previewUploadedHtml(fileId, external)).then(value => { if (live) setUrl(value.url); })
      .catch(cause => { if (live) { setError(cause instanceof Error ? cause.message.replace(/^\d+ /, '') : '无法打开页面预览'); setLoading(false); } });
    return () => { live = false; };
  }, [workspaceId, fileId, path, version, content, revision, external]);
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
  return <div className="html-file-preview" data-testid="html-preview">
    <details className="html-preview-menu">
      <summary className="btn small" aria-label="预览设置">预览设置</summary>
      <div className="file-preview-actions">
        <span className="muted">{content === undefined ? '页面效果' : '正在预览未保存的编辑'}</span>
        <button type="button" className="btn small" onClick={() => setRevision(value => value + 1)}>刷新预览</button>
        <label><input type="checkbox" checked={external} onChange={event => onExternal(event.target.checked)} />允许页面联网</label>
        {url === undefined ? null : <a href={url} target="_blank" rel="noreferrer">新窗口预览</a>}
      </div>
    </details>
    {loading ? <p role="status">正在加载页面…</p> : null}
    {error ? <p className="file-editor-error" role="alert">{error}</p> : null}
    {resourceError ? <p className="file-editor-error" role="status">{resourceError}</p> : null}
    {url === undefined ? null : <iframe ref={frame} src={url} tabIndex={0} title={`${path} 页面效果`} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={() => setLoading(false)} />}
  </div>;
}
