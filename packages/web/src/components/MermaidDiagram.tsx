import { useEffect, useId, useState } from 'react';
import type { Mermaid } from 'mermaid';

let renderer: Promise<Mermaid> | undefined;
let renderQueue: Promise<void> = Promise.resolve();
let renderSequence = 0;

function currentTheme(): 'dark' | 'default' {
  const manual = document.documentElement.dataset.theme;
  return manual === 'dark' || (manual !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) ? 'dark' : 'default';
}

export function MermaidDiagram({ source }: { source: string }): React.ReactElement {
  const [theme, setTheme] = useState(currentTheme);
  useEffect(() => {
    const update = (): void => setTheme(currentTheme());
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (media?.addEventListener) media.addEventListener('change', update);
    else media?.addListener(update);
    window.addEventListener('wdcc-theme-change', update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      if (media?.removeEventListener) media.removeEventListener('change', update);
      else media?.removeListener(update);
      window.removeEventListener('wdcc-theme-change', update);
      observer.disconnect();
    };
  }, []);
  return <MermaidContent key={JSON.stringify([source, theme])} source={source} theme={theme} />;
}

function MermaidContent({ source, theme }: { source: string; theme: 'dark' | 'default' }): React.ReactElement {
  const id = useId().replace(/[^\w-]/g, '');
  const [image, setImage] = useState<string>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    // Mermaid has global configuration and temporary DOM nodes. Serialize
    // initialization and rendering together, including theme changes.
    const task = renderQueue.then(async () => {
      if (!active) return;
      renderer ??= import('mermaid').then(({ default: mermaid }) => mermaid).catch(cause => { renderer = undefined; throw cause; });
      const mermaid = await renderer;
      if (!active) return;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true, theme });
      const { svg } = await mermaid.render(`wdcc-diagram-${id}-${++renderSequence}`, source);
      if (!active) return;
      url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      setImage(url);
    });
    // A failed render must not prevent subsequent diagrams from running.
    renderQueue = task.then(() => undefined, () => undefined);
    void task.catch(cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; if (url !== undefined) URL.revokeObjectURL(url); };
  }, [id, source, theme, revision]);

  const original = <pre className="code-block" tabIndex={0} aria-label="Mermaid 源码" style={{ maxWidth: '100%', overflowX: 'auto' }}><code>{source}</code></pre>;
  return <figure className="mermaid-diagram" style={{ minWidth: 0, maxWidth: '100%' }}>
    {error ? <><p role="status" style={{ overflowWrap: 'anywhere' }}>无法渲染此流程图：{error} <button type="button" className="link-button" onClick={() => { setError(''); setImage(undefined); setLoaded(false); setRevision(value => value + 1); }}>重新渲染</button></p>{original}</> : <>
      {!loaded ? <p role="status">正在渲染流程图…</p> : null}
      {image === undefined ? null : <img key={image} src={image} alt="Mermaid 流程图" style={{ background: theme === 'dark' ? '#1f2937' : '#fff', colorScheme: theme === 'dark' ? 'dark' : 'light' }} onLoad={() => setLoaded(true)} onError={() => setError('浏览器未能解码此流程图')} />}
      <details><summary>查看源码</summary>{original}</details>
    </>}
  </figure>;
}
