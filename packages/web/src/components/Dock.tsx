import { useEffect, useRef, useState } from 'react';
import type { FsListResponse, FsReadResponse } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { copyText } from '../lib/copy-text.js';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { agentText } from '../lib/agents.js';
import { AgentMark } from './AgentMark.js';
import { Icon } from './Icon.js';
import { Timeline } from './Timeline.js';
import { confirmFileEditorLeave, hasUnsavedFileDrafts, FileEditor } from './FileEditor.js';
import { DiffPreview } from './DiffPreview.js';
import { ArtifactFormPanel } from './ArtifactFormPanel.js';
import { ArtifactGuide } from './ArtifactGuide.js';
import { DeliveredFile } from './DeliveredFile.js';

export type DockState =
  | { kind: 'session'; sessionId: string }
  | { kind: 'diff'; fileId: string; path: string; sessionId: string }
  | { kind: 'artifact'; sessionId: string; workspaceId?: string; seq: number; offset: number }
  | { kind: 'artifact-guide' }
  | { kind: 'files'; workspaceId: string; path?: string; sourceSeq?: number };

interface DockProps {
  state: DockState;
  mainSessionId: string;
  onClose: () => void;
  onPromote: (sessionId: string) => void;
  onHandoff: (text: string) => void;
  onLocate?: (seq: number) => void;
}

/** 右侧停靠区：并排对照另一个会话，或查看 diff、工作区文件。手机上全屏打开 */
export function Dock({ state, mainSessionId, onClose, onPromote, onHandoff, onLocate }: DockProps): React.ReactElement {
  useStoreVersion();
  const session = state.kind === 'session' ? store.getSession(state.sessionId) : undefined;
  const sameAsMain = state.kind === 'session' && state.sessionId === mainSessionId;
  const sessionToLoad = state.kind === 'session' ? state.sessionId : undefined;
  const close = (): void => {
    if (hasUnsavedFileDrafts() && !window.confirm('停靠区中有未保存的文件草稿。关闭后草稿仍会保留，可重新打开文件恢复。继续吗？')) return;
    onClose();
  };

  useEffect(() => {
    if (sessionToLoad !== undefined) void store.ensureSession(sessionToLoad);
  }, [sessionToLoad]);

  return (
    <aside className={`dock ${state.kind === 'session' ? 'dock-session' : 'dock-artifact'}`} data-testid="dock" aria-label="停靠区">
      <div className="dock-head">
        <button type="button" className="icon-btn dock-back" data-testid="dock-back" aria-label="返回主栏" onClick={close}>
          <Icon name="arrowLeft" size={18} />
        </button>
        {state.kind === 'session' ? (
          <>
            <AgentMark agent={session?.agent ?? ''} />
            <span className="title">{session?.title ?? '会话'}</span>
            <span className="sub">{agentText(session?.agent ?? '').name}</span>
          </>
        ) : state.kind === 'diff' ? (
          <>
            <Icon name="fileCode" />
            <span className="title">{state.path}</span>
            <span className="sub">改动</span>
          </>
        ) : state.kind === 'artifact' || state.kind === 'artifact-guide' ? <><Icon name="fileText" /><span className="title">{state.kind === 'artifact' ? 'Artifact' : '交付指南'}</span></> : (
          <>
            <Icon name="folder" />
            <span className="title">工作区文件</span>
          </>
        )}
        <span className="spacer" />
        {state.kind === 'session' && !sameAsMain ? (
          <button type="button" className="btn small" onClick={() => onPromote(state.sessionId)}>
            移到主栏
          </button>
        ) : null}
        <button type="button" className="icon-btn" onClick={close} aria-label="关闭停靠区" title="关闭" data-testid="dock-close">
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="dock-body">
        {sameAsMain ? (
          <div className="dock-notice" data-testid="dock-same-session">
            已经在主栏里了
          </div>
        ) : null}
        {state.kind === 'session' && !sameAsMain ? <Timeline key={state.sessionId} sessionId={state.sessionId} onOpenDiff={() => undefined} onHandoff={onHandoff} compact /> : null}
        {state.kind === 'diff' ? <DiffPreview fileId={state.fileId} path={state.path} /> : null}
        {state.kind === 'artifact' ? <ArtifactFormPanel key={`${state.sessionId}:${state.seq}:${state.offset}`} {...state} onHandoff={onHandoff} /> : null}
        {state.kind === 'artifact-guide' ? <ArtifactGuide onHandoff={onHandoff} /> : null}
        {state.kind === 'files' ? state.sourceSeq !== undefined && state.path !== undefined
          ? <DeliveredFile key={`${mainSessionId}:${state.sourceSeq}:${state.path}`} sessionId={mainSessionId} workspaceId={state.workspaceId} seq={state.sourceSeq} path={state.path} onHandoff={onHandoff} />
          : <FilesView key={`${state.workspaceId}:${state.path ?? ''}`} workspaceId={state.workspaceId} initialFile={state.path} /> : null}
      </div>
      {(state.kind === 'artifact' || state.kind === 'files' && state.sourceSeq !== undefined) && onLocate ? <footer className="artifact-source"><span>来源：本会话交付消息</span><button type="button" className="btn small" onClick={() => onLocate(state.kind === 'artifact' ? state.seq : state.sourceSeq!)}><Icon name="target" size={14} />定位原消息</button></footer> : null}
      {state.kind === 'session' && !sameAsMain ? <div className="dock-foot">并排只是对照着看；要给它发消息，就"移到主栏"。</div> : null}
    </aside>
  );
}

function FilesView({ workspaceId, initialFile }: { workspaceId: string; initialFile?: string }): React.ReactElement {
  const [location, setLocation] = useState({ workspaceId, path: '' });
  const path = location.workspaceId === workspaceId ? location.path : '';
  const [linkedFile, setLinkedFile] = useState(initialFile);
  const [listing, setListing] = useState<FsListResponse | FsReadResponse | null>(null);
  const [preview, setPreview] = useState<{ workspaceId: string; file: FsReadResponse } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');
  const [pathCopied, setPathCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { setFilter(''); }, [workspaceId, path]);
  useEffect(() => () => { if (copyTimer.current !== null) clearTimeout(copyTimer.current); }, []);
  const setPath = (next: string): void => {
    if (preview !== null && !confirmFileEditorLeave(workspaceId, preview.file.path)) return;
    generation.current += 1;
    setListing(null); setPreview(null); setPreviewError(null); setLinkedFile(undefined); setLocation({ workspaceId, path: next });
  };
  const generation = useRef(0);
  const currentWorkspace = useRef(workspaceId); currentWorkspace.current = workspaceId;
  const [creating, setCreating] = useState<'file' | 'dir' | null>(null);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingEntry, setCreatingEntry] = useState(false);
  const creatingEntryRef = useRef(false);
  const entries = listing !== null && 'entries' in listing ? listing.entries : [];
  const filteredEntries = filter.trim() === '' ? entries : entries.filter(entry => entry.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const currentPath = preview?.file.path ?? linkedFile ?? path;
  const copyPath = async (): Promise<void> => {
    if (!await copyText(currentPath || '.')) return;
    setPathCopied(true);
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => { setPathCopied(false); copyTimer.current = null; }, 1400);
  };
  useEffect(() => {
    const epoch = ++generation.current;
    setLoading(true); setPreviewError(null);
    if (workspaceId === '') {
      setListing(null); setLoading(false);
      return;
    }
    void api
      .fs(workspaceId, linkedFile ?? path)
      .then((result) => {
        if (generation.current !== epoch) return;
        setListing(result);
        setPreview('content' in result ? { workspaceId, file: result } : null);
        setPreviewError(null);
        setLoading(false);
      })
      .catch(cause => { if (generation.current === epoch) { setListing(null); setPreview(null); setPreviewError(cause instanceof Error ? cause.message : String(cause)); setLoading(false); } });
    return () => { if (generation.current === epoch) generation.current += 1; };
  }, [workspaceId, path, linkedFile]);
  return (
    <div className="files-view">
      <div className="crumbs">
        <button type="button" className="link-button" onClick={() => setPath('')}>
          工作区
        </button>
        {path
          .split('/')
          .filter(Boolean)
          .map((part, index, all) => (
            <span key={index}>
              /{' '}
              <button type="button" className="link-button" onClick={() => setPath(all.slice(0, index + 1).join('/'))}>
                {part}
              </button>
            </span>
          ))}
        {preview !== null || linkedFile !== undefined ? <span> / {currentPath.split('/').at(-1)}</span> : null}
        <button type="button" className="btn small files-breadcrumb-copy" aria-label="复制当前路径" onClick={() => void copyPath()}>{pathCopied ? '已复制路径' : '复制路径'}</button>
      </div>
      {linkedFile === undefined ? <div className="row-actions" style={{ marginBottom: 10 }}>
        <button type="button" className="btn small" onClick={() => { setCreating('file'); setNewName(''); setCreateError(null); }}>
          新建文件
        </button>
        <button type="button" className="btn small" onClick={() => { setCreating('dir'); setNewName(''); setCreateError(null); }}>
          新建文件夹
        </button>
      </div> : null}
      {previewError === null ? null : <p className="status-failed" role="alert">{previewError}</p>}
      {loading ? <p role="status">正在读取工作区…</p> : null}
      {creating !== null ? (
        <form
          className="row-actions"
          onSubmit={(event) => {
            event.preventDefault();
            const name = newName.trim();
            if (name === '' || creatingEntryRef.current) return;
            setCreateError(null);
            creatingEntryRef.current = true; setCreatingEntry(true);
            const request = ++generation.current;
            void api.createWorkspaceEntry(workspaceId, { path: path === '' ? name : `${path}/${name}`, kind: creating })
              .then(() => {
                if (request !== generation.current) return;
                setCreating(null); setNewName(''); setLoading(true);
                void api.fs(workspaceId, path).then(result => {
                  if (request === generation.current) { setListing(result); setPreview('content' in result ? { workspaceId, file: result } : null); setLoading(false); }
                }).catch((cause: unknown) => {
                  if (request === generation.current) { setPreviewError(cause instanceof Error ? cause.message : String(cause)); setLoading(false); }
                });
              })
              .catch((cause: unknown) => { if (request === generation.current) setCreateError(cause instanceof Error ? cause.message : String(cause)); })
              .finally(() => { creatingEntryRef.current = false; setCreatingEntry(false); });
          }}
        >
          <input className="text-input" autoFocus value={newName} placeholder={creating === 'file' ? '文件名，例如 notes.md' : '文件夹名'} onChange={(event) => setNewName(event.target.value)} />
          <button type="submit" className="btn primary" disabled={creatingEntry}>{creatingEntry ? '创建中…' : '创建'}</button>
          <button type="button" className="btn" disabled={creatingEntry} onClick={() => setCreating(null)}>取消</button>
          {createError !== null ? <span className="status-failed">{createError}</span> : null}
        </form>
      ) : null}
      {listing !== null && 'entries' in listing ? (
        <>
        {entries.length > 6 ? <div className="files-filter-bar"><input className="text-input" type="search" aria-label="筛选当前目录文件" placeholder="筛选文件名…" value={filter} onChange={event => setFilter(event.target.value)} onKeyDown={event => { if (event.key === 'Escape' && filter !== '') { event.preventDefault(); setFilter(''); } }} /></div> : null}
        <ul className="file-list">
          {filteredEntries.map((entry) => (
            <li key={entry.path}>
              <button
                type="button"
                onClick={() => {
                  if (entry.type === 'dir') setPath(entry.path);
                  else {
                    if (preview !== null && !confirmFileEditorLeave(workspaceId, preview.file.path)) return;
                    setPreview(null); setPreviewError(null); setLoading(true);
                    const epoch = ++generation.current;
                    void api
                      .fs(workspaceId, entry.path)
                      .then((result) => { if (generation.current === epoch && currentWorkspace.current === workspaceId) { if ('content' in result) setPreview({ workspaceId, file: result }); else setListing(result); setPreviewError(null); setLoading(false); } })
                      .catch(cause => { if (generation.current === epoch) { setPreview(null); setPreviewError(cause instanceof Error ? cause.message : String(cause)); setLoading(false); } });
                  }
                }}
              >
                <Icon name={entry.type === 'dir' ? 'folder' : 'fileText'} />
                {entry.name}
              </button>
            </li>
          ))}
        </ul>
        {!loading && filter.trim() !== '' && filteredEntries.length === 0 ? <p className="muted" role="status">没有匹配的文件。</p> : null}
        </>
      ) : null}
      {!loading && previewError === null && listing !== null && 'entries' in listing && listing.entries.length === 0 ? <p className="muted">此文件夹为空。</p> : null}
      {preview !== null && preview.workspaceId === workspaceId ? <FileEditor key={`${workspaceId}:${preview.file.path}`} workspaceId={workspaceId} initial={preview.file} /> : null}
    </div>
  );
}
