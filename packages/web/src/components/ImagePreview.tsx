import { useState } from 'react';
export function ImagePreview({ src, alt }: { src: string; alt: string }): React.ReactElement {
  return <ImageContent key={src} src={src} alt={alt} />;
}

function ImageContent({ src, alt }: { src: string; alt: string }): React.ReactElement {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>(src ? 'loading' : 'failed');
  const [revision, setRevision] = useState(0);
  return <span style={{ display: 'inline-block', maxWidth: '100%', overflowWrap: 'anywhere' }}>
    {status === 'loading' ? <span className="muted" role="status">正在加载图片…</span> : null}
    {status === 'failed' ? <span className="file-editor-error" role="status">图片加载失败{alt ? `：${alt}` : ''}
      {src ? <> · <a href={src} target="_blank" rel="noopener noreferrer">打开图片</a> · <button type="button" className="link-button" onClick={() => { setStatus('loading'); setRevision(value => value + 1); }}>重新加载</button></> : null}
    </span> : <a href={src} target="_blank" rel="noopener noreferrer" aria-label={alt || '打开图片'}><img key={revision} className="workspace-image" src={src} alt={alt} loading="lazy" style={{ colorScheme: 'light', background: '#fff' }} onLoad={() => setStatus('loaded')} onError={() => setStatus('failed')} /></a>}
  </span>;
}
