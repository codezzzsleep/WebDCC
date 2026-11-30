import { useEffect, useState } from 'react';

/** SVG image documents cannot run scripts or access the embedding page. Keep
 * the source available instead of inserting model-authored SVG into our DOM. */
export function SvgDiagram({ source }: { source: string }): React.ReactElement {
  const [image, setImage] = useState<{ source: string; url: string }>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
    const root = doc.documentElement;
    if (doc.querySelector('parsererror') || root.localName !== 'svg' || source.includes('<!DOCTYPE')) return;
    root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' }));
    setImage({ source, url });
    return () => URL.revokeObjectURL(url);
  }, [source]);
  if (image?.source !== source || failed === image.url) return <pre className="code-block" tabIndex={0} aria-label="SVG 源码"><code>{source}</code></pre>;
  return <figure className="mermaid-diagram" data-testid="svg-diagram">
    <img src={image.url} alt="SVG 图形" onError={() => setFailed(image.url)} />
    <details><summary>查看 SVG 源码</summary><pre className="code-block" tabIndex={0}><code>{source}</code></pre></details>
  </figure>;
}
