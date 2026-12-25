import { useEffect, useRef, useState } from 'react';
import 'diff2html/bundles/css/diff2html.min.css';

const MAX_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 2000;
const MAX_LINE_LENGTH = 4096;

// Bound encoding and scanning too: a multi-megabyte response must not require
// another full buffer or an array of every line just to choose a preview.
function exceedsDiffBudget(raw: string): boolean {
  if (raw.length > MAX_DIFF_BYTES ||
      (raw.length * 3 > MAX_DIFF_BYTES && new TextEncoder().encode(raw).byteLength > MAX_DIFF_BYTES)) return true;
  let lines = 1;
  let lineStart = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\r' || raw[i] === '\n') {
      if (raw[i] === '\r' && raw[i + 1] === '\n') i++;
      lineStart = i + 1;
      if (lineStart < raw.length && ++lines > MAX_DIFF_LINES) return true;
    } else if (i - lineStart >= MAX_LINE_LENGTH) return true;
  }
  return false;
}

/** Undefined allows automatic rendering. Otherwise show only this raw prefix. */
export function oversizedDiffPreview(raw: string): string | undefined {
  if (!exceedsDiffBudget(raw)) return undefined;
  const prefix = raw.slice(0, 16 * 1024).replace(/[\uD800-\uDBFF]$/, '');
  let lines = 0;
  for (const match of prefix.matchAll(/\r\n?|\n/g)) {
    if (++lines === 200) return prefix.slice(0, match.index);
  }
  return prefix;
}

/** Older native edits contain only @@ hunks. Add the known filename for the
 * renderer only; the stored patch remains the original native evidence. */
export function diffForDisplay(text: string, path: string): string {
  if (!/^@@(?: -\d|@)/m.test(text) || /^(?:diff --git |--- |\+\+\+ )/m.test(text)) return text;
  const name = path.replace(/[\r\n\t]/g, ' ');
  return `--- a/${name}\n+++ b/${name}\n${text}`;
}

export function DiffPreview({ fileId, path }: { fileId: string; path: string }): React.ReactElement {
  return <DiffContent key={JSON.stringify([fileId, path])} fileId={fileId} path={path} />;
}

function DiffContent({ fileId, path }: { fileId: string; path: string }): React.ReactElement {
  const [result, setResult] = useState<{ raw: string; preview?: string } | { error: string }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(`/files/${encodeURIComponent(fileId)}`, { credentials: 'same-origin', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const raw = await response.text();
        if (!controller.signal.aborted) setResult({ raw, preview: oversizedDiffPreview(raw) });
      } catch (failure) {
        if (!controller.signal.aborted) setResult({ error: failure instanceof Error ? failure.message : String(failure) });
      }
    };
    void load();
    return () => controller.abort();
  }, [fileId, revision]);
  if (!result) return <div className="dock-notice" role="status">正在读取代码改动…</div>;
  if ('error' in result) return <div className="dock-notice" role="alert" style={{ overflowWrap: 'anywhere' }}>无法读取代码改动：{result.error} <button type="button" className="link-button" onClick={() => { setResult(undefined); setRevision(value => value + 1); }}>重新加载</button></div>;
  return <div className="diff-view" data-testid="diff-preview" role="region" tabIndex={0} aria-label={`${path} 的改动`} style={{ minWidth: 0, maxWidth: '100%' }}>
    {result.preview === undefined && !result.raw.trim() ? <p className="muted">这条记录没有差异正文。</p>
      : <LoadedDiff path={path} raw={result.raw} preview={result.preview} />}
  </div>;
}

function LoadedDiff({ path, raw, preview }: { path: string; raw: string; preview?: string }): React.ReactElement {
  const [renderFull, setRenderFull] = useState(preview === undefined);
  const [result, setResult] = useState<{ html?: string; renderError?: string }>();
  const [rawView, setRawView] = useState(false);
  const rendered = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!renderFull) return;
    let cancelled = false;
    void import('diff2html').then(diff => {
      if (cancelled) return;
      const files = diff.parse(diffForDisplay(raw, path));
      const hasChanges = files.some(file => file.blocks.some(block => block.lines.length > 0));
      const html = hasChanges ? diff.html(files, {
        drawFileList: false, matching: preview === undefined ? 'lines' : 'none',
        outputFormat: 'line-by-line', maxLineLengthHighlight: MAX_LINE_LENGTH, renderNothingWhenEmpty: false,
      }) : undefined;
      setResult({ html });
    }).catch(cause => {
      if (!cancelled) setResult({ renderError: cause instanceof Error ? cause.message : String(cause) });
    });
    return () => { cancelled = true; };
  }, [renderFull, raw, path, preview]);
  useEffect(() => {
    rendered.current?.querySelectorAll<HTMLElement>('.d2h-code-wrapper').forEach(element => {
      element.tabIndex = 0; element.setAttribute('role', 'region'); element.setAttribute('aria-label', `${path} 差异代码`);
    });
    rendered.current?.querySelectorAll<HTMLElement>('.d2h-file-name').forEach(element => { element.title = element.textContent ?? ''; });
  }, [result?.html, rawView, path]);
  if (!renderFull && preview !== undefined) return <>
    <p className="muted" role="status">差异较大，{preview.length < raw.length ? '仅预览部分原文' : '先显示原文'}。完整渲染可能需要较长时间。</p>
    <button type="button" className="link-button" onClick={() => setRenderFull(true)}>渲染完整差异</button>
    <pre className="diff-original" data-testid="diff-original" tabIndex={0} aria-label="差异原文预览">{preview}</pre>
  </>;
  if (!result) return <p className="muted" role="status">正在渲染差异…</p>;
  return <>
    {result.html ? <div className="diff-preview-toolbar"><button type="button" className="link-button" aria-pressed={rawView} onClick={() => setRawView(value => !value)}>{rawView ? '查看差异' : '查看原文'}</button></div>
      : <p className="muted" role={result.renderError ? 'status' : undefined}>{result.renderError ? `差异渲染失败，以下为原始内容：${result.renderError}` : '此记录未提供标准差异格式，以下为原始内容。'}</p>}
    {result.html && !rawView ? <div ref={rendered} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: result.html }} /> : <pre className="diff-original" data-testid="diff-original" tabIndex={0} aria-label="差异原文">{raw}</pre>}
  </>;
}
