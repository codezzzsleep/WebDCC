import { Children, createContext, isValidElement, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { Link } from '@tanstack/react-router';
import { parseArtifactForm } from '@webdcc/protocol';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { workspaceFileUrl, isImageUrl, isPreviewFile, workspacePathFromUrl, imagePreviewUrl } from '../lib/workspace-url.js';
import { ImagePreview } from './ImagePreview.js';
import { MermaidDiagram } from './MermaidDiagram.js';
import { SvgDiagram } from './SvgDiagram.js';
import { remarkSvg } from '../lib/remark-svg.js';
import { Icon } from './Icon.js';
import { copyText } from '../lib/copy-text.js';
import { highlightCode } from '../lib/code-highlight.js';
import { extractCodeBlockInfo, extractTextFromChildren } from '../lib/code-block-utils.js';
export const MarkdownWorkspace = createContext<string | undefined>(undefined);
export const MarkdownSession = createContext<string | undefined>(undefined);
const ArtifactEvent = createContext<number | undefined>(undefined);
const ArtifactDeliveryEligible = createContext(false);

type Highlighter = {
  codeToHtml: (code: string, options: { lang: string; theme: string }) => string;
};

let highlighterPromise: Promise<Highlighter> | null = null;
const remarkPlugins = [remarkGfm, remarkMath, remarkSvg];
const labelText = (children: ReactNode): string => Children.toArray(children).map(child => isValidElement<{ children?: ReactNode }>(child) ? labelText(child.props.children) : String(child)).join('');

function getHighlighter(): Promise<Highlighter> {
  if (highlighterPromise === null) {
    highlighterPromise = import('shiki/bundle/web')
      .then((shiki) =>
        shiki.createHighlighter({
          themes: ['github-light', 'github-dark'],
          langs: ['ts', 'tsx', 'js', 'json', 'bash', 'shell', 'markdown', 'python', 'css', 'html', 'yaml'],
        }),
      )
      .then((highlighter) => ({ codeToHtml: (code, options) => highlighter.codeToHtml(code, {
        ...options,
        transformers: [{ pre(node) {
          this.addClassToHast(node, 'code-block');
          node.properties.tabIndex = 0;
          node.properties['aria-label'] = '代码块';
          node.properties.style = `${node.properties.style ?? ''};border:0;border-radius:0;margin:0;max-width:100%`;
        } }],
      }) }) as Highlighter)
      .catch(cause => { highlighterPromise = null; throw cause; });
  }
  return highlighterPromise;
}

function CodeBlock({ code, language, lineCount }: { code: string; language: string; lineCount: number }): React.ReactElement {
  const [result, setResult] = useState<{ code: string; language: string; theme: string; html?: string }>();
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyRequest = useRef(0);
  const [theme, setTheme] = useState<'github-light' | 'github-dark'>(() => currentCodeTheme());
  useEffect(() => {
    setCopyStatus('idle');
    return () => {
      copyRequest.current += 1;
      clearTimeout(copyTimer.current);
    };
  }, [code]);
  const copy = async (): Promise<void> => {
    const request = ++copyRequest.current;
    clearTimeout(copyTimer.current);
    setCopyStatus('copying');
    const copied = await copyText(code);
    if (request !== copyRequest.current) return;
    setCopyStatus(copied ? 'copied' : 'failed');
    copyTimer.current = setTimeout(() => setCopyStatus('idle'), 2500);
  };
  useEffect(() => {
    const update = (): void => setTheme(currentCodeTheme());
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (media?.addEventListener) media.addEventListener('change', update);
    else media?.addListener(update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('wdcc-theme-change', update);
    return () => {
      if (media?.removeEventListener) media.removeEventListener('change', update);
      else media?.removeListener(update);
      observer.disconnect();
      window.removeEventListener('wdcc-theme-change', update);
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    if (language === 'code') return undefined;
    void getHighlighter().then(instance => {
      if (!cancelled) setResult({ code, language, theme, html: highlightCode(instance, code, language, theme) });
    }).catch(() => { if (!cancelled) setResult({ code, language, theme }); });
    return () => {
      cancelled = true;
    };
  }, [code, language, theme]);
  const current = result?.code === code && result.language === language && result.theme === theme ? result : undefined;
  const html = current?.html;
  const copied = copyStatus === 'copied';
  const copyLabel = copied ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制';

  return <div className="code-block-shell" style={{ minWidth: 0, maxWidth: '100%' }}>
    <div className="code-block-header" style={{ flexWrap: 'wrap' }}>
      <span className="code-block-lang">{language}</span>
      {lineCount > 1 ? <span className="code-block-meta">{lineCount} 行</span> : null}
      <button type="button" className="code-block-copy btn ghost small" style={{ marginLeft: lineCount > 1 ? undefined : 'auto' }} aria-label={copyStatus === 'idle' || copyStatus === 'copying' ? '复制代码' : copyLabel} disabled={copyStatus === 'copying'} onClick={() => void copy()}>
        <Icon name={copied ? 'check' : 'copy'} size={13} /><span role="status" aria-live="polite">{copyLabel}</span>
      </button>
    </div>
    {current && html === undefined ? <small className="muted">无法高亮此代码，已显示原文。</small> : null}
    {html !== undefined ? <div style={{ minWidth: 0, maxWidth: '100%' }} dangerouslySetInnerHTML={{ __html: html }} /> : <pre className="code-block" tabIndex={0} aria-label="代码块" style={{ maxWidth: '100%', overflowX: 'auto', border: 0, borderRadius: 0, margin: 0 }}>
      <code>{code}</code>
    </pre>}
  </div>;
}

function currentCodeTheme(): 'github-light' | 'github-dark' {
  const manual = document.documentElement.dataset.theme;
  const dark = manual === 'dark' || (manual !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  return dark ? 'github-dark' : 'github-light';
}

// Keep these component identities stable. Recreating the code renderer on
// every Markdown render remounts CodeBlock, resets its async Shiki state to
// <pre>, and can form a render/measure loop with the virtualized timeline.
const markdownComponents: Components = {
  pre({ children, node }) {
    const sessionId = useContext(MarkdownSession);
    const seq = useContext(ArtifactEvent);
    const child = Children.toArray(children).find(isValidElement);
    const source = child ?? children;
    const { language, lineCount } = extractCodeBlockInfo(source);
    const code = extractTextFromChildren(source).replace(/(?:\r\n|\n|\r)$/, '');
    if (language === 'artifact' && sessionId !== undefined && seq !== undefined && node?.position?.start.offset !== undefined) {
      const form = parseArtifactForm(code);
      if (form !== undefined) return <Link className="artifact-delivery" aria-label={form.title} to="/s/$sid" params={{ sid: sessionId }} search={{ dock: `artifact:${seq}:${node.position.start.offset}` }}><Icon name="listChecks" size={24} /><span><strong>{form.title}</strong><small>交互表单</small></span><Icon name="chevronRight" size={16} /></Link>;
    }
    return language === 'svg' ? <SvgDiagram source={code} /> : language === 'mermaid' ? <MermaidDiagram source={code} /> : <CodeBlock code={code} language={language} lineCount={lineCount} />;
  },
  code({ children }) {
    return <code className="inline-code">{children}</code>;
  },
  table({ node: _node, ...props }) {
    return <div className="md-table-wrap" role="region" aria-label="表格" tabIndex={0} style={{ minWidth: 0, maxWidth: '100%', overflowX: 'auto', overscrollBehaviorX: 'contain' }}><table {...props} /></div>;
  },
  a({ href, children }) {
    const workspaceId = useContext(MarkdownWorkspace);
    const sessionId = useContext(MarkdownSession);
    const seq = useContext(ArtifactEvent);
    const deliveryEligible = useContext(ArtifactDeliveryEligible);
    const path = workspacePathFromUrl(href, workspaceId);
    const delivery = deliveryEligible && path !== undefined && /(?:^|\/)deliverables\//.test(path) && !/:\d+(?::\d+)?$/.test(path);
    return (
      <>
      {path !== undefined && sessionId !== undefined && isPreviewFile(path)
        ? <Link className={delivery ? 'artifact-delivery' : undefined} aria-label={delivery ? labelText(children) : undefined} to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'files', path, ...(seq === undefined || !delivery ? {} : { source: seq }) }}>{delivery ? <><Icon name={/\.html?$/i.test(path) ? 'fileCode' : 'fileText'} size={24} /><span><strong>{children}</strong><small>{path.split('/').at(-1)}</small></span><Icon name="chevronRight" size={16} /></> : children}</Link>
        : <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{children}</a>}
      {href !== undefined && path !== undefined && isImageUrl(path) ? <ImagePreview src={imagePreviewUrl(href)} alt="工作区图片" /> : null}
      </>
    );
  },
  img({ src, alt }) {
    const workspaceId = useContext(MarkdownWorkspace);
    const path = workspacePathFromUrl(src, workspaceId);
    return !src ? null : <ImagePreview src={path === undefined ? src : imagePreviewUrl(src)} alt={alt ?? '图片'} />;
  },
};

export function Markdown({ text, eventSeq, deliveryEligible = false }: { text: string; eventSeq?: number; deliveryEligible?: boolean }): React.ReactElement {
  const workspaceId = useContext(MarkdownWorkspace);
  return (
    <ArtifactEvent.Provider value={eventSeq}><ArtifactDeliveryEligible.Provider value={deliveryEligible}><div className="markdown" style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={[[rehypeKatex, { trust: false, maxExpand: 500, maxSize: 20 }]]} components={markdownComponents} urlTransform={url => defaultUrlTransform(workspaceFileUrl(url, workspaceId, window.location.origin) ?? '')}>
        {text}
      </ReactMarkdown>
    </div></ArtifactDeliveryEligible.Provider></ArtifactEvent.Provider>
  );
}
