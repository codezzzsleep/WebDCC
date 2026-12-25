import { useEffect, useRef, useState } from 'react';
import type { FsReadResponse } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { copyText } from '../lib/copy-text.js';
import { Markdown, MarkdownWorkspace } from './Markdown.js';
import { ImagePreview } from './ImagePreview.js';
import { imagePreviewUrl, isImageUrl } from '../lib/workspace-url.js';
import { HtmlPreview } from './HtmlPreview.js';
import { MermaidDiagram } from './MermaidDiagram.js';

interface Draft { version: string; baseContent: string; content: string; }
const drafts = new Map<string, Draft>();
const PREFIX = 'wdcc-file-draft:';
let unloadInstalled = false;
const normalise = (text: string): string => text.replace(/\r\n/g, '\n');
function hasDrafts(): boolean {
  if (drafts.size > 0) return true;
  try { for (let i = 0; i < sessionStorage.length; i += 1) if (sessionStorage.key(i)?.startsWith(PREFIX)) return true; } catch { /* memory is still available */ }
  return false;
}
function putDraft(key: string, value: Draft | null): void {
  if (value === null) drafts.delete(key); else drafts.set(key, value);
  try { if (value === null) sessionStorage.removeItem(PREFIX + key); else sessionStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* keep the in-memory buffer */ }
  if (!unloadInstalled && typeof window !== 'undefined') {
    unloadInstalled = true;
    window.addEventListener('beforeunload', event => { if (hasDrafts()) { event.preventDefault(); event.returnValue = ''; } });
  }
}
export function hasUnsavedFileDrafts(): boolean { return hasDrafts(); }
export function confirmFileEditorLeave(workspaceId: string, path?: string): boolean {
  const draft = path === undefined ? undefined : getDraft(`${workspaceId}:${path}`);
  if (draft === undefined || draft.content === normalise(draft.baseContent)) return true;
  return window.confirm('此文件有未保存的编辑，草稿已暂存。离开后仍可重新打开文件恢复草稿，继续吗？');
}
function getDraft(key: string): Draft | undefined {
  const cached = drafts.get(key);
  if (cached !== undefined) return cached;
  try {
    const text = sessionStorage.getItem(PREFIX + key);
    if (text === null) return undefined;
    const value = JSON.parse(text) as Draft;
    if (typeof value.version === 'string' && typeof value.baseContent === 'string' && typeof value.content === 'string') { drafts.set(key, value); return value; }
  } catch { /* damaged browser cache is ignored */ }
  return undefined;
}
// Drafts survive dock/page navigation, so the guard belongs to the application
// lifetime rather than only to the currently mounted textarea.
if (typeof window !== 'undefined') {
  unloadInstalled = true;
  window.addEventListener('beforeunload', event => { if (hasDrafts()) { event.preventDefault(); event.returnValue = ''; } });
}

export function FileCopyButton({ kind, text }: { kind: 'path' | 'content'; text: string }): React.ReactElement {
  const path = kind === 'path';
  const subject = path ? '当前路径' : '文件内容';
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');
  const request = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setStatus('idle');
    return () => { request.current += 1; };
  }, [text]);
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = setTimeout(() => setStatus('idle'), 1400);
    return () => clearTimeout(timer);
  }, [status]);
  const copy = async (): Promise<void> => {
    const run = ++request.current;
    setStatus('copying');
    try {
      const copied = await copyText(text);
      if (run === request.current) setStatus(copied ? 'copied' : 'manual');
    } catch {
      if (run === request.current) setStatus('manual');
    }
  };
  const dismiss = (): void => { setStatus('idle'); trigger.current?.focus(); };
  return <>
    <button ref={trigger} type="button" className={path ? 'btn small files-breadcrumb-copy' : 'btn small'}
      aria-label={path ? '复制当前路径' : undefined} disabled={status === 'copying'} onClick={() => void copy()}>
      {status === 'copied' ? (path ? '已复制路径' : '已复制') : (path ? '复制路径' : '复制内容')}
    </button>
    {status === 'manual' ? <div className="file-copy-fallback">
      <span role="alert">自动复制失败，请手动复制下方的{subject}。</span>
      <button type="button" className="link-button" onClick={dismiss}>关闭</button>
      <textarea className="text-input" aria-label={`手动复制${subject}`} readOnly autoFocus rows={path ? 2 : 5}
        value={text} onFocus={event => event.currentTarget.select()} onKeyDown={event => { if (event.key === 'Escape') dismiss(); }} />
    </div> : null}
  </>;
}

export function FileEditor({ workspaceId, initial }: { workspaceId: string; initial: FsReadResponse }): React.ReactElement {
  const key = `${workspaceId}:${initial.path}`;
  const cached = getDraft(key);
  const [file, setFile] = useState<FsReadResponse>(() => cached === undefined ? initial : { ...initial, version: cached.version, content: cached.baseContent });
  const [text, setText] = useState(() => cached?.content ?? normalise(initial.content));
  const [editing, setEditing] = useState(cached !== undefined);
  const [view, setView] = useState<'preview' | 'source'>(cached === undefined ? 'preview' : 'source');
  const [previewExternal, setPreviewExternal] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const operation = useRef(0);
  const editGeneration = useRef(0);
  const [error, setError] = useState<string | null>(() => cached !== undefined && cached.version !== initial.version ? '磁盘文件已更新，保留了你的未保存编辑。' : null);
  const [saved, setSaved] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text); textRef.current = text;
  const fileRef = useRef(file); fileRef.current = file;
  const section = useRef<HTMLElement>(null);
  const dirty = text !== normalise(file.content);
  const image = isImageUrl(file.path);
  const html = /\.html?$/i.test(file.path);
  const pdf = /\.pdf$/i.test(file.path);
  const markdown = /\.(md|markdown)$/i.test(file.path);
  const diagram = /\.(mmd|mermaid)$/i.test(file.path);
  const switchable = html || markdown || diagram;
  const binary = file.readOnlyReason?.startsWith('二进制') === true;
  const hasTextContent = !binary && !pdf;

  useEffect(() => {
    if (initial.version === fileRef.current.version) return;
    if (textRef.current !== normalise(fileRef.current.content)) { setError('磁盘文件已更新，保留了你的未保存编辑。'); return; }
    setFile(initial); setText(normalise(initial.content)); textRef.current = normalise(initial.content);
  }, [initial]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (section.current?.contains(event.target as Node) && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && textRef.current !== normalise(fileRef.current.content)) {
        event.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => { operation.current += 1; window.removeEventListener('keydown', onKeyDown); };
  }, []);

  const update = (value: string): void => {
    editGeneration.current += 1;
    setText(value); textRef.current = value; setSaved(false);
    const base = fileRef.current;
    putDraft(key, value === normalise(base.content) || base.version === undefined ? null : { version: base.version, baseContent: base.content, content: value });
  };
  const save = async (): Promise<void> => {
    if (savingRef.current || !fileRef.current.editable || fileRef.current.version === undefined || textRef.current === normalise(fileRef.current.content)) return;
    const sent = textRef.current; const base = fileRef.current;
    if (base.version === undefined) return;
    const run = ++operation.current;
    savingRef.current = true; setSaving(true); setError(null); setSaved(false);
    try {
      const result = await api.saveWorkspaceFile(workspaceId, { path: base.path, content: sent, version: base.version });
      if (typeof result.version !== 'string' || typeof result.content !== 'string') throw new Error('保存响应缺少文件版本');
      if (run !== operation.current) return;
      const latest = getDraft(key)?.content ?? textRef.current;
      const remaining = latest === sent ? normalise(result.content) : latest;
      putDraft(key, remaining === normalise(result.content) ? null : { version: result.version, baseContent: result.content, content: remaining });
      setFile(result); fileRef.current = result; setText(remaining); textRef.current = remaining; setSaved(true);
    } catch (cause) {
      if (run === operation.current) setError((cause as { status?: number }).status === 409 ? '文件已被外部修改，保留了你的编辑内容。请重新加载后再保存。' : `保存失败：${cause instanceof Error ? cause.message.replace(/^\d+ /, '') : String(cause)}`);
    } finally { if (run === operation.current) { savingRef.current = false; setSaving(false); } }
  };
  const reload = async (leaveEditing = false): Promise<void> => {
    if (dirty && !window.confirm('重新加载将放弃这份未保存的编辑，继续吗？')) return;
    const run = ++operation.current;
    const generation = editGeneration.current;
    try {
      const result = await api.fs(workspaceId, file.path);
      if (!('content' in result)) throw new Error('路径已变成目录');
      if (run !== operation.current) return;
      if (generation !== editGeneration.current) {
        setError('重新加载期间有新的编辑，已保留当前内容。');
        return;
      }
      putDraft(key, null); setFile(result); fileRef.current = result; setText(normalise(result.content)); textRef.current = normalise(result.content); setError(null); setSaved(false);
      if (leaveEditing) setEditing(false);
    } catch (cause) { if (run === operation.current) setError(`读取失败：${cause instanceof Error ? cause.message.replace(/^\d+ /, '') : String(cause)}`); }
  };
  const indent = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') { event.currentTarget.blur(); return; }
    if (event.key !== 'Tab' || !file.editable) return;
    event.preventDefault();
    const element = event.currentTarget;
    const source = textRef.current;
    const selectionStart = element.selectionStart;
    const selectionEnd = element.selectionEnd;
    if (!event.shiftKey && selectionStart === selectionEnd) {
      const next = `${source.slice(0, selectionStart)}  ${source.slice(selectionEnd)}`;
      update(next);
      requestAnimationFrame(() => { if (textarea.current === element) element.setSelectionRange(selectionStart + 2, selectionStart + 2); });
      return;
    }
    const firstLine = source.slice(0, selectionStart).lastIndexOf('\n') + 1;
    const lineStarts: number[] = [firstLine];
    // The selection end is exclusive, so a trailing newline leaves the following line alone.
    for (let newline = source.indexOf('\n', firstLine); newline >= 0 && newline + 1 < selectionEnd; newline = source.indexOf('\n', newline + 1)) {
      lineStarts.push(newline + 1);
    }
    const edits = lineStarts.map(start => {
      const remove = event.shiftKey ? Math.min(2, source.slice(start).match(/^ */)?.[0].length ?? 0) : 0;
      return { start, remove, add: event.shiftKey ? '' : '  ' };
    });
    let next = source;
    for (const edit of [...edits].reverse()) next = `${next.slice(0, edit.start)}${edit.add}${next.slice(edit.start + edit.remove)}`;
    const mapOffset = (offset: number): number => Math.max(0, offset + edits.reduce((delta, edit) =>
      edit.start < offset ? delta + edit.add.length - Math.min(edit.remove, offset - edit.start) : delta, 0));
    const nextStart = mapOffset(selectionStart);
    const nextEnd = mapOffset(selectionEnd);
    update(next);
    requestAnimationFrame(() => { if (textarea.current === element) element.setSelectionRange(nextStart, nextEnd); });
  };

  return (
    <section ref={section} className="file-preview" data-testid="file-preview">
      <div className="file-editor-head">
        <span className="file-editor-name">{file.path}</span>{dirty ? <span className="file-editor-dirty-dot" aria-label="有未保存更改" role="img" /> : null}
        {dirty ? <span className="muted" role="status">未保存 · 草稿已暂存</span> : saved ? <span className="muted" role="status">已保存</span> : null}
        <span className="spacer" />
        {hasTextContent ? <FileCopyButton kind="content" text={text} /> : null}
        <a className="btn small" href={api.rawUrl(workspaceId, file.path)} download={file.path.split(/[\\/]/).at(-1)} title={dirty ? '下载磁盘中已保存的原文件' : undefined}>下载</a>
        {switchable ? <div className="file-preview-tabs" aria-label="查看方式"><button type="button" className={`btn small ${view === 'preview' ? 'primary' : ''}`} aria-pressed={view === 'preview'} onClick={() => setView('preview')}>{html ? '页面' : '预览'}</button><button type="button" className={`btn small ${view === 'source' ? 'primary' : ''}`} aria-pressed={view === 'source'} onClick={() => setView('source')}>源码</button></div> : null}
        {image ? <a href={api.rawUrl(workspaceId, file.path)} target="_blank" rel="noreferrer">打开原图</a> : binary ? null : !editing ? <button type="button" className="btn small" disabled={!file.editable} onClick={() => { setEditing(true); setView('source'); }}>编辑</button> : <>
          <button type="button" className="btn primary small" title={dirty ? '保存 (Ctrl+S / ⌘S)' : undefined} aria-label={dirty ? '保存，Ctrl+S 或 ⌘S' : '保存'} disabled={saving || !dirty || !file.editable} onClick={() => void save()}>{saving ? '保存中…' : dirty ? '保存 · Ctrl+S' : '保存'}</button>
          <button type="button" className="btn small" disabled={saving} onClick={() => void reload(true)}>取消编辑</button>
        </>}
      </div>
      {error !== null ? <div className="file-editor-error" role="alert">{error} <button type="button" className="link-button" disabled={saving} onClick={() => void reload()}>重新加载</button></div> : null}
      {file.readOnlyReason !== undefined && !image && !pdf && (!html || view === 'source') ? <p className="muted">{file.readOnlyReason}</p> : null}
      {image ? <ImagePreview src={imagePreviewUrl(api.rawUrl(workspaceId, file.path))} alt={file.path} />
        : pdf ? <iframe className="document-preview" title={file.path} src={`${api.rawUrl(workspaceId, file.path)}&preview=pdf`} />
        : html && view === 'preview' ? <HtmlPreview workspaceId={workspaceId} path={file.path} version={file.version} content={dirty ? text : undefined} external={previewExternal} onExternal={setPreviewExternal} />
        : binary ? <p className="muted">此文件不支持页内预览，可直接下载。</p>
        : diagram && view === 'preview' ? <MermaidDiagram source={text} />
        : markdown && view === 'preview' ? <MarkdownWorkspace.Provider value={workspaceId}><Markdown text={text} /></MarkdownWorkspace.Provider>
        : editing ? <textarea ref={textarea} className="text-input file-editor-input" aria-label={`编辑 ${file.path}`} value={text} spellCheck={false} wrap="off" readOnly={!file.editable} onChange={event => update(event.target.value)} onKeyDown={indent} />
        : file.content === '' ? <p className="muted">文件为空</p> : <pre className="code-block" tabIndex={0}><code>{file.content}</code></pre>}
      {hasTextContent ? <div className="file-editor-footer muted"><span>{text.split('\n').length} 行 · {text.length} 字符</span><span>Tab 缩进 · Esc 退出焦点 · Ctrl+S 保存</span></div> : null}
    </section>
  );
}
