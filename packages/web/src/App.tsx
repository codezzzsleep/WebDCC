import { useEffect, useMemo, useRef, useState } from 'react';
import { createRootRoute, createRoute, createRouter, Outlet, useNavigate, useParams, useRouterState, useSearch } from '@tanstack/react-router';
import { claudeOutputOrigin, type EventData } from '@webdcc/protocol';
import { api } from './lib/api.js';
import { useStoreVersion } from './lib/hooks.js';
import { store } from './lib/store.js';
import { agentText, defaultChoice, rememberedAccessMode } from './lib/agents.js';
import { refreshWorkspaces, useAppData } from './lib/appData.js';
import { Sidebar } from './components/Sidebar.js';
import { RelayBar, SessionHeader } from './components/SessionHeader.js';
import { Timeline } from './components/Timeline.js';
import { Trajectory } from './components/Trajectory.js';
import { Composer } from './components/Composer.js';
import { AgentSidePanel } from './components/AgentSidePanel.js';
import { onDshSubagentOpen } from './lib/dsh-subagent-navigation.js';
import { TaskPanel } from './components/TaskPanel.js';
import { Dock, type DockState } from './components/Dock.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { HandoffDialog } from './components/HandoffDialog.js';
import { Icon } from './components/Icon.js';
import { ProvidersPage } from './pages/Providers.js';
import { NewSession } from './pages/NewSession.js';
import { WatchdogPage } from './pages/Watchdog.js';
import { CapabilitiesPage } from './pages/Capabilities.js';
import { NativeEventsPage } from './pages/NativeEvents.js';
import { DiagnosticsPage } from './pages/Diagnostics.js';
import { WatchdogBar } from './components/WatchdogBar.js';
import { AppUpdate } from './components/AppUpdate.js';
import { useModalFocus } from './lib/modal-focus.js';

function initialCollapsed(): boolean {
  // SPEC 9.12：768–1023px 默认收起成窄栏；手机上是抽屉
  return typeof window !== 'undefined' && window.innerWidth >= 768 && window.innerWidth < 1024;
}

function RootLayout(): React.ReactElement {
  useStoreVersion();
  const { workspaces } = useAppData();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 767px)').matches);
  const [addOpen, setAddOpen] = useState(false);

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
        settingsActive={pathname.startsWith('/settings/') && pathname !== '/settings/watchdog'}
      />
      {store.drawerOpen ? <div className="drawer-backdrop" data-testid="drawer-backdrop" onClick={() => store.setDrawer(false)} /> : null}
      <Outlet />
      <AppUpdate />
      {addOpen ? <AddWorkspaceDialog onClose={() => setAddOpen(false)} /> : null}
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
  useEffect(() => {
    document.title = total > 0 ? `(${total}) WebDCC` : 'WebDCC';
  }, [total]);
  if (store.connectionState === 'online') return null;
  const label = store.connectionState === 'reconnecting' ? `网络断开，正在重连（第 ${store.connectionAttempt} 次）` : '正在连接…';
  return (
    <div className="connection-bar" role="status">
      {label}
    </div>
  );
}

function IndexPage(): React.ReactElement {
  return <NewSession />;
}

function NewSessionPage(): React.ReactElement {
  const search = useSearch({ from: '/new' }) as { w?: string; agent?: string };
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
  const search = useSearch({ from: '/s/$sid' }) as { dock?: string; path?: string };
  const navigate = useNavigate();
  const [mainId = '', dockSessionId] = sid.split('+');
  const session = store.getSession(mainId);
  const [tab, setTab] = useState<'chat' | 'trajectory'>('chat');
  const [jump, setJump] = useState<{ sessionId: string; seq: number; revision: number }>();
  const [handoffText, setHandoffText] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    const locate = (): void => {
      const seq = /^#e-(\d+)$/.exec(window.location.hash)?.[1];
      if (seq !== undefined && Number.isSafeInteger(Number(seq)) && Number(seq) > 0) {
        setTab('chat'); setJump(previous => ({ sessionId: mainId, seq: Number(seq), revision: (previous?.revision ?? 0) + 1 }));
      } else setJump(undefined);
    };
    locate(); window.addEventListener('hashchange', locate);
    return () => window.removeEventListener('hashchange', locate);
  }, [mainId]);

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
    if (search.dock === 'files') return { kind: 'files', workspaceId: session?.workspaceId ?? '' };
    if (search.dock.startsWith('diff:')) return { kind: 'diff', fileId: search.dock.slice(5), path: search.path ?? '', sessionId: mainId };
    return null;
  }, [dockSessionId, search.dock, search.path, session?.workspaceId, mainId]);

  const openSession = (id: string, dockId?: string): void => {
    void navigate({ to: '/s/$sid', params: { sid: dockId === undefined ? id : `${id}+${dockId}` }, search: {} });
  };
  const openDiff = (fileId: string, path: string): void => {
    void navigate({ to: '/s/$sid', params: { sid: mainId }, search: { dock: `diff:${fileId}`, path } });
  };

  const [agentPanel, setAgentPanel] = useState<{ sessionId: string; open: boolean }>();
  let savedPanel: string | null = null;
  // Earlier versions persisted an automatic wide-screen opening. Only this
  // version's explicit user choices may restore an open information panel.
  try { savedPanel = sessionStorage.getItem(`wdcc:agent-panel:v2:${mainId}`); } catch { /* Layout remains usable without storage. */ }
  const agentsOpen = agentPanel?.sessionId === mainId ? agentPanel.open : savedPanel === 'open';
  const showAgents = (open: boolean): void => {
    setAgentPanel({ sessionId: mainId, open });
    try { sessionStorage.setItem(`wdcc:agent-panel:v2:${mainId}`, open ? 'open' : 'closed'); } catch { /* Keep local state. */ }
  };
  useEffect(() => onDshSubagentOpen(target => {
    if (target.sessionId === mainId && target.parentSessionId === session?.nativeId) showAgents(true);
  }), [mainId, session?.nativeId]);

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
    <div className="session-page">
      <ErrorBoundary label="session-header">
        <SessionHeader
          sessionId={mainId}
          tab={tab}
          onTab={setTab}
          dockSessionId={dockSessionId ?? null}
          onOpenDockSession={(id) => openSession(mainId, id)}
          agentsOpen={agentsOpen && dock === null}
          onToggleAgents={() => { if (dock !== null) openSession(mainId); showAgents(!agentsOpen || dock !== null); }}
          onOpenFiles={() => void navigate({ to: '/s/$sid', params: { sid: mainId }, search: { dock: 'files' } })}
        />
      </ErrorBoundary>
      <div className="session-columns">
        <main className="main" data-testid="main-column">
          <ErrorBoundary label="main-column">
            <RelayBar sessionId={mainId} onOpen={(id) => openSession(id)} onCompare={(id) => openSession(mainId, id)} />
            {session?.agent === 'codex' ? <WatchdogBar sessionId={mainId} /> : null}
            {tab === 'chat' ? (
              <>
                <Timeline sessionId={mainId} highlightSeq={jump?.sessionId === mainId ? jump.seq : undefined} jumpRevision={jump?.revision} onOpenDiff={openDiff} onHandoff={setHandoffText} />
                <div className="composer-area">
                  <div className="composer-wrap" style={{ gap: 8 }}>
                    <TaskPanel sessionId={mainId} />
                  </div>
                  <Composer workspaceId={session?.workspaceId ?? ''} mode={{ kind: 'session', sessionId: mainId, onContinueIn: (agent) => void continueIn(agent) }} />
                </div>
              </>
            ) : (
              <Trajectory
                sessionId={mainId}
                onJump={(seq) => {
                  setTab('chat');
                  setJump(previous => ({ sessionId: mainId, seq, revision: (previous?.revision ?? 0) + 1 }));
                  window.location.hash = `e-${seq}`;
                }}
              />
            )}
          </ErrorBoundary>
        </main>
        <AgentSidePanel key={mainId} sessionId={mainId} open={agentsOpen && dock === null} onClose={() => showAgents(false)} onJump={seq => {
          setTab('chat'); showAgents(false);
          setJump(previous => ({ sessionId: mainId, seq, revision: (previous?.revision ?? 0) + 1 }));
          window.location.hash = `e-${seq}`;
        }} />
        {dock !== null ? (
          <ErrorBoundary label="dock">
            <Dock
              state={dock}
              mainSessionId={mainId}
              onClose={() => openSession(mainId)}
              onPromote={(id) => openSession(id, mainId)}
              onHandoff={setHandoffText}
            />
          </ErrorBoundary>
        ) : null}
      </div>
      {handoffText !== null && session !== undefined ? (
        <HandoffDialog
          text={handoffText}
          fromSessionId={mainId}
          workspaceId={session.workspaceId}
          onClose={() => setHandoffText(null)}
          onContinueIn={(agent, text) => void continueIn(agent, text)}
          onHanded={(targetSessionId, title) => {
            setHandoffText(null);
            setToast(`已放进「${title}」的输入框，还没发送`);
            openSession(mainId, targetSessionId);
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
  validateSearch: (search: Record<string, unknown>): { w?: string; agent?: string } => ({
    ...(typeof search['w'] === 'string' ? { w: search['w'] } : {}),
    ...(typeof search['agent'] === 'string' ? { agent: search['agent'] } : {}),
  }),
  component: NewSessionPage,
});
const providersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/providers',
  component: ProvidersPage,
});
const watchdogRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/watchdog', component: WatchdogPage });
const diagnosticsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/diagnostics', component: DiagnosticsPage });
const capabilitiesRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/capabilities', component: CapabilitiesPage });
const nativeEventsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings/native-events',
  validateSearch: (search: Record<string, unknown>) => ({ sessionId: typeof search['sessionId'] === 'string' ? search['sessionId'] : undefined }),
  component: () => { const search = useSearch({ from: '/settings/native-events' }); return <NativeEventsPage initialSessionId={search.sessionId} />; } });

const sessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/s/$sid',
  validateSearch: (search: Record<string, unknown>): { dock?: string; path?: string } => ({
    ...(typeof search['dock'] === 'string' ? { dock: search['dock'] } : {}),
    ...(typeof search['path'] === 'string' ? { path: search['path'] } : {}),
  }),
  component: SessionPage,
});

const routeTree = rootRoute.addChildren([indexRoute, newRoute, providersRoute, watchdogRoute, diagnosticsRoute, capabilitiesRoute, nativeEventsRoute, sessionRoute]);
// 会话停靠区用 `main+side` 表示两个会话。`+` 是合法的路径分隔语义，
// 不能被默认的 encodeURIComponent 编成 `%2B`，否则旧链接和验收地址都会改变。
export const router = createRouter({ routeTree, pathParamsAllowedCharacters: ['+'] });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
