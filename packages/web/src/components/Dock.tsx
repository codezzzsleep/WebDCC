import { useCallback, useEffect, useRef, useState } from 'react';
import type { FsListResponse, FsReadResponse } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { agentText } from '../lib/agents.js';
import { AgentMark } from './AgentMark.js';
import { Icon } from './Icon.js';
import { Timeline } from './Timeline.js';
import { FileEditor } from './FileEditor.js';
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

type DockDisplayMode = 'docked' | 'wide' | 'fullscreen';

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
  const [displayMode, setDisplayMode] = useState<DockDisplayMode>('docked');
  const displayMenu = useRef<HTMLDetailsElement>(null);
  const displayTrigger = useRef<HTMLElement>(null);
  const hasDisplayModes = state.kind === 'files' || state.kind === 'artifact';
  const fileToolbarActive = state.kind === 'files' && state.sourceSeq !== undefined && state.path !== undefined;
  const exitDisplayMode = useCallback((): void => {
    setDisplayMode('docked');
    requestAnimationFrame(() => displayTrigger.current?.focus());
  }, []);
  useEffect(() => {
    if (displayMode === 'docked') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      exitDisplayMode();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [displayMode, exitDisplayMode]);
  const backButton = <button type="button" className="icon-btn dock-back" data-testid="dock-back" aria-label={displayMode === 'docked' ? '返回主栏' : '返回停靠显示'} onClick={hasDisplayModes && displayMode !== 'docked' ? exitDisplayMode : onClose}>
    <Icon name="arrowLeft" size={18} />
  </button>;
  const displayButton = hasDisplayModes ? <details className="dock-display-menu" ref={displayMenu}>
    <summary ref={displayTrigger} className="btn small" aria-label="显示方式" title="显示方式"><Icon name="columns" size={15} /><span>显示</span></summary>
    <div className="dock-display-options" aria-label="Artifact 显示方式">
      <button type="button" aria-pressed={displayMode === 'docked'} data-testid="dock-mode-docked" onClick={() => { setDisplayMode('docked'); if (displayMenu.current) displayMenu.current.open = false; }}>停靠</button>
      <button type="button" aria-pressed={displayMode === 'wide'} data-testid="dock-mode-wide" onClick={() => { setDisplayMode('wide'); if (displayMenu.current) displayMenu.current.open = false; }}>全宽</button>
      <button type="button" aria-pressed={displayMode === 'fullscreen'} data-testid="dock-mode-fullscreen" onClick={() => { setDisplayMode('fullscreen'); if (displayMenu.current) displayMenu.current.open = false; }}>全屏</button>
    </div>
  </details> : null;
  const closeButton = <button type="button" className="icon-btn" onClick={hasDisplayModes && displayMode !== 'docked' ? exitDisplayMode : onClose} aria-label={displayMode === 'docked' ? '关闭停靠区' : '退出扩展显示'} title={displayMode === 'docked' ? '关闭' : '退出扩展显示'} data-testid="dock-close">
    <Icon name="x" size={16} />
  </button>;
  const session = state.kind === 'session' ? store.getSession(state.sessionId) : undefined;
  const sameAsMain = state.kind === 'session' && state.sessionId === mainSessionId;

  useEffect(() => {
    if (state.kind === 'session') void store.ensureSession(state.sessionId);
  }, [state]);

  return (
    <aside className={`dock ${state.kind === 'session' ? 'dock-session' : 'dock-artifact'} ${hasDisplayModes ? `dock-mode-${displayMode}` : ''} ${fileToolbarActive ? 'dock-with-file-toolbar' : ''}`} data-testid="dock" data-display-mode={hasDisplayModes ? displayMode : undefined} aria-label="停靠区">
      <div className="dock-head">
        {fileToolbarActive ? null : backButton}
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
        {fileToolbarActive ? null : displayButton}
        {fileToolbarActive ? null : closeButton}
      </div>
      <div className="dock-body">
        {sameAsMain ? (
          <div className="dock-notice" data-testid="dock-same-session">
            已经在主栏里了
          </div>
        ) : null}
        {state.kind === 'session' && !sameAsMain ? <Timeline sessionId={state.sessionId} onOpenDiff={() => undefined} onHandoff={onHandoff} compact /> : null}
        {state.kind === 'diff' ? <DiffPreview fileId={state.fileId} path={state.path} /> : null}
        {state.kind === 'artifact' ? <ArtifactFormPanel key={`${state.sessionId}:${state.seq}:${state.offset}`} {...state} onHandoff={onHandoff} /> : null}
        {state.kind === 'artifact-guide' ? <ArtifactGuide onHandoff={onHandoff} /> : null}
        {state.kind === 'files' ? state.sourceSeq !== undefined && state.path !== undefined
          ? <DeliveredFile key={`${mainSessionId}:${state.sourceSeq}:${state.path}`} sessionId={mainSessionId} workspaceId={state.workspaceId} seq={state.sourceSeq} path={state.path} onHandoff={onHandoff} onExitDisplay={exitDisplayMode} toolbarStart={backButton} toolbarEnd={<>{displayButton}{closeButton}</>} />
          : <FilesView key={`${state.workspaceId}:${state.path ?? ''}`} workspaceId={state.workspaceId} initialFile={state.path} onExitDisplay={exitDisplayMode} /> : null}
      </div>
      {(state.kind === 'artifact' || state.kind === 'files' && state.sourceSeq !== undefined) && onLocate ? <footer className="artifact-source"><span>来源：本会话交付消息</span><button type="button" className="btn small" onClick={() => onLocate(state.kind === 'artifact' ? state.seq : state.sourceSeq!)}><Icon name="target" size={14} />定位原消息</button></footer> : null}
      {state.kind === 'session' && !sameAsMain ? <div className="dock-foot">并排只是对照着看；要给它发消息，就"移到主栏"。</div> : null}
    </aside>
  );
}

function FilesView({ workspaceId, initialFile, onExitDisplay }: { workspaceId: string; initialFile?: string; onExitDisplay: () => void }): React.ReactElement {
  const [location, setLocation] = useState({ workspaceId, path: '' });
  const path = location.workspaceId === workspaceId ? location.path : '';
  const [linkedFile, setLinkedFile] = useState(initialFile);
  const setPath = (next: string): void => { setLinkedFile(undefined); setLocation({ workspaceId, path: next }); };
  const [listing, setListing] = useState<FsListResponse | FsReadResponse | null>(null);
  const [preview, setPreview] = useState<{ workspaceId: string; file: FsReadResponse } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const generation = useRef(0);
  const currentWorkspace = useRef(workspaceId); currentWorkspace.current = workspaceId;
  const [creating, setCreating] = useState<'file' | 'dir' | null>(null);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  useEffect(() => {
    const epoch = ++generation.current;
    if (workspaceId === '') {
      setListing(null);
      return;
    }
    void api
      .fs(workspaceId, linkedFile ?? path)
      .then((result) => {
        if (generation.current !== epoch) return;
        setListing(result);
        setPreview('content' in result ? { workspaceId, file: result } : null);
        setPreviewError(null);
      })
      .catch(cause => { if (generation.current === epoch) { setListing(null); setPreview(null); setPreviewError(cause instanceof Error ? cause.message : String(cause)); } });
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
      {creating !== null ? (
        <form
          className="row-actions"
          onSubmit={(event) => {
            event.preventDefault();
            const name = newName.trim();
            if (name === '') return;
            setCreateError(null);
            void api.createWorkspaceEntry(workspaceId, { path: path === '' ? name : `${path}/${name}`, kind: creating })
              .then(() => { setCreating(null); setNewName(''); return api.fs(workspaceId, path); })
              .then(setListing)
              .catch((cause: unknown) => setCreateError(cause instanceof Error ? cause.message : String(cause)));
          }}
        >
          <input className="text-input" autoFocus value={newName} placeholder={creating === 'file' ? '文件名，例如 notes.md' : '文件夹名'} onChange={(event) => setNewName(event.target.value)} />
          <button type="submit" className="btn primary">创建</button>
          <button type="button" className="btn" onClick={() => setCreating(null)}>取消</button>
          {createError !== null ? <span className="status-failed">{createError}</span> : null}
        </form>
      ) : null}
      {listing !== null && 'entries' in listing ? (
        <ul className="file-list">
          {listing.entries.map((entry) => (
            <li key={entry.path}>
              <button
                type="button"
                onClick={() => {
                  if (entry.type === 'dir') setPath(entry.path);
                  else {
                    const epoch = ++generation.current;
                    void api
                      .fs(workspaceId, entry.path)
                      .then((result) => { if (generation.current === epoch && currentWorkspace.current === workspaceId && 'content' in result) { setPreview({ workspaceId, file: result }); setPreviewError(null); } })
                      .catch(cause => { if (generation.current === epoch) { setPreview(null); setPreviewError(cause instanceof Error ? cause.message : String(cause)); } });
                  }
                }}
              >
                <Icon name={entry.type === 'dir' ? 'folder' : 'fileText'} />
                {entry.name}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {preview !== null && preview.workspaceId === workspaceId ? <FileEditor key={`${workspaceId}:${preview.file.path}`} workspaceId={workspaceId} initial={preview.file} onExitDisplay={onExitDisplay} /> : null}
    </div>
  );
}
