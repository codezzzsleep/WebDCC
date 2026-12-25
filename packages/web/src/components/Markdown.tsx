import { Children, createContext, isValidElement, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type Options, type UrlTransform } from 'react-markdown';
import { Link } from '@tanstack/react-router';
import { parseArtifactForm } from '@webdcc/protocol';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { workspaceFileUrl, isImageUrl, isPreviewFile, workspacePathFromUrl, imagePreviewUrl } from '../lib/workspace-url.js';
import { ImagePreview } from './ImagePreview.js';
import { MermaidDiagram, useMarkdownTheme } from './MermaidDiagram.js';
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
const rehypePlugins: Options['rehypePlugins'] = [[rehypeKatex, { trust: false, maxExpand: 500, maxSize: 20 }]];
function workspaceUrlTransform(workspaceId: string | undefined): UrlTransform {
  return url => defaultUrlTransform(workspaceFileUrl(url, workspaceId, window.location.origin) ?? '');
}

const labelText = (children: ReactNode): string => Children.toArray(children).map(child => isValidElement<{ children?: ReactNode }>(child) ? labelText(child.props.children) : String(child)).join('');

function getHighlighter(): Promise<Highlighter> {
  if (highlighterPromise === null) {
    highlighterPromise = import('shiki/bundle/web')
      .then((shiki) =>
        shiki.createHighlighter({
          // Shiki's bundled WASM loader calls Response.bytes(). Older browsers
          // can still use the packaged JavaScript engine without a global polyfill.
          ...(typeof Response.prototype.bytes === 'function' ? {} : {
            engine: import('shiki/engine/javascript').then(({ createJavaScriptRegexEngine }) => createJavaScriptRegexEngine()),
          }),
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

// Count both the original source key and Shiki's much larger HTML as UTF-16.
// Only the currently used theme needs to survive timeline virtualization.
export class HighlightCache {
  private readonly entries = new Map<string, string>();
  private bytes = 0;
  private theme?: string;

  constructor(private readonly maxEntries: number, private readonly maxBytes: number) {}

  get(theme: string, key: string): string | undefined {
    if (theme !== this.theme) {
      this.entries.clear();
      this.bytes = 0;
      this.theme = theme;
    }
    return this.entries.get(key);
  }

  getOrCreate(theme: string, key: string, render: () => string): string {
    const cached = this.get(theme, key);
    if (cached !== undefined) return cached;
    const html = render();
    const bytes = 2 * (key.length + html.length);
    if (bytes > this.maxBytes) return html;
    this.entries.set(key, html);
    this.bytes += bytes;
    for (const [oldKey, oldHtml] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.entries.delete(oldKey);
      this.bytes -= 2 * (oldKey.length + oldHtml.length);
    }
    return html;
  }
}

const highlights = new HighlightCache(128, 4 * 1024 * 1024);

function PlainCode({ code }: { code: string }): React.ReactElement {
  return <pre className="code-block" tabIndex={0} aria-label="代码块" style={{ maxWidth: '100%', overflowX: 'auto', border: 0, borderRadius: 0, margin: 0 }}>
    <code>{code}</code>
  </pre>;
}

const HighlightedCode = memo(function HighlightedCode({ code, language }: { code: string; language: string }): React.ReactElement {
  const theme = `github-${useMarkdownTheme()}`;
  const [result, setResult] = useState<{ code: string; language: string; theme: string; html?: string }>();
  useLayoutEffect(() => {
    // The language identifier contains no whitespace, so this is unambiguous.
    const key = language + '\n' + code;
    const html = highlights.get(theme, key);
    if (html !== undefined) {
      setResult({ code, language, theme, html });
      return;
    }
    let cancelled = false;
    // Coalesce streaming edits and recheck the cache after the shared import:
    // another mounted block may already have highlighted the same source.
    const timer = setTimeout(() => {
      void getHighlighter().then(instance => {
        if (cancelled) return;
        const html = highlights.getOrCreate(theme, key, () => highlightCode(instance, code, language, theme));
        setResult({ code, language, theme, html });
      }).catch(() => { if (!cancelled) setResult({ code, language, theme }); });
    }, 50);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [code, language, theme]);
  const current = result?.code === code && result.language === language && result.theme === theme ? result : undefined;
  if (current?.html !== undefined) return <div style={{ minWidth: 0, maxWidth: '100%' }} dangerouslySetInnerHTML={{ __html: current.html }} />;
  return <>
    {current ? <small className="muted">无法高亮此代码，已显示原文。</small> : null}
    <PlainCode code={code} />
  </>;
});

const CodeBlock = memo(function CodeBlock({ code, language, lineCount }: { code: string; language: string; lineCount: number }): React.ReactElement {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyRequest = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const manual = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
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
    const copied = await copyText(code).catch(() => false);
    if (request !== copyRequest.current) return;
    setCopyStatus(copied ? 'copied' : 'failed');
    if (copied) copyTimer.current = setTimeout(() => setCopyStatus('idle'), 2500);
  };
  const selectCode = (): void => { manual.current?.focus(); manual.current?.select(); };
  const closeManual = (): void => { setCopyStatus('idle'); trigger.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    if (copyStatus === 'failed') selectCode();
  }, [copyStatus]);
  const copied = copyStatus === 'copied';
  const copyLabel = copied ? '已复制' : copyStatus === 'failed' ? '重试复制' : '复制';

  return <div className="code-block-shell" style={{ minWidth: 0, maxWidth: '100%' }}>
    <div className="code-block-header" style={{ flexWrap: 'wrap' }}>
      <span className="code-block-lang">{language}</span>
      {lineCount > 1 ? <span className="code-block-meta">{lineCount} 行</span> : null}
      <button ref={trigger} type="button" className="code-block-copy btn ghost small" style={{ marginLeft: lineCount > 1 ? undefined : 'auto' }} aria-label={copyStatus === 'idle' || copyStatus === 'copying' ? '复制代码' : copyLabel} disabled={copyStatus === 'copying'} onClick={() => void copy()}>
        <Icon name={copied ? 'check' : 'copy'} size={13} /><span role="status" aria-live="polite">{copyLabel}</span>
      </button>
    </div>
    {copyStatus === 'failed' ? <div role="group" aria-label="手动复制代码" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeManual(); }
    }}>
      <p role="alert">复制失败，请手动复制下方已选中的代码原文。</p>
      <textarea ref={manual} className="text-input" aria-label="代码原文" readOnly value={code} rows={Math.min(10, Math.max(2, lineCount))} style={{ width: '100%', boxSizing: 'border-box' }} />
      <button type="button" className="btn small" onClick={selectCode}>全选</button>
      <button type="button" className="btn small" onClick={closeManual}>关闭</button>
    </div> : null}
    {language === 'code' ? <PlainCode code={code} /> : <HighlightedCode code={code} language={language} />}
  </div>;
});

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

export const Markdown = memo(function Markdown({ text, eventSeq, deliveryEligible = false }: { text: string; eventSeq?: number; deliveryEligible?: boolean }): React.ReactElement {
  const workspaceId = useContext(MarkdownWorkspace);
  const urlTransform = useMemo(() => workspaceUrlTransform(workspaceId), [workspaceId]);
  return (
    <ArtifactEvent.Provider value={eventSeq}><ArtifactDeliveryEligible.Provider value={deliveryEligible}><div className="markdown" style={{ minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={markdownComponents} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div></ArtifactDeliveryEligible.Provider></ArtifactEvent.Provider>
  );
});
