import { useEffect, useState } from 'react';
import 'diff2html/bundles/css/diff2html.min.css';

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
  const [revision, setRevision] = useState(0);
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
  return <div className="diff-view" data-testid="diff-preview" aria-label={`${path} 的改动`}>
    {current.raw.trim() === '' ? <p className="muted">这条记录没有差异正文。</p> : <>
      {current.html ? <div className="diff-preview-toolbar"><button type="button" className="link-button" onClick={() => setRawView(value => !value)}>{rawView ? '查看差异' : '查看原文'}</button></div>
        : <p className="muted">此记录未提供标准差异格式，以下为原始内容。</p>}
      {current.html && !rawView ? <div dangerouslySetInnerHTML={{ __html: current.html }} /> : <pre className="diff-original" data-testid="diff-original">{current.raw}</pre>}
    </>}
  </div>;
}
