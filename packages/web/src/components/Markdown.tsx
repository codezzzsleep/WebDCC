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

function getHighlighter(): Promise<Highlighter> | null {
  if (highlighterPromise === null) {
    highlighterPromise = import('shiki/bundle/web')
      .then((shiki) =>
        shiki.createHighlighter({
          themes: ['github-light', 'github-dark'],
          langs: ['ts', 'tsx', 'js', 'json', 'bash', 'shell', 'markdown', 'python', 'css', 'html', 'yaml'],
        }),
      )
      .then((highlighter) => ({ codeToHtml: (code, options) => highlighter.codeToHtml(code, options) }) as Highlighter)
      .catch(() => null as unknown as Highlighter);
  }
  return highlighterPromise;
}

function CodeBlock({ code, language }: { code: string; language: string }): React.ReactElement {
  const [html, setHtml] = useState<string | null>(null);
  const highlighted = useRef<HTMLDivElement>(null);
  const [theme, setTheme] = useState<'github-light' | 'github-dark'>(() => currentCodeTheme());
  useEffect(() => {
    const update = (): void => setTheme(currentCodeTheme());
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', update);
    window.addEventListener('wdcc-theme-change', update);
    return () => {
      media.removeEventListener('change', update);
      window.removeEventListener('wdcc-theme-change', update);
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    if (language === '') { setHtml(null); return undefined; }
    const highlighter = getHighlighter();
    if (highlighter === null) return undefined;
    void highlighter.then((instance) => {
      if (cancelled || instance?.codeToHtml === undefined) return;
      try {
        setHtml(instance.codeToHtml(code, { lang: language === '' ? 'text' : language, theme }));
      } catch {
        setHtml(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, language, theme]);
  useEffect(() => {
    const pre = highlighted.current?.querySelector('pre');
    if (pre) { pre.tabIndex = 0; pre.setAttribute('aria-label', '代码块'); }
  }, [html]);

  if (html !== null) return <div ref={highlighted} className="code-block" dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <pre className="code-block" tabIndex={0} aria-label="代码块">
      <code>{code}</code>
    </pre>
  );
}

function currentCodeTheme(): 'github-light' | 'github-dark' {
  const manual = document.documentElement.dataset.theme;
  const dark = manual === 'dark' || (manual !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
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
    if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre className="code-block" tabIndex={0} aria-label="代码块">{children}</pre>;
    const language = /language-(\S+)/.exec(child.props.className ?? '')?.[1] ?? '';
    const code = String(child.props.children).replace(/\n$/, '');
    if (language === 'artifact' && sessionId !== undefined && seq !== undefined && node?.position?.start.offset !== undefined) {
      const form = parseArtifactForm(code);
      if (form !== undefined) return <Link className="artifact-delivery" aria-label={form.title} to="/s/$sid" params={{ sid: sessionId }} search={{ dock: `artifact:${seq}:${node.position.start.offset}` }}><Icon name="listChecks" size={24} /><span><strong>{form.title}</strong><small>交互表单</small></span><Icon name="chevronRight" size={16} /></Link>;
    }
    return language === 'svg' ? <SvgDiagram source={code} /> : language === 'mermaid' ? <MermaidDiagram source={code} /> : <CodeBlock code={code} language={language} />;
  },
  code({ children }) {
    return <code className="inline-code">{children}</code>;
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
        : <a href={href} target="_blank" rel="noreferrer">{children}</a>}
      {href !== undefined && path !== undefined && isImageUrl(path) ? <ImagePreview src={imagePreviewUrl(href)} alt="工作区图片" /> : null}
      </>
    );
  },
  img({ src, alt }) {
    const workspaceId = useContext(MarkdownWorkspace);
    const path = workspacePathFromUrl(src, workspaceId);
    return src === undefined ? null : <ImagePreview src={path === undefined ? src : imagePreviewUrl(src)} alt={alt ?? '图片'} />;
  },
};

export function Markdown({ text, eventSeq, deliveryEligible = false }: { text: string; eventSeq?: number; deliveryEligible?: boolean }): React.ReactElement {
  const workspaceId = useContext(MarkdownWorkspace);
  return (
    <ArtifactEvent.Provider value={eventSeq}><ArtifactDeliveryEligible.Provider value={deliveryEligible}><div className="markdown">
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={[[rehypeKatex, { trust: false, maxExpand: 500, maxSize: 20 }]]} components={markdownComponents} urlTransform={url => defaultUrlTransform(workspaceFileUrl(url, workspaceId, window.location.origin) ?? '')}>
        {text}
      </ReactMarkdown>
    </div></ArtifactDeliveryEligible.Provider></ArtifactEvent.Provider>
  );
}
