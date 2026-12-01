import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FilePreview } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { onFilePreview } from '../lib/file-preview.js';
import { Icon } from './Icon.js';
import { ImagePreview } from './ImagePreview.js';
import { Markdown } from './Markdown.js';
import { MermaidDiagram } from './MermaidDiagram.js';
import { HtmlPreview } from './HtmlPreview.js';

/** One reader for drafts, saved message attachments and the input file list. */
export function UploadedFilePreview(): React.ReactElement | null {
  const [fileId, setFileId] = useState<string>();
  useEffect(() => onFilePreview(setFileId), []);
  return fileId === undefined ? null : <PreviewDialog key={fileId} fileId={fileId} onClose={() => setFileId(undefined)} />;
}

function PreviewDialog({ fileId, onClose }: { fileId: string; onClose: () => void }): React.ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  // Native modal focus covers embedded previews too. Close before removing
  // the dialog so the browser can restore its original opening control.
  useLayoutEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => dialog?.close(); }, []);
  const [preview, setPreview] = useState<FilePreview>();
  const [error, setError] = useState(''), [revision, setRevision] = useState(0);
  const [view, setView] = useState<'preview' | 'source'>('preview'), [external, setExternal] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); setPreview(undefined); setError('');
    void api.filePreview(fileId, controller.signal).then(result => { if (!controller.signal.aborted) setPreview(result); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [fileId, revision]);
  const file = preview?.file, url = `/files/${encodeURIComponent(fileId)}`;
  const switchable = preview !== undefined && ['html', 'markdown', 'mermaid'].includes(preview.kind);
  return createPortal(<dialog ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="uploaded-preview-title" className="modal uploaded-file-preview" onCancel={event => { event.preventDefault(); onClose(); }} data-testid="uploaded-file-preview">
      <header className="uploaded-preview-head"><Icon name="fileText" size={18} /><h2 id="uploaded-preview-title" title={file?.name}>{file?.name ?? '文件预览'}</h2>
        <a className="btn small" href={url} download={file?.name ?? true}>下载原件</a>
        <button type="button" className="icon-btn" aria-label="关闭文件预览" onClick={onClose}><Icon name="x" size={18} /></button>
      </header>
      {switchable ? <div className="uploaded-preview-toolbar file-preview-tabs" aria-label="查看方式">
        <button type="button" className={`btn small ${view === 'preview' ? 'primary' : ''}`} aria-pressed={view === 'preview'} onClick={() => setView('preview')}>{preview?.kind === 'html' ? '页面' : '预览'}</button>
        <button type="button" className={`btn small ${view === 'source' ? 'primary' : ''}`} aria-pressed={view === 'source'} onClick={() => setView('source')}>源码</button>
      </div> : null}
      <div className="uploaded-preview-body">
        {error ? <p className="file-editor-error" role="alert">预览失败：{error} <button type="button" className="link-button" onClick={() => setRevision(value => value + 1)}>重试</button></p> : preview === undefined ? <p role="status">正在读取文件…</p> : <>
          {preview.truncated && (preview.kind !== 'html' || view === 'source') ? <p className="muted" role="status">文件超过 1 MiB，仅显示开头部分；下载原件可查看完整内容。</p> : null}
          {preview.kind === 'image' ? <ImagePreview src={`${url}?preview=image`} alt={file!.name} />
            : preview.kind === 'pdf' ? navigator.pdfViewerEnabled
              ? <iframe className="document-preview" tabIndex={0} title={file!.name} src={`${url}?preview=pdf`} />
              : <p className="muted">当前浏览器不支持 PDF 页内预览，请下载原件查看。</p>
            : preview.kind === 'html' && view === 'preview' ? <HtmlPreview fileId={fileId} path={file!.name} external={external} onExternal={setExternal} onEscape={onClose} />
            : preview.kind === 'markdown' && view === 'preview' ? <Markdown text={preview.content ?? ''} />
            : preview.kind === 'mermaid' && view === 'preview' ? <MermaidDiagram source={preview.content ?? ''} />
            : preview.kind === 'unsupported' ? <p className="muted">{preview.reason}</p>
            : preview.content === '' ? <p className="muted">文件为空</p>
            : <pre className="code-block" tabIndex={0}><code>{preview.content}</code></pre>}
        </>}
      </div>
  </dialog>, document.body);
}
