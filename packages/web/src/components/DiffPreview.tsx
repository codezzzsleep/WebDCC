import { useEffect, useRef, useState } from 'react';
import 'diff2html/bundles/css/diff2html.min.css';
import { copyText } from '../lib/copy-text.js';

const WRAP_LINES_PREFERENCE_KEY = 'wdcc:diff-wrap-lines';
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_DIFF_LINES = 2000;
const MAX_LINE_LENGTH = 4096;
const PREVIEW_MAX_CHARS = 16 * 1024;
const PREVIEW_MAX_LINES = 200;

function readWrapLinesPreference(): boolean {
  try { return window.localStorage.getItem(WRAP_LINES_PREFERENCE_KEY) !== 'false'; }
  catch { return true; }
}

function writeWrapLinesPreference(value: boolean): void {
  try { window.localStorage.setItem(WRAP_LINES_PREFERENCE_KEY, String(value)); }
  catch { /* The current panel still uses the selected setting. */ }
}

type DiffBudget = {
  bytesExceeded: boolean;
  linesExceeded: boolean;
  lineLengthExceeded: boolean;
};

function utf8Width(raw: string, index: number): { bytes: number; units: number } {
  const code = raw.charCodeAt(index);
  if (code <= 0x7f) return { bytes: 1, units: 1 };
  if (code <= 0x7ff) return { bytes: 2, units: 1 };
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < raw.length) {
    const next = raw.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return { bytes: 4, units: 2 };
  }
  return { bytes: 3, units: 1 };
}

/**
 * Inspect only until one budget is exceeded. This keeps a huge single-line
 * response bounded without allocating a second copy of the response.
 */
function inspectDiffBudget(raw: string): DiffBudget {
  // UTF-16 code units are a lower bound for UTF-8 bytes. Avoid a full scan for
  // a response that is already too large by that lower bound.
  if (raw.length > MAX_DIFF_BYTES) return { bytesExceeded: true, linesExceeded: false, lineLengthExceeded: false };

  let bytes = 0;
  let lines = raw.length === 0 ? 0 : 1;
  let lineLength = 0;
  for (let i = 0; i < raw.length; i++) {
    const character = raw[i];
    if (character === '\r' || character === '\n') {
      bytes += 1;
      if (character === '\r' && raw[i + 1] === '\n') {
        bytes += 1;
        i += 1;
      }
      if (bytes > MAX_DIFF_BYTES) return { bytesExceeded: true, linesExceeded: false, lineLengthExceeded: false };
      lineLength = 0;
      if (i + 1 < raw.length && ++lines > MAX_DIFF_LINES) return { bytesExceeded: false, linesExceeded: true, lineLengthExceeded: false };
      continue;
    }

    const width = utf8Width(raw, i);
    bytes += width.bytes;
    if (bytes > MAX_DIFF_BYTES) return { bytesExceeded: true, linesExceeded: false, lineLengthExceeded: false };
    lineLength += width.units;
    if (lineLength > MAX_LINE_LENGTH) return { bytesExceeded: false, linesExceeded: false, lineLengthExceeded: true };
    if (width.units === 2) i += 1;
  }
  return { bytesExceeded: false, linesExceeded: false, lineLengthExceeded: false };
}

function exceedsDiffBudget(raw: string, budget?: DiffBudget): boolean {
  return isBudgetExceeded(budget ?? inspectDiffBudget(raw));
}

function isBudgetExceeded(budget: DiffBudget): boolean {
  return budget.bytesExceeded || budget.linesExceeded || budget.lineLengthExceeded;
}

function trimUnpairedSurrogate(value: string): string {
  if (value.length === 0) return value;
  const last = value.charCodeAt(value.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) return value.slice(0, -1);
  if (last >= 0xdc00 && last <= 0xdfff && (value.length < 2 || value.charCodeAt(value.length - 2) < 0xd800 || value.charCodeAt(value.length - 2) > 0xdbff)) return value.slice(0, -1);
  return value;
}

/** Undefined allows automatic rendering. Otherwise show only this raw prefix. */
export function oversizedDiffPreview(raw: string): string | undefined {
  const budget = inspectDiffBudget(raw);
  return oversizedDiffPreviewForBudget(raw, budget);
}

function oversizedDiffPreviewForBudget(raw: string, budget: DiffBudget): string | undefined {
  if (!exceedsDiffBudget(raw, budget)) return undefined;
  const prefix = trimUnpairedSurrogate(raw.slice(0, PREVIEW_MAX_CHARS));
  let lines = 0;
  for (let index = 0; index < prefix.length; index++) {
    if (prefix[index] !== '\r' && prefix[index] !== '\n') continue;
    const start = index;
    if (prefix[index] === '\r' && prefix[index + 1] === '\n') index += 1;
    if (++lines === PREVIEW_MAX_LINES) return trimUnpairedSurrogate(prefix.slice(0, start));
  }
  return prefix;
}

/** Older native edits contain only @@ hunks. Add the known filename for the
 * renderer only; the stored patch remains the original native evidence. */
export function diffForDisplay(text: string, path: string): string {
  // Inside a hunk, removed or added text can itself start with "--- " or "+++ ".
  const firstHunk = text.search(/^@@(?: -\d|@)/m);
  if (firstHunk < 0 || /^(?:diff --git |--- |\+\+\+ )/m.test(text.slice(0, firstHunk))) return text;
  const name = path.replace(/[\r\n\t]/g, ' ');
  return `--- a/${name}\n+++ b/${name}\n${text}`;
}

export function DiffPreview({ fileId, path }: { fileId: string; path: string }): React.ReactElement {
  return <DiffContent key={JSON.stringify([fileId, path])} fileId={fileId} path={path} />;
}

function budgetReason(budget: DiffBudget): string {
  const reasons: string[] = [];
  if (budget.bytesExceeded) reasons.push('UTF-8 大小超过 256 KiB');
  if (budget.linesExceeded) reasons.push(`超过 ${MAX_DIFF_LINES.toLocaleString()} 行`);
  if (budget.lineLengthExceeded) reasons.push(`存在超过 ${MAX_LINE_LENGTH.toLocaleString()} 字符的单行`);
  return reasons.join('，') || '超过预览预算';
}

function DiffContent({ fileId, path }: { fileId: string; path: string }): React.ReactElement {
  const [result, setResult] = useState<{ fileId: string; path: string; revision: number; raw: string; preview?: string; budget?: DiffBudget; error?: string }>();
  const [wrapLines, setWrapLines] = useState(readWrapLinesPreference);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(`/files/${encodeURIComponent(fileId)}`, { credentials: 'same-origin', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const raw = await response.text();
        if (controller.signal.aborted) return;
        const budget = inspectDiffBudget(raw);
        const preview = oversizedDiffPreviewForBudget(raw, budget);
        setResult({ fileId, path, revision, raw, preview, budget });
      } catch (failure) {
        if (!controller.signal.aborted) setResult({ fileId, path, revision, raw: '', error: failure instanceof Error ? failure.message : String(failure) });
      }
    };
    setResult(undefined);
    void load();
    return () => controller.abort();
  }, [fileId, path, revision]);

  const current = result?.fileId === fileId && result.path === path && result.revision === revision ? result : undefined;
  const toggleWrapLines = (): void => {
    const next = !wrapLines;
    setWrapLines(next);
    writeWrapLinesPreference(next);
  };
  if (!current) return <div className="dock-notice" role="status">正在读取代码改动…</div>;
  if (current.error) return <div className="dock-notice" role="alert" style={{ overflowWrap: 'anywhere' }}>无法读取代码改动：{current.error} <button type="button" className="link-button" onClick={() => setRevision(value => value + 1)}>重新加载</button></div>;
  return <div className="diff-view" data-testid="diff-preview" role="region" tabIndex={0} aria-label={`${path} 的改动`} style={{ minWidth: 0, maxWidth: '100%' }}>
    {current.preview === undefined && !current.raw.trim() ? <p className="muted">这条记录没有差异正文。</p>
      : <LoadedDiff fileId={fileId} path={path} raw={current.raw} preview={current.preview} budget={current.budget} wrapLines={wrapLines} onToggleWrap={toggleWrapLines} />}
  </div>;
}

function DiffToolbar({ fileId, path, rawView, hasHtml, wrapLines, onToggleRaw, onToggleWrap, copyStatus, onCopy }: {
  fileId: string; path: string; rawView: boolean; hasHtml: boolean; wrapLines: boolean;
  onToggleRaw: () => void; onToggleWrap: () => void; copyStatus: string; onCopy: () => void;
}): React.ReactElement {
  return <div className="diff-preview-toolbar">
    {hasHtml ? <button type="button" className="link-button" aria-pressed={rawView} onClick={onToggleRaw}>{rawView ? '查看差异' : '查看原文'}</button> : null}
    <button type="button" className="link-button" data-testid="diff-copy-original" onClick={onCopy}>复制原始 patch</button>
    <a className="link-button" data-testid="diff-download-original" href={`/files/${encodeURIComponent(fileId)}`} download={`${path.split('/').at(-1) ?? 'changes'}.diff`}>下载原始 patch</a>
    <button type="button" className="link-button" data-testid="diff-wrap-toggle" aria-pressed={wrapLines} onClick={onToggleWrap}>{wrapLines ? '关闭自动换行' : '开启自动换行'}</button>
    {copyStatus !== '' ? <span className="muted" role="status">{copyStatus}</span> : null}
  </div>;
}

function LoadedDiff({ fileId, path, raw, preview, budget, wrapLines, onToggleWrap }: {
  fileId: string; path: string; raw: string; preview?: string; budget?: DiffBudget; wrapLines: boolean; onToggleWrap: () => void;
}): React.ReactElement {
  const [renderFull, setRenderFull] = useState(preview === undefined);
  const [result, setResult] = useState<{ html?: string; renderError?: string }>();
  const [rawView, setRawView] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const rendered = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!renderFull) return;
    let cancelled = false;
    setResult(undefined);
    void import('diff2html').then(diff => {
      if (cancelled) return;
      const files = diff.parse(diffForDisplay(raw, path));
      const hasChanges = files.some(file => file.blocks.some(block => block.lines.length > 0));
      const html = hasChanges ? diff.html(files, {
        drawFileList: false, matching: preview === undefined ? 'lines' : 'none', outputFormat: 'line-by-line',
        diffMaxLineLength: Number.MAX_SAFE_INTEGER, maxLineLengthHighlight: MAX_LINE_LENGTH, renderNothingWhenEmpty: false,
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
  const copyOriginal = async (): Promise<void> => {
    try {
      const copied = await copyText(raw);
      setCopyStatus(copied ? '已复制原始 patch' : '请手动复制原始 patch');
    } catch {
      setCopyStatus('无法访问剪贴板');
    }
  };
  const toolbar = (hasHtml: boolean): React.ReactElement => <DiffToolbar fileId={fileId} path={path} rawView={rawView} hasHtml={hasHtml} wrapLines={wrapLines} onToggleRaw={() => setRawView(value => !value)} onToggleWrap={onToggleWrap} copyStatus={copyStatus} onCopy={() => void copyOriginal()} />;
  if (!renderFull && preview !== undefined) return <>
    <p className="muted" role="status">差异较大，预览已截断。原文约 {raw.length.toLocaleString()} 个字符，{budgetReason(budget ?? inspectDiffBudget(raw))}。完整渲染可能需要较长时间。</p>
    <button type="button" className="link-button" onClick={() => setRenderFull(true)}>渲染完整差异</button>
    {toolbar(false)}
    <pre className={`diff-original ${wrapLines ? 'diff-original--wrap' : 'diff-original--nowrap'}`} data-testid="diff-original" tabIndex={0} aria-label="差异原文预览">{preview}</pre>
  </>;
  if (!result) return <p className="muted" role="status">正在渲染差异…</p>;
  return <>
    {result.html === undefined && result.renderError === undefined ? <p className="muted">此记录未提供标准差异格式，以下为原始内容。</p> : null}
    {result.renderError !== undefined ? <p className="muted" role="status">差异渲染失败，以下为原始内容：{result.renderError}</p> : null}
    {toolbar(result.html !== undefined)}
    {result.html !== undefined && !rawView ? <div ref={rendered} className={`diff-rendered ${wrapLines ? 'diff-rendered--wrap' : 'diff-rendered--nowrap'}`} data-testid="diff-rendered" dangerouslySetInnerHTML={{ __html: result.html }} /> : <pre className={`diff-original ${wrapLines ? 'diff-original--wrap' : 'diff-original--nowrap'}`} data-testid="diff-original" tabIndex={0} aria-label="差异原文">{raw}</pre>}
  </>;
}
