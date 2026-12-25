import { memo, useEffect, useId, useState, useSyncExternalStore } from 'react';
import type { Mermaid } from 'mermaid';

let renderer: Promise<Mermaid> | undefined;
const pending = new Set<() => Promise<void>>();
let rendering = false;
let renderSequence = 0;

// Mermaid has global configuration and temporary DOM nodes. Drop waiting jobs
// on cleanup, but always await an in-progress render before initializing again.
async function drainQueue(): Promise<void> {
  if (rendering) return;
  rendering = true;
  try {
    for (const job of pending) {
      pending.delete(job);
      await job();
    }
  } finally {
    rendering = false;
  }
}

// Shiki and standalone Mermaid previews share a single subscription, even
// when the timeline mounts many messages at once.
const media = typeof window === 'undefined' ? undefined : window.matchMedia?.('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

function currentTheme(): 'dark' | 'light' {
  const manual = document.documentElement.dataset.theme;
  return manual === 'dark' || (manual !== 'light' && media?.matches) ? 'dark' : 'light';
}

function notifyTheme(): void {
  for (const listener of listeners) listener();
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (media?.addEventListener) media.addEventListener('change', notifyTheme);
    else media?.addListener(notifyTheme);
    window.addEventListener('wdcc-theme-change', notifyTheme);
    observer = new MutationObserver(notifyTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size !== 0) return;
    if (media?.removeEventListener) media.removeEventListener('change', notifyTheme);
    else media?.removeListener(notifyTheme);
    window.removeEventListener('wdcc-theme-change', notifyTheme);
    observer?.disconnect();
    observer = undefined;
  };
}

export function useMarkdownTheme(): 'dark' | 'light' {
  return useSyncExternalStore(subscribeTheme, currentTheme, () => 'light' as const);
}

export const MermaidDiagram = memo(function MermaidDiagram({ source }: { source: string }): React.ReactElement {
  const theme = useMarkdownTheme() === 'dark' ? 'dark' : 'default';
  return <MermaidContent key={theme + source} source={source} theme={theme} />;
});

function MermaidContent({ source, theme }: { source: string; theme: 'dark' | 'default' }): React.ReactElement {
  const id = useId().replace(/[^\w-]/g, '');
  const [image, setImage] = useState<string>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (error) return;
    let active = true;
    let url: string | undefined;
    const job = async (): Promise<void> => {
      try {
        renderer ??= import('mermaid').then(({ default: mermaid }) => mermaid).catch(cause => { renderer = undefined; throw cause; });
        const mermaid = await renderer;
        if (!active) return;
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true, theme });
        const { svg } = await mermaid.render(`wdcc-diagram-${id}-${++renderSequence}`, source);
        if (!active) return;
        url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        setImage(url);
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    // Coalesce partial fences while a message is streaming.
    const timer = setTimeout(() => {
      pending.add(job);
      void drainQueue();
    }, 100);
    return () => {
      active = false;
      clearTimeout(timer);
      pending.delete(job);
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [id, source, theme, error]);

  const original = <pre className="code-block" tabIndex={0} aria-label="Mermaid 源码" style={{ maxWidth: '100%', overflowX: 'auto' }}><code>{source}</code></pre>;
  return <figure className="mermaid-diagram" style={{ minWidth: 0, maxWidth: '100%' }}>
    {error ? <><p role="status" style={{ overflowWrap: 'anywhere' }}>无法渲染此流程图：{error} <button type="button" className="link-button" onClick={() => { setError(''); setImage(undefined); setLoaded(false); }}>重新渲染</button></p>{original}</> : <>
      {!loaded ? <p role="status">正在渲染流程图…</p> : null}
      {image === undefined ? null : <img key={image} src={image} alt="Mermaid 流程图" style={{ background: theme === 'dark' ? '#1f2937' : '#fff', colorScheme: theme === 'dark' ? 'dark' : 'light' }} onLoad={() => setLoaded(true)} onError={() => setError('浏览器未能解码此流程图')} />}
      <details><summary>查看源码</summary>{original}</details>
    </>}
  </figure>;
}
