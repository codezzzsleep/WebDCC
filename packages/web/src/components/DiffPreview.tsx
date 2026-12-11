import { useEffect, useState } from 'react';
import 'diff2html/bundles/css/diff2html.min.css';

const WRAP_PREFERENCE = 'wdcc:diff-wrap';

/** Older native edits contain only @@ hunks. Add the known filename for the
 * renderer only; the stored patch remains the original native evidence. */
export function diffForDisplay(text: string, path: string): string {
  if (!/^@@(?: -\d|@)/m.test(text) || /^(?:diff --git |--- |\+\+\+ )/m.test(text)) return text;
  const name = path.replace(/[\r\n\t]/g, ' ');
  return `--- a/${name}\n+++ b/${name}\n${text}`;
}

export function DiffPreview({ fileId, path }: { fileId: string; path: string }): React.ReactElement {
  const [result, setResult] = useState<{ fileId: string; path: string; raw: string; html?: string; error?: string }>();
  const [rawView, setRawView] = useState(false);
  const [wrap, setWrap] = useState(() => {
    try { return localStorage.getItem(WRAP_PREFERENCE) !== 'false'; } catch { return true; }
  });
  const [copyResult, setCopyResult] = useState<{ fileId: string; path: string; message: string }>();
  const [revision, setRevision] = useState(0);
  const toggleWrap = (): void => {
    const next = !wrap;
    setWrap(next);
    try { localStorage.setItem(WRAP_PREFERENCE, String(next)); } catch { /* Still usable without persistent storage. */ }
  };
  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(`/files/${encodeURIComponent(fileId)}`, { credentials: 'same-origin' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const raw = await response.text();
        let html: string | undefined;
        try {
          const diff = await import('diff2html');
          const files = diff.parse(diffForDisplay(raw, path));
          if (files.some(file => file.blocks.some(block => block.lines.length > 0))) html = diff.html(files, { drawFileList: false, matching: 'lines', outputFormat: 'line-by-line' });
        } catch { /* Raw native text remains readable if parsing fails. */ }
        if (!cancelled) setResult({ fileId, path, raw, html });
      } catch (failure) {
        if (!cancelled) setResult({ fileId, path, raw: '', error: failure instanceof Error ? failure.message : String(failure) });
      }
    };
    setRawView(false); void load();
    return () => { cancelled = true; };
  }, [fileId, path, revision]);
  const current = result?.fileId === fileId && result.path === path ? result : undefined;
  if (!current) return <div className="dock-notice" role="status">正在读取代码改动…</div>;
  if (current.error) return <div className="dock-notice" role="alert">无法读取代码改动：{current.error} <button className="link-button" onClick={() => setRevision(value => value + 1)}>重新加载</button></div>;
  return <div className="diff-view" data-wrap={wrap} data-testid="diff-preview" aria-label={`${path} 的改动`}>
    {current.raw.trim() === '' ? <p className="muted">这条记录没有差异正文。</p> : <>
      <div className="diff-preview-toolbar">
        <button type="button" className="btn small" aria-pressed={wrap} title={wrap ? '关闭换行，横向滚动' : '开启软换行'} onClick={toggleWrap}>换行</button>
        {current.html ? <button type="button" className="link-button" onClick={() => setRawView(value => !value)}>{rawView ? '查看差异' : '查看原文'}</button> : null}
        <button type="button" className="link-button" onClick={() => {
          const copy = async (): Promise<void> => {
            try {
              await navigator.clipboard.writeText(current.raw);
              setCopyResult({ fileId, path, message: '已复制原文' });
            } catch {
              setCopyResult({ fileId, path, message: '复制失败，请查看原文后手动复制' });
            }
          };
          void copy();
        }}>复制原文</button>
        <a className="link-button" href={`/files/${encodeURIComponent(fileId)}`} download={`${path.split('/').at(-1) ?? 'changes'}.diff`}>下载原始 patch</a>
      </div>
      {copyResult?.fileId === fileId && copyResult.path === path ? <p className="muted" role="status">{copyResult.message}</p> : null}
      {!current.html ? <p className="muted">此记录未提供标准差异格式，以下为原始内容。</p> : null}
      {current.html && !rawView ? <div dangerouslySetInnerHTML={{ __html: current.html }} /> : <pre className="diff-original" data-testid="diff-original">{current.raw}</pre>}
    </>}
  </div>;
}
