import { useEffect, useState } from 'react';

/** SVG image documents cannot run scripts or access the embedding page. Keep
 * the source available instead of inserting model-authored SVG into our DOM. */
export function SvgDiagram({ source }: { source: string }): React.ReactElement {
  return <SvgContent key={source} source={source} />;
}

function SvgContent({ source }: { source: string }): React.ReactElement {
  const [image, setImage] = useState<string>();
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let url: string | undefined;
    try {
      if (/<!DOCTYPE/i.test(source)) throw new Error('SVG 不支持文档类型声明');
      const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
      const root = doc.documentElement;
      if (doc.querySelector('parsererror') || root.localName !== 'svg') throw new Error('SVG 源码格式不完整或无效');
      root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' }));
      setImage(url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStatus('failed');
    }
    return () => { if (url !== undefined) URL.revokeObjectURL(url); };
  }, [source, revision]);
  const original = <pre className="code-block" tabIndex={0} aria-label="SVG 源码" style={{ maxWidth: '100%', overflowX: 'auto' }}><code>{source}</code></pre>;
  return <figure className="mermaid-diagram" data-testid="svg-diagram" style={{ minWidth: 0, maxWidth: '100%' }}>
    {status === 'loading' ? <p role="status">正在加载 SVG 图形…</p> : null}
    {status === 'failed' ? <><p role="status" style={{ overflowWrap: 'anywhere' }}>无法显示 SVG 图形：{error} <button type="button" className="link-button" onClick={() => { setImage(undefined); setError(''); setStatus('loading'); setRevision(value => value + 1); }}>重新加载</button></p>{original}</> : <>
      {image === undefined ? null : <img key={image} src={image} alt="SVG 图形" style={{ background: '#fff', colorScheme: 'light' }} onLoad={() => setStatus('loaded')} onError={() => { setError('浏览器未能解码此图形'); setStatus('failed'); }} />}
      <details><summary>查看 SVG 源码</summary>{original}</details>
    </>}
  </figure>;
}
