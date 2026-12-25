import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRootRoute, createRoute, createRouter, Outlet, useNavigate, useParams, useRouterState, useSearch } from '@tanstack/react-router';
import { claudeOutputOrigin, type EventData } from '@webdcc/protocol';
import { api } from './lib/api.js';
import { useStoreVersion } from './lib/hooks.js';
import { store } from './lib/store.js';
import { AGENT_IDS, agentText, defaultChoice, rememberedAccessMode, type AgentKey } from './lib/agents.js';
import { refreshWorkspaces, useAppData } from './lib/appData.js';
import { Sidebar } from './components/Sidebar.js';
import { RelayBar, SessionHeader } from './components/SessionHeader.js';
import { Timeline, type TimelineNavigation, type ReadingPosition } from './components/Timeline.js';
import { ArtifactCatalog } from './components/ArtifactCatalog.js';
import { UploadedFilePreview } from './components/UploadedFilePreview.js';
import { Composer } from './components/Composer.js';
import { AgentSidePanel } from './components/AgentSidePanel.js';
import { onDshSubagentOpen } from './lib/dsh-subagent-navigation.js';
import { onSubagentOpen, type SubagentSelection } from './lib/subagent-navigation.js';
import { TaskPanel } from './components/TaskPanel.js';
import { Dock, type DockState } from './components/Dock.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { HandoffDialog } from './components/HandoffDialog.js';
import { Icon } from './components/Icon.js';
import { SettingsNavigation } from './components/SettingsNavigation.js';
import { NewSession } from './pages/NewSession.js';
import { WatchdogBar } from './components/WatchdogBar.js';
import { AppUpdate } from './components/AppUpdate.js';
import { useModalFocus } from './lib/modal-focus.js';
import { PanelResizeHandle } from './components/PanelResizeHandle.js';
import { CommandPalette, ShortcutsModal, type CommandPalettePath } from './components/CommandPalette.js';

const ProvidersPage = lazy(() => import('./pages/Providers.js').then(module => ({ default: module.ProvidersPage })));
const ExtensionsPage = lazy(() => import('./pages/Extensions.js').then(module => ({ default: module.ExtensionsPage })));
const WatchdogPage = lazy(() => import('./pages/Watchdog.js').then(module => ({ default: module.WatchdogPage })));
const CapabilitiesPage = lazy(() => import('./pages/Capabilities.js').then(module => ({ default: module.CapabilitiesPage })));
const NativeEventsPage = lazy(() => import('./pages/NativeEvents.js').then(module => ({ default: module.NativeEventsPage })));
const DiagnosticsPage = lazy(() => import('./pages/Diagnostics.js').then(module => ({ default: module.DiagnosticsPage })));

function isVisibleModal(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
}

function SettingsPageBoundary({ route, children }: { route: string; children: React.ReactNode }): React.ReactElement {
  return (
    <ErrorBoundary
      resetKey={route}
      label={`settings route ${route}`}
      fallback={
        <div className="render-fallback" role="alert">
          <span>设置页面加载失败</span>
          <button type="button" className="link-button" onClick={() => window.location.reload()}>重新加载</button>
        </div>
      }
    >
      <Suspense fallback={<div className="render-fallback" role="status">正在加载设置页面…</div>}>
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

function initialCollapsed(): boolean {
  // SPEC 9.12：768–1023px 默认收起成窄栏；手机上是抽屉
  return typeof window !== 'undefined' && window.innerWidth >= 768 && window.innerWidth < 1024;
}

function RootLayout(): React.ReactElement {
  useStoreVersion();
  const navigate = useNavigate();
  const { workspaces } = useAppData();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches);
  const [addOpen, setAddOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    const openPalette = (): void => setCommandPaletteOpen(true);
    window.addEventListener('wdcc:open-command-palette', openPalette);
    return () => window.removeEventListener('wdcc:open-command-palette', openPalette);
  }, []);

  useEffect(() => {
    const keydown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      const key = event.key.toLowerCase();
      const commandKey = event.ctrlKey || event.metaKey;
      const closesPalette = commandKey && key === 'k' && commandPaletteOpen;
      const closesShortcuts = !commandKey && !event.altKey && event.key === '?' && shortcutsOpen;
      const target = event.target instanceof Element ? event.target : null;
      const editable = Boolean(target?.closest('input, textarea, select, [contenteditable]'));
      const modal = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')].find(isVisibleModal);
      const ownModal = modal?.classList.contains('command-palette') || modal?.classList.contains('shortcuts-modal');
      if (!closesPalette && !closesShortcuts && editable) return;
      if (modal !== undefined && !ownModal) return;
      if (ownModal && !closesPalette && !closesShortcuts) return;
      if (commandKey && key === 'k') {
        event.preventDefault();
        if (shortcutsOpen) setShortcutsOpen(false);
        setCommandPaletteOpen(value => !value);
      } else if (commandKey && key === 'b') {
        event.preventDefault();
        if (mobile) store.setDrawer(!store.drawerOpen);
        else setCollapsed(value => !value);
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && key === 'n') {
        event.preventDefault();
        void navigate({ to: '/new', search: {} });
      } else if (!commandKey && !event.altKey && event.key === '?') {
        event.preventDefault();
        if (commandPaletteOpen) setCommandPaletteOpen(false);
        setShortcutsOpen(value => !value);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [commandPaletteOpen, shortcutsOpen, mobile, navigate]);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)');
    const changed = (): void => { setMobile(media.matches); store.setDrawer(false); };
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);

  useEffect(() => {
    void store.restoreOutbox().then(() => store.init());
    const refresh = (): void => { void refreshWorkspaces(); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  const match = /^\/s\/([^/?]+)/.exec(pathname);
  const [currentSessionId, dockSessionId] = (match?.[1] ?? '').split('+');
  const closePalette = useCallback((): void => setCommandPaletteOpen(false), []);
  const navigateFromPalette = useCallback((path: CommandPalettePath): void => {
    store.setDrawer(false);
    void navigate({ to: path } as never);
  }, [navigate]);
  const openSessionFromPalette = useCallback((id: string): void => {
    store.setDrawer(false);
    void navigate({ to: '/s/$sid', params: { sid: id }, search: {} });
  }, [navigate]);
  const toggleSidebarFromPalette = useCallback((): void => {
    if (mobile) store.setDrawer(!store.drawerOpen);
    else setCollapsed(value => !value);
  }, [mobile]);
  const openShortcutsFromPalette = useCallback((): void => setShortcutsOpen(true), []);

  return (
    <div className={`app-shell ${store.drawerOpen ? 'drawer-open' : ''} ${pathname === '/new' ? 'new-page' : ''}`}>
      <Sidebar
        currentSessionId={currentSessionId === '' || currentSessionId === undefined ? null : currentSessionId}
        dockSessionId={dockSessionId ?? null}
        workspaces={workspaces}
        collapsed={collapsed && !mobile}
        onToggle={() => mobile ? store.setDrawer(false) : setCollapsed((value) => !value)}
        onAddWorkspace={() => setAddOpen(true)}
        onNavigate={() => store.setDrawer(false)}
        settingsActive={pathname.startsWith('/settings/')}
      />
      {!collapsed && !mobile ? <PanelResizeHandle panel="sidebar" label="调整会话栏宽度" /> : null}
      {store.drawerOpen ? <div className="drawer-backdrop" data-testid="drawer-backdrop" onClick={() => store.setDrawer(false)} /> : null}
      {pathname.startsWith('/settings/') ? <div className="settings-workspace"><SettingsNavigation /><Outlet /></div> : <Outlet />}
      <AppUpdate />
      <UploadedFilePreview />
      {addOpen ? <AddWorkspaceDialog onClose={() => setAddOpen(false)} /> : null}
      <CommandPalette
        open={commandPaletteOpen}
        collapsed={collapsed}
        mobile={mobile}
        onClose={closePalette}
        onNavigate={navigateFromPalette}
        onOpenSession={openSessionFromPalette}
        onToggleSidebar={toggleSidebarFromPalette}
        onOpenShortcuts={openShortcutsFromPalette}
      />
      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <ConnectionBar />
    </div>
  );
}

function AddWorkspaceDialog({ onClose }: { onClose: () => void }): React.ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const [path, setPath] = useState('');
  const [current, setCurrent] = useState('');
  const [entries, setEntries] = useState<{ name: string; path: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [newDirectory, setNewDirectory] = useState(false);
  const [directoryName, setDirectoryName] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);
  const request = useRef(0);
  const pathEdits = useRef(0);
  const directoryReady = !browsing && current !== '' && path === current;

  const browse = (target?: string): void => {
    const generation = ++request.current, edits = pathEdits.current;
    setBrowsing(true); setEntries([]); setCurrent(''); setNewDirectory(false); setError(null);
    void api
      .browse(target)
      .then((result) => {
        if (request.current !== generation) return;
        setEntries(result.entries);
        setCurrent(result.path);
        if (pathEdits.current === edits) setPath(result.path);
        setError(null);
      })
      .catch((cause: unknown) => { if (request.current === generation) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (request.current === generation) setBrowsing(false); });
  };
  useEffect(() => { browse(undefined); return () => { request.current++; }; }, []);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="modal" role="dialog" aria-modal="true" aria-labelledby="add-ws-title" onClick={(event) => event.stopPropagation()}>
        <h2 id="add-ws-title">添加工作区</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          选择服务器上的一个项目目录。三个 Agent 都在这个目录里工作。
        </p>
        <form
          className="row-actions"
          onSubmit={(event) => {
            event.preventDefault();
            browse(path === '' ? undefined : path);
          }}
        >
          <label className="visually-hidden" htmlFor="ws-path">
            目录路径
          </label>
          <input id="ws-path" className="text-input" style={{ flex: '1 1 260px', width: 'auto' }} value={path} placeholder="绝对路径" disabled={creating || adding} onChange={(event) => { pathEdits.current++; setPath(event.target.value); }} />
          <button type="submit" className="btn" disabled={creating || adding}>
            打开
          </button>
        </form>
        <p className="muted" role="status" data-testid="workspace-directory-state">{browsing ? '正在读取目录…' : current === '' ? '请选择并打开目录' : `当前目录：${current}`}{!browsing && current !== '' && path !== current ? '；新路径尚未打开，暂不能添加或创建文件夹。' : ''}</p>
        <ul className="browse-list">
          {current !== '/' && current !== '' ? (
            <li>
              <button type="button" disabled={creating || adding} onClick={() => browse(current.replace(/\/[^/]+\/?$/, '') || '/')}>
                <Icon name="arrowLeft" size={14} />
                上一级
              </button>
            </li>
          ) : null}
          {entries.map((entry) => (
            <li key={entry.path}>
              <button type="button" disabled={creating || adding} onClick={() => browse(entry.path)}>
                <Icon name="folder" size={14} />
                {entry.name}
              </button>
            </li>
          ))}
        </ul>
        {error !== null ? (
          <div className="error-card" role="alert">
            {error}
          </div>
        ) : null}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!directoryReady || creating || adding}
            onClick={() => {
              if (!directoryReady || creating || adding) return;
              setAdding(true);
              void api
                .createWorkspace({ name: current.split('/').filter(Boolean).at(-1) ?? 'workspace', path: current })
                .then(async () => {
                  await refreshWorkspaces();
                  onClose();
                })
                .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
                .finally(() => setAdding(false));
            }}
          >
            添加这个目录
          </button>
          <button type="button" className="btn" onClick={() => { setNewDirectory(true); setDirectoryName(''); setError(null); }} disabled={!directoryReady || creating || adding}>
            新建文件夹
          </button>
        </div>
        {newDirectory ? (
          <form
            className="row-actions"
            onSubmit={(event) => {
              event.preventDefault();
              const name = directoryName.trim();
              if (name === '' || !directoryReady || creating || adding) return;
              setCreating(true);
              void api.createDirectory(current, name)
                .then((created) => { setNewDirectory(false); setDirectoryName(''); return browse(created.path); })
                .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
                .finally(() => setCreating(false));
            }}
          >
            <input className="text-input" autoFocus value={directoryName} placeholder="新文件夹名称" onChange={(event) => setDirectoryName(event.target.value)} />
            <button type="submit" className="btn primary" disabled={!directoryReady || creating || adding}>创建</button>
            <button type="button" className="btn" onClick={() => setNewDirectory(false)}>取消</button>
          </form>
        ) : null}
      </div>
    </div>
  );
}

function ConnectionBar(): React.ReactElement | null {
  useStoreVersion();
  const total = store.unreadTotal();
  const [showConnecting, setShowConnecting] = useState(false);
  useEffect(() => {
    // Session pages own document.title via SessionHeader; do not clobber it
    // when unreadTotal changes from activity in another window/session.
    if (window.location.pathname.startsWith('/s/')) return;
    document.title = total > 0 ? `(${total}) WebDCC` : 'WebDCC';
  }, [total]);
  useEffect(() => {
    if (store.connectionState !== 'connecting') {
      setShowConnecting(false);
      return;
    }
    const timer = setTimeout(() => setShowConnecting(true), 900);
    return () => clearTimeout(timer);
  }, [store.connectionState]);
  if (store.connectionState === 'online') return null;
  if (store.connectionState === 'connecting' && !showConnecting) return null;
  const label = store.connectionState === 'reconnecting' ? `网络断开，正在重连（第 ${store.connectionAttempt} 次）` : '正在连接…';
  return (
    <div className="connection-bar" role="status">
      {label}
      {store.connectionState === 'reconnecting' || store.connectionState === 'offline' ? <button type="button" className="btn small connection-reconnect-btn" onClick={() => window.dispatchEvent(new CustomEvent('wdcc:reconnect-now'))}>立即重连</button> : null}
    </div>
  );
}

function IndexPage(): React.ReactElement {
  return <NewSession />;
}

function NewSessionPage(): React.ReactElement {
  const search = useSearch({ from: '/new' }) as { w?: string; agent?: string; prompt?: string };
  return <NewSession initial={search} />;
}

function lastFinalText(sessionId: string): string {
  const final = [...store.getConversationEvents(sessionId)]
    .reverse()
    .find((event) => event.kind === 'assistant.message' && (event.data as EventData['assistant.message']).phase !== 'interim' && claudeOutputOrigin(event) === undefined);
  return final === undefined ? '' : (final.data as EventData['assistant.message']).text;
}

function SessionPage(): React.ReactElement {
  useStoreVersion();
  const { meta, providers } = useAppData();
  const { sid } = useParams({ from: '/s/$sid' });
  const search = useSearch({ from: '/s/$sid' }) as { dock?: string; path?: string; source?: number };
  const navigate = useNavigate();
  const [mainId = '', dockSessionId] = sid.split('+');
  const session = store.getSession(mainId);
  const [jump, setJump] = useState<{ sessionId: string; seq: number; revision: number }>();
  const [handoffText, setHandoffText] = useState<{ text: string; includeSource?: boolean } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const timeline = useRef<TimelineNavigation>(null);
  const reading = useRef<{ sessionId: string; position: ReadingPosition } | undefined>(undefined);
  const [located, setLocated] = useState<number>();
  const locateGeneration = useRef(0);
  const navigationGeneration = useRef(0);
  useEffect(() => { locateGeneration.current++; setLocated(undefined); reading.current = undefined; }, [mainId]);
  const browser = search.dock === 'artifacts' ? 'artifacts' : undefined;
  const locate = useCallback(async (seq: number): Promise<void> => {
    if (reading.current === undefined && browser === undefined && timeline.current) reading.current = { sessionId: mainId, position: timeline.current.position() };
    const run = ++locateGeneration.current;
    const navigationRun = ++navigationGeneration.current;
    await store.ensureEventWindow(mainId, seq);
    if (locateGeneration.current !== run || navigationGeneration.current !== navigationRun) return;
    store.viewConversationHistory(mainId, store.getConversationEvents(mainId, true).some(event => event.seq === seq));
    setLocated(seq);
    setJump(previous => ({ sessionId: mainId, seq, revision: (previous?.revision ?? 0) + 1 }));
    await navigate({ to: '/s/$sid', params: { sid: mainId }, search: {} });
    if (locateGeneration.current !== run || navigationGeneration.current !== navigationRun) return;
    window.history.replaceState(null, '', `${location.pathname}#e-${seq}`);
  }, [browser, mainId, navigate]);
  const latest = useCallback((): void => {
    const navigationRun = ++navigationGeneration.current;
    setLocated(undefined); setJump(undefined); reading.current = undefined; store.viewConversationHistory(mainId, false);
    void navigate({ to: '/s/$sid', params: { sid: mainId }, search: {} }).then(() => {
      if (navigationGeneration.current === navigationRun) requestAnimationFrame(() => timeline.current?.latest());
    });
  }, [mainId, navigate]);
  const [hashError, setHashError] = useState('');
  const [hashRetry, setHashRetry] = useState(0);
  useEffect(() => {
    let active = true;
    const locate = (): void => {
      const seq = /^#e-(\d+)$/.exec(window.location.hash)?.[1];
      const run = ++locateGeneration.current;
      setHashError('');
      if (seq === undefined || !Number.isSafeInteger(Number(seq)) || Number(seq) <= 0) { setJump(undefined); return; }
      void store.ensureEventWindow(mainId, Number(seq)).then(() => {
        if (!active || locateGeneration.current !== run) return;
        store.viewConversationHistory(mainId, store.getConversationEvents(mainId, true).some(event => event.seq === Number(seq)));
        setLocated(Number(seq));
        setJump(previous => ({ sessionId: mainId, seq: Number(seq), revision: (previous?.revision ?? 0) + 1 }));
      }).catch(failure => { if (active && locateGeneration.current === run) setHashError(failure instanceof Error ? failure.message : String(failure)); });
    };
    locate(); window.addEventListener('hashchange', locate);
    return () => { active = false; window.removeEventListener('hashchange', locate); };
  }, [mainId, hashRetry]);

  useEffect(() => {
    store.setCurrentSession(mainId, dockSessionId);
    void store.ensureSession(mainId);
    void ensureNotificationPermission();
    if (dockSessionId !== undefined) void store.ensureSession(dockSessionId);
    return () => store.setCurrentSession(null);
  }, [mainId, dockSessionId]);

  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const dock: DockState | null = useMemo(() => {
    if (dockSessionId !== undefined) return { kind: 'session', sessionId: dockSessionId };
    if (search.dock === undefined) return null;
    if (search.dock === 'artifact-guide') return { kind: 'artifact-guide' };
    if (search.dock === 'files') return { kind: 'files', workspaceId: session?.workspaceId ?? '', path: search.path, sourceSeq: search.source };
    const artifact = /^artifact:(\d+):(\d+)$/.exec(search.dock);
    if (artifact !== null) return { kind: 'artifact', sessionId: mainId, workspaceId: session?.workspaceId, seq: Number(artifact[1]), offset: Number(artifact[2]) };
    if (search.dock.startsWith('diff:')) return { kind: 'diff', fileId: search.dock.slice(5), path: search.path ?? '', sessionId: mainId };
    return null;
  }, [dockSessionId, search.dock, search.path, search.source, session?.workspaceId, mainId]);

  const [agentPanel, setAgentPanel] = useState<{ sessionId: string; open: boolean }>();
  const [agentView, setAgentView] = useState<{ sessionId: string; mode: 'info' | 'tasks'; request?: SubagentSelection }>();
  let savedView: string | null = null;
  try { savedView = sessionStorage.getItem(`wdcc:agent-view:v1:${mainId}`); } catch { /* Optional reading preference. */ }
  const panelMode = agentView?.sessionId === mainId ? agentView.mode : savedView === 'tasks' ? 'tasks' : 'info';
  const panelRequest = agentView?.sessionId === mainId ? agentView.request : undefined;
  let savedPanel: string | null = null;
  try { savedPanel = sessionStorage.getItem(`wdcc:agent-panel:v2:${mainId}`); } catch { /* Layout remains usable without storage. */ }
  // Respect explicit choices; desktop information is open on a first visit.
  // Narrow layouts use an overlay, so require an explicit opening there.
  const agentsOpen = agentPanel?.sessionId === mainId ? agentPanel.open : savedPanel === 'open' || savedPanel !== 'closed' && window.matchMedia('(min-width: 1024px)').matches;
  const showAgents = useCallback((open: boolean): void => {
    setAgentPanel({ sessionId: mainId, open });
    try { sessionStorage.setItem(`wdcc:agent-panel:v2:${mainId}`, open ? 'open' : 'closed'); } catch { /* Keep local state. */ }
  }, [mainId]);
  const captureReadingAnchor = useCallback((): void => {
    if (reading.current === undefined && dock === null && browser === undefined && timeline.current) {
      reading.current = { sessionId: mainId, position: timeline.current.position() };
    }
  }, [browser, dock, mainId]);
  const openBrowser = useCallback((): void => {
    ++navigationGeneration.current;
    captureReadingAnchor();
    showAgents(false);
    void navigate({ to: '/s/$sid', params: { sid: mainId }, search: { dock: 'artifacts' } });
  }, [captureReadingAnchor, mainId, navigate, showAgents]);
  const openSession = useCallback((id: string, dockId?: string): void => {
    if (dockId !== undefined) captureReadingAnchor();
    ++navigationGeneration.current;
    void navigate({ to: '/s/$sid', params: { sid: dockId === undefined ? id : `${id}+${dockId}` }, search: {} });
  }, [captureReadingAnchor, navigate]);
  const closeDock = useCallback((): void => {
    const navigationRun = ++navigationGeneration.current;
    const previous = reading.current;
    void navigate({ to: '/s/$sid', params: { sid: mainId }, search: {} }).then(() => {
      if (navigationGeneration.current !== navigationRun || previous?.sessionId !== mainId) return;
      requestAnimationFrame(() => {
        if (navigationGeneration.current !== navigationRun) return;
        store.viewConversationHistory(mainId, previous.position.history);
        timeline.current?.restore(previous.position);
        reading.current = undefined;
      });
    });
  }, [mainId, navigate]);
  const openDiff = useCallback((fileId: string, path: string): void => {
    captureReadingAnchor();
    ++navigationGeneration.current;
    void navigate({ to: '/s/$sid', params: { sid: mainId }, search: { dock: `diff:${fileId}`, path } });
  }, [captureReadingAnchor, mainId, navigate]);
  const openFiles = useCallback((): void => {
    captureReadingAnchor();
    ++navigationGeneration.current;
    void navigate({ to: '/s/$sid', params: { sid: mainId }, search: { dock: 'files' } });
  }, [captureReadingAnchor, mainId, navigate]);
  const onTimelineHandoff = useCallback((text: string): void => setHandoffText({ text }), []);
  const showTasks = useCallback((request?: SubagentSelection): void => {
    setAgentView({ sessionId: mainId, mode: 'tasks', request }); showAgents(true);
    try { sessionStorage.setItem(`wdcc:agent-view:v1:${mainId}`, 'tasks'); } catch { /* Keep local state. */ }
    if (dock !== null || browser) closeDock();
  }, [browser, closeDock, dock, mainId, showAgents]);
  useEffect(() => onSubagentOpen(target => {
    if (target.sessionId !== mainId || target.agent !== session?.agent) return;
    showTasks(target.key === undefined ? undefined : { key: target.key, revision: performance.now() });
  }), [mainId, session?.agent, dock !== null, browser]);
  useEffect(() => onDshSubagentOpen(target => {
    if (target.sessionId === mainId && target.parentSessionId === session?.nativeId) showTasks();
  }), [mainId, session?.nativeId, dock !== null, browser]);

  /** 在所选 Agent 中继续：新建接续会话，把回答原文放进它的输入框（不发送），上一棒放在右侧对照 */
  const continueIn = async (agent: string, text?: string): Promise<void> => {
    if (session === undefined) return;
    setHandoffText(null);
    try {
      const choice = defaultChoice(agent, meta?.agents[agent], providers);
      const availableModes = meta?.agents[agent]?.accessModes ?? [];
      const rememberedMode = rememberedAccessMode(agent);
      const accessMode = rememberedMode !== undefined && availableModes.some((mode) => mode.id === rememberedMode) ? rememberedMode : availableModes[0]?.id;
      const id = await store.createSession({
        workspaceId: session.workspaceId,
        agent,
        providerId: choice.providerId,
        ...(choice.model === '' ? {} : { model: choice.model }),
        ...(choice.reasoningEffort === undefined ? {} : { reasoningEffort: choice.reasoningEffort }),
        ...(accessMode === undefined ? {} : { accessMode }),
        parentId: mainId,
      });
      if (id === '') throw new Error('服务端没有返回会话 id');
      const draft = text ?? lastFinalText(mainId);
      if (draft !== '') {
        store.setDraft(id, draft);
        await store.flushDraft(id);
      }
      openSession(id, mainId);
      setToast(`已新建 ${agentText(agent).name} 会话，回答原文在输入框里，还没发送`);
    } catch (cause) {
      setToast(`没能新建会话：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  return (
    <div className={`session-page ${browser ? 'has-browser' : ''} ${dock ? 'has-dock' : ''}`}>
      <ErrorBoundary resetKey={sid} label="session-header">
        <SessionHeader
          sessionId={mainId}
          dockSessionId={dockSessionId ?? null}
          onOpenDockSession={(id) => openSession(mainId, id)}
          agentsOpen={agentsOpen && dock === null && !browser}
          onToggleAgents={() => {
            if (dock !== null || browser) closeDock();
            showAgents(!agentsOpen || dock !== null || browser !== undefined);
          }}
          onOpenFiles={openFiles}
          onOpenArtifacts={openBrowser}
        />
      </ErrorBoundary>
      <div className="session-columns">
        <main className="main" data-testid="main-column">
          <ErrorBoundary resetKey={mainId} label="main-column">
            <RelayBar sessionId={mainId} onOpen={(id) => openSession(id)} onCompare={(id) => openSession(mainId, id)} />
            {session?.agent === 'codex' ? <WatchdogBar sessionId={mainId} /> : null}
            {located === undefined ? null : <div className="reading-location" role="status"><Icon name="target" size={14} /><span>已定位原消息</span><button type="button" className="link-button" onClick={() => {
              const previous = reading.current; setLocated(undefined); setJump(undefined);
              window.history.replaceState(null, '', `${location.pathname}${location.search}`);
              if (previous?.sessionId === mainId) { store.viewConversationHistory(mainId, previous.position.history); requestAnimationFrame(() => timeline.current?.restore(previous.position)); }
            }}>返回原位置</button><button type="button" className="link-button" onClick={latest}>回到最新</button></div>}
            {hashError ? <div className="history-sync-status" role="alert">{hashError}<button type="button" className="btn" onClick={() => setHashRetry(value => value + 1)}>重试定位消息</button></div> : null}
            <Timeline navigationRef={timeline} sessionId={mainId} highlightSeq={jump?.sessionId === mainId ? jump.seq : undefined} jumpRevision={jump?.revision} onOpenDiff={openDiff} onHandoff={onTimelineHandoff} />
            <div className="composer-area">
              <div className="composer-wrap" style={{ gap: 8 }}>
                <TaskPanel sessionId={mainId} />
              </div>
              <Composer workspaceId={session?.workspaceId ?? ''} mode={{ kind: 'session', sessionId: mainId, onContinueIn: (agent) => void continueIn(agent) }} />
            </div>
          </ErrorBoundary>
        </main>
        {agentsOpen && dock === null && !browser ? <PanelResizeHandle key={`info:${mainId}`} panel="info" label="调整会话信息宽度" /> : null}
        <AgentSidePanel key={mainId} sessionId={mainId} mode={panelMode} request={panelRequest} onModeChange={mode => {
          if (mode === 'tasks') showTasks();
          else {
            setAgentView({ sessionId: mainId, mode: 'info' });
            try { sessionStorage.setItem(`wdcc:agent-view:v1:${mainId}`, 'info'); } catch { /* Keep local state. */ }
          }
        }} open={agentsOpen && dock === null && !browser} onClose={() => showAgents(false)} onJump={seq => {
          showAgents(false);
          setJump(previous => ({ sessionId: mainId, seq, revision: (previous?.revision ?? 0) + 1 }));
          window.location.hash = `e-${seq}`;
        }} />
         {browser ? <><PanelResizeHandle key={`artifacts:${mainId}`} panel="artifacts" label="调整成果栏宽度" /><ArtifactCatalog key={mainId} sessionId={mainId} resetSeq={session?.conversation?.resetSeq ?? 0} onClose={closeDock} onLocate={locate} /></> : null}
        {dock !== null ? (
          <ErrorBoundary resetKey={JSON.stringify([mainId, dock])} label="dock">
            <PanelResizeHandle panel="dock" label="调整停靠区宽度" />
            <Dock
              state={dock}
              mainSessionId={mainId}
              onLocate={seq => { void locate(seq).catch(cause => setToast(String(cause))); }}
               onClose={closeDock}
              onPromote={(id) => openSession(id, mainId)}
              onHandoff={text => setHandoffText({ text, includeSource: dock.kind !== 'session' })}
            />
          </ErrorBoundary>
        ) : null}
      </div>
      {handoffText !== null && session !== undefined ? (
        <HandoffDialog
          text={handoffText.text}
          includeSource={handoffText.includeSource}
          fromSessionId={mainId}
          workspaceId={session.workspaceId}
          onClose={() => setHandoffText(null)}
          onContinueIn={(agent, text) => void continueIn(agent, text)}
          onHanded={(targetSessionId, title) => {
            setHandoffText(null);
            setToast(`已放进「${title}」的输入框，还没发送`);
            openSession(mainId, targetSessionId === mainId ? undefined : targetSessionId);
          }}
        />
      ) : null}
      {toast !== null ? (
        <div className="toast" role="status" onClick={() => setToast(null)} data-testid="toast">
          {toast}
        </div>
      ) : null}
    </div>
  );
}

async function ensureNotificationPermission(): Promise<void> {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') await Notification.requestPermission();
  } catch {
    // 忽略
  }
}

const rootRoute = createRootRoute({ component: RootLayout });
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: IndexPage });
const newRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/new',
  validateSearch: (search: Record<string, unknown>): { w?: string; agent?: string; prompt?: string } => ({
    ...(typeof search['w'] === 'string' ? { w: search['w'] } : {}),
    ...(typeof search['agent'] === 'string' ? { agent: search['agent'] } : {}),
    ...(typeof search['prompt'] === 'string' ? { prompt: search['prompt'] } : {}),
  }),
  component: NewSessionPage,
});
const providersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/providers',
  validateSearch: (search: Record<string, unknown>): { agent?: AgentKey } => {
    const agent = AGENT_IDS.find(agent => agent === search['agent']);
    return agent === undefined ? {} : { agent };
  },
  component: ProviderSettingsPage,
});
function ProviderSettingsPage(): React.ReactElement {
  const { agent } = useSearch({ from: '/settings/providers' });
  return <SettingsPageBoundary route="/settings/providers"><ProvidersPage key={agent ?? ''} initialHarness={agent} /></SettingsPageBoundary>;
}
const watchdogRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/watchdog', component: () => <SettingsPageBoundary route="/settings/watchdog"><WatchdogPage /></SettingsPageBoundary> });
const extensionsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/extensions', component: () => <SettingsPageBoundary route="/settings/extensions"><ExtensionsPage /></SettingsPageBoundary> });
const diagnosticsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/diagnostics', component: () => <SettingsPageBoundary route="/settings/diagnostics"><DiagnosticsPage /></SettingsPageBoundary> });
const capabilitiesRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/capabilities', component: () => <SettingsPageBoundary route="/settings/capabilities"><CapabilitiesPage /></SettingsPageBoundary> });
const nativeEventsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/native-events',
  validateSearch: (search: Record<string, unknown>): { sessionId?: string; envelopeId?: number } => ({
    sessionId: typeof search['sessionId'] === 'string' ? search['sessionId'] : undefined,
    envelopeId: typeof search['envelopeId'] === 'number' && Number.isSafeInteger(search['envelopeId']) && search['envelopeId'] > 0 ? search['envelopeId'] : undefined,
  }),
  component: () => {
    const search = useSearch({ from: '/settings/native-events' });
    return <SettingsPageBoundary route="/settings/native-events"><NativeEventsPage initialSessionId={search.sessionId} initialEnvelopeId={search.envelopeId} /></SettingsPageBoundary>;
  } });

const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/s/$sid',
  validateSearch: (search: Record<string, unknown>): { dock?: string; path?: string; source?: number } => ({
    ...(typeof search['dock'] === 'string' ? { dock: search['dock'] } : {}),
    ...(typeof search['path'] === 'string' ? { path: search['path'] } : {}),
    ...(Number.isSafeInteger(Number(search['source'])) && Number(search['source']) > 0 ? { source: Number(search['source']) } : {}),
  }),
  component: SessionPage,
});

const routeTree = rootRoute.addChildren([indexRoute, newRoute, providersRoute, watchdogRoute, extensionsRoute, diagnosticsRoute, capabilitiesRoute, nativeEventsRoute, sessionRoute]);
// 会话停靠区用 `main+side` 表示两个会话。`+` 是合法的路径分隔语义，
// 不能被默认的 encodeURIComponent 编成 `%2B`，否则旧链接和验收地址都会改变。
export const router = createRouter({ routeTree, pathParamsAllowedCharacters: ['+'] });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
