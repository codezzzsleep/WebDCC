import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { WorkspaceDto } from '@webdcc/protocol';
import { store, type SessionMeta } from '../lib/store.js';
import { relativeTime } from '../lib/format.js';
import { AGENT_IDS, agentText } from '../lib/agents.js';
import { useAppData } from '../lib/appData.js';
import { applyTheme, readTheme, type Theme } from '../lib/theme.js';
import { AgentMark } from './AgentMark.js';
import { Icon, Spinner } from './Icon.js';
import { ServerMetricsStatus } from './ServerMetricsBar.js';
import { sessionRows } from '../lib/sessionRows.js';
import { WorkspaceActions } from './WorkspaceActions.js';
import { SessionRowMenu } from './SessionActions.js';
import { filterSidebarSessions, summarizeSidebarStates, type SidebarStatusFilter } from '../lib/sidebar-filter.js';

const COLLAPSED_WORKSPACES_KEY = 'wdcc:collapsed-workspaces';
const subscribe = (listener: () => void) => store.subscribe(listener);

function readCollapsedWorkspaces(): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_WORKSPACES_KEY) ?? '[]');
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      console.warn('Invalid collapsed workspace preference; expanding all workspaces.');
      return [];
    }
    return value;
  } catch (error) {
    // Corrupt or unavailable browser preferences must not hide workspaces.
    console.warn('Unable to read collapsed workspace preference.', error);
    return [];
  }
}

interface SidebarProps {
  currentSessionId: string | null;
  dockSessionId: string | null;
  workspaces: WorkspaceDto[];
  onAddWorkspace: () => void;
  collapsed: boolean;
  onToggle: () => void;
  /** 窄屏抽屉里点了会话之后关掉抽屉（F9） */
  onNavigate?: () => void;
  settingsActive: boolean;
}

export function Sidebar({
  currentSessionId,
  dockSessionId,
  workspaces,
  onAddWorkspace,
  collapsed,
  onToggle,
  onNavigate,
  settingsActive,
}: SidebarProps): React.ReactElement {
  const sessions = useSyncExternalStore(subscribe, () => store.getSessions());
  const unread = useSyncExternalStore(subscribe, () => store.unread);
  const drawerOpen = useSyncExternalStore(subscribe, () => store.drawerOpen);
  const { meta, dsh } = useAppData();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>('all');
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<string[]>(() => readCollapsedWorkspaces());
  const [theme, setTheme] = useState<Theme>(() => readTheme());
  const [workspaceAction, setWorkspaceAction] = useState<WorkspaceDto>();
  const [showArchivedWorkspaces, setShowArchivedWorkspaces] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_WORKSPACES_KEY, JSON.stringify(collapsedWorkspaces));
    } catch (error) {
      console.warn('Unable to persist collapsed workspace preference.', error);
    }
  }, [collapsedWorkspaces]);
  useEffect(() => {
    if (!drawerOpen || !window.matchMedia('(max-width: 767px)').matches) return;
    const sidebar = sidebarRef.current;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const entries = (): HTMLElement[] => sidebar === null ? [] : [...sidebar.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled)')].filter(item => item.getClientRects().length > 0);
    const frame = requestAnimationFrame(() => entries()[0]?.focus({ preventScroll: true }));
    const keydown = (event: KeyboardEvent): void => {
      // Nested dialogs and menus own Escape while they are open.
      if (document.querySelector('[role="dialog"][aria-modal="true"], .session-row-actions')) return;
      if (event.key === 'Escape') { event.preventDefault(); store.setDrawer(false); return; }
      if (event.key !== 'Tab' || sidebar === null) return;
      const items = entries(), first = items[0], last = items.at(-1);
      if (!sidebar.contains(document.activeElement) || event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last) {
        event.preventDefault(); (event.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', keydown);
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [drawerOpen]);
  const activeWorkspaces = useMemo(() => workspaces.filter(workspace => !workspace.archived), [workspaces]);
  const archivedWorkspaces = useMemo(() => workspaces.filter(workspace => workspace.archived), [workspaces]);
  const sidebarSessions = useMemo(() => {
    const archivedIds = new Set(workspaces.filter(workspace => workspace.archived).map(workspace => workspace.id));
    const activeIds = new Set(workspaces.filter(workspace => !workspace.archived).map(workspace => workspace.id));
    return sessions.filter(session => session.archived === true ? !archivedIds.has(session.workspaceId) : activeIds.has(session.workspaceId));
  }, [sessions, workspaces]);
  const stateSummary = useMemo(() => summarizeSidebarStates(sidebarSessions, unread), [sidebarSessions, unread]);
  const workspaceNames = useMemo(() => new Map(workspaces.map(workspace => [workspace.id, workspace.name])), [workspaces]);
  const filteredSessions = useMemo(() => filterSidebarSessions(sidebarSessions, { query, status: statusFilter, workspaceNames, unread }), [sidebarSessions, query, statusFilter, workspaceNames, unread]);
  const workspaceCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of sidebarSessions) {
      if (session.archived !== true) counts.set(session.workspaceId, (counts.get(session.workspaceId) ?? 0) + 1);
    }
    return counts;
  }, [sidebarSessions]);
  const hasActiveFilter = query.trim() !== '' || statusFilter !== 'all';
  const currentWorkspaceId = currentSessionId === null ? undefined : store.getSession(currentSessionId)?.workspaceId;
  const manageWorkspace = (workspace: WorkspaceDto): void => setWorkspaceAction({ ...workspace,
    sessionCount: Math.max(workspace.sessionCount ?? 0, sessions.filter(session => session.workspaceId === workspace.id).length) });

  const grouped = useMemo(() => {
    const map = new Map<string, SessionMeta[]>();
    for (const session of filteredSessions) {
      if (session.archived === true) continue;
      const list = map.get(session.workspaceId) ?? [];
      list.push(session);
      map.set(session.workspaceId, list);
    }
    return new Map([...map].map(([id, list]) => [id, sessionRows(list)]));
  }, [filteredSessions]);

  const archived = useMemo(() => filteredSessions.filter(session => session.archived === true), [filteredSessions]);
  const toggleTheme = (): void => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    applyTheme(next);
  };
  const toggleWorkspace = (workspaceId: string): void => setCollapsedWorkspaces(value =>
    value.includes(workspaceId) ? value.filter(id => id !== workspaceId) : [...value, workspaceId]);
  const openCommandPalette = (): void => { window.dispatchEvent(new CustomEvent('wdcc:open-command-palette')); };

  if (collapsed) {
    return (
      <aside ref={sidebarRef} className="sidebar collapsed" data-testid="sidebar" aria-label="会话">
        <button type="button" className="icon-btn" onClick={onToggle} aria-label="展开侧边栏" title="展开侧边栏">
          <Icon name="panelLeft" size={18} />
        </button>
        <Link to="/new" search={{}} className="icon-btn" aria-label="新会话" title="新会话" onClick={() => onNavigate?.()}>
          <Icon name="plusCircle" size={18} />
        </Link>
        <Link to="/settings/providers" className="icon-btn" aria-label="Agent 与 Provider" title="Agent 与 Provider" onClick={() => onNavigate?.()}>
          <Icon name="sliders" size={18} />
        </Link>
        <Link to="/settings/watchdog" className="icon-btn" aria-label="Watchdog 看门狗" title="Watchdog 看门狗" onClick={() => onNavigate?.()}><Icon name="shield" size={18} /></Link>
        <button type="button" className="icon-btn" onClick={toggleTheme} aria-label="切换亮暗色" title={theme === 'dark' ? '切换到亮色' : '切换到暗色'}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
        </button>
        <ServerMetricsStatus collapsed onExpand={onToggle} />
      </aside>
    );
  }

  return (
    <aside ref={sidebarRef} className="sidebar" data-testid="sidebar" aria-label="会话">
      <div className="sidebar-top">
        <Link to="/" className="brand" aria-label="WebDCC 首页" onClick={() => onNavigate?.()}>
          <span className="brand-word">WebDCC</span>
          <span className="brand-tag">3 HARNESS</span>
        </Link>
        <button type="button" className="icon-btn" onClick={onToggle} aria-label="收起侧边栏" title="收起侧边栏">
          <Icon name="panelLeft" size={18} />
        </button>
        <button type="button" className="icon-btn" onClick={toggleTheme} aria-label="切换亮暗色" title={theme === 'dark' ? '切换到亮色' : '切换到暗色'}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
        </button>
      </div>
      <button type="button" className="sidebar-kbd-hint" onClick={openCommandPalette} aria-label="打开命令面板" title="打开命令面板">
        <Icon name="search" size={14} /><span>搜索与快捷操作</span><kbd>{typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
      </button>
      <ServerMetricsStatus />

      <Link to="/new" search={{}} className="new-session-button" onClick={() => onNavigate?.()} data-testid="nav-new">
        <Icon name="plusCircle" />
        新会话
      </Link>

      <nav className="sidebar-nav">
        <Link
          to="/settings/providers"
          className={`nav-item ${settingsActive ? 'active' : ''}`}
          data-testid="nav-providers"
          onClick={() => onNavigate?.()}
        >
          <Icon name="sliders" />
          Agent 与 Provider
        </Link>
        <Link to="/settings/watchdog" className="nav-item" activeProps={{ className: 'nav-item active' }} data-testid="nav-watchdog" onClick={() => onNavigate?.()}>
          <Icon name="shield" />
          Watchdog 看门狗
        </Link>
      </nav>

      <div className="sidebar-section-title">
        <span>工作区</span>
        <span className="actions">
          <button
            type="button"
            ref={searchButtonRef}
            className={`icon-btn ${searching ? 'active' : ''}`}
            onClick={() => {
              setSearching((value) => !value);
              setQuery('');
            }}
            aria-label="搜索会话"
            title="搜索会话"
          >
            <Icon name="search" size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={onAddWorkspace} aria-label="添加工作区" title="添加工作区">
            <Icon name="folderPlus" size={15} />
          </button>
        </span>
      </div>
      {searching ? (
        <div style={{ padding: '0 12px 6px' }}>
          <label className="visually-hidden" htmlFor="session-search">
            搜索会话标题、工作区或 Agent
          </label>
          <input
            id="session-search"
            className="text-input"
            autoFocus
            placeholder="按标题、工作区或 Agent 搜索"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
                setStatusFilter('all');
                setSearching(false);
                searchButtonRef.current?.focus();
              }
            }}
            data-testid="session-search"
          />
        </div>
      ) : null}
      {stateSummary.running > 0 || stateSummary.attention > 0 || searching || statusFilter !== 'all' ? <div className="sidebar-filter-pills" role="group" aria-label="会话状态筛选">
        {([['all', '全部'], ['running', '运行中 (' + stateSummary.running + ')'], ['attention', '待处理 (' + stateSummary.attention + ')']] as const).map(([status, label]) => <button key={status} type="button" className={'sidebar-filter-pill' + (statusFilter === status ? ' active' : '')} aria-pressed={statusFilter === status} onClick={() => setStatusFilter(status)}>
          {label}
        </button>)}
      </div> : null}

      <div className="workspace-list">
        {activeWorkspaces.map((workspace) => {
          const rows = grouped.get(workspace.id) ?? [];
          if (hasActiveFilter && rows.length === 0) return null;
          const isCollapsed = collapsedWorkspaces.includes(workspace.id) && !searching && !hasActiveFilter && currentWorkspaceId !== workspace.id;
          return (
            <div key={workspace.id} className="workspace-group" data-testid={`workspace-${workspace.id}`}>
              <div className="workspace-row" title={workspace.path}>
                <button type="button" className="ws-collapse-btn" aria-expanded={!isCollapsed} aria-label={(isCollapsed ? '展开' : '收起') + '工作区 ' + workspace.name} onClick={() => toggleWorkspace(workspace.id)}>
                  <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={13} />
                  <Icon name="folder" className="folder" />
                  <span className="name">{workspace.name}</span>
                </button>
                {isCollapsed ? <span className="ws-badge-count" aria-label={(workspaceCounts.get(workspace.id) ?? 0) + ' 个会话'}>{workspaceCounts.get(workspace.id) ?? 0}</span> : null}
                <Link
                  to="/new"
                  search={{ w: workspace.id }}
                  className="icon-btn"
                  aria-label={`在 ${workspace.name} 新建会话`}
                  title="在此工作区新建会话"
                  onClick={() => onNavigate?.()}
                >
                  <Icon name="plus" size={15} />
                </Link>
                <button type="button" className="icon-btn workspace-more" aria-label={`管理工作区 ${workspace.name}`} title="管理工作区" onClick={() => manageWorkspace(workspace)}><Icon name="more" size={15} /></button>
              </div>
              {!isCollapsed ? rows.map(({ session, depth }) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  depth={depth}
                  active={session.id === currentSessionId}
                  inDock={session.id === dockSessionId}
                  onNavigate={onNavigate}
                />
              )) : null}
            </div>
          );
        })}
        {hasActiveFilter && filteredSessions.length === 0 ? <div className="dock-notice" role="status">
          <p>没有符合条件的会话，请调整搜索词或状态筛选。</p>
          <button type="button" className="btn small" onClick={() => { setQuery(''); setStatusFilter('all'); }}>清除筛选</button>
        </div> : null}
        {activeWorkspaces.length === 0 && !hasActiveFilter ? (
          <div className="dock-notice">{archivedWorkspaces.length ? '没有使用中的工作区，可以展开下方已归档工作区恢复，或添加项目目录。' : '还没有工作区。点上面的文件夹按钮，添加服务器上的一个项目目录。'}</div>
        ) : null}

        {archivedWorkspaces.length > 0 ? <div className="workspace-group" data-testid="archived-workspaces">
          <button type="button" className="workspace-row workspace-archive-toggle" aria-expanded={showArchivedWorkspaces} data-testid="workspace-archive-toggle" onClick={() => setShowArchivedWorkspaces(value => !value)}>
            <Icon name="archive" size={15} /><span className="name">已归档工作区（{archivedWorkspaces.length}）</span><Icon name={showArchivedWorkspaces ? 'chevronUp' : 'chevronDown'} size={14} />
          </button>
          {showArchivedWorkspaces ? archivedWorkspaces.map(workspace => <div className="workspace-row" key={workspace.id} data-testid={`workspace-${workspace.id}`} title={workspace.path}>
            <Icon name="folder" size={15} /><span className="name">{workspace.name}</span>
            <button type="button" className="icon-btn workspace-more" aria-label={`管理工作区 ${workspace.name}`} onClick={() => manageWorkspace(workspace)}><Icon name="more" size={15} /></button>
          </div>) : null}
        </div> : null}

        {archived.length > 0 ? (
          <div className="workspace-group" data-testid="archived-section">
            <div className="sidebar-section-title" style={{ paddingLeft: 10 }}>
              <span>已归档</span>
            </div>
            {archived.map((session) => <SessionRow key={session.id} session={session} depth={0} active={session.id === currentSessionId} inDock={session.id === dockSessionId} onNavigate={onNavigate} />)}
          </div>
        ) : null}
      </div>

      <div className="sidebar-bottom">
        {AGENT_IDS.map((id) => {
          const info = meta?.agents[id];
          const enabled = info !== undefined && info.installed !== false;
          let detail = enabled ? (info?.version ?? '') : info === undefined ? '未启用' : '未安装';
          let on = enabled;
          if (id === 'dsh' && enabled && dsh !== null) {
            on = dsh.connected;
            detail = dsh.connected ? (dsh.mode === 'attach' ? '已连接本机 DSH' : '已启动') : dsh.mode === 'attach' ? '未连接' : '未运行';
          }
          return (
            <div key={id} className="health-row">
              <span className={`dot ${on ? '' : 'off'}`} aria-hidden="true" />
              <span className="name">{agentText(id).name}</span>
              <span className="detail">{detail}</span>
            </div>
          );
        })}
      </div>
      {workspaceAction ? <WorkspaceActions workspace={workspaceAction} onClose={() => setWorkspaceAction(undefined)} onArchived={() => setShowArchivedWorkspaces(true)} /> : null}
    </aside>
  );
}

function SessionRow({
  session,
  depth,
  active,
  inDock,
  onNavigate,
}: {
  session: SessionMeta;
  depth: number;
  active: boolean;
  inDock: boolean;
  onNavigate: (() => void) | undefined;
}): React.ReactElement {
  const info = agentText(session.agent);
  return (
    <div className="session-list-entry" data-session-id={session.id}>
    <Link
      to="/s/$sid"
      params={{ sid: session.id }}
      search={{}}
      className={`session-row ${active ? 'active' : ''} ${inDock ? 'in-dock' : ''} ${session.archived ? 'archived' : ''}`}
      style={{ paddingLeft: 10 + Math.min(depth, 3) * 14 }}
      data-testid={session.archived ? 'archived-row' : 'session-row'}
      data-agent={session.agent}
      data-depth={depth}
      title={`${info.name} · ${session.title ?? '新会话'}`}
      onClick={() => onNavigate?.()}
    >
      {depth > 0 ? <Icon name="cornerDownRight" size={13} strokeWidth={2} className="chain" label="接续会话" /> : null}
      <AgentMark agent={session.agent} />
      <span className="session-title">{session.title ?? '新会话'}</span>
      {(store.unread.get(session.id) ?? 0) > 0 ? <span className="unread-count" aria-label={`${store.unread.get(session.id)} 条未读提醒`}>{store.unread.get(session.id)}</span> : null}
      {session.pinned === true ? <Icon name="pin" size={13} strokeWidth={2} className="pinned" label="已置顶会话" /> : null}
      <span className={`session-status status-${session.status}`}>
        {session.status === 'running' ? (
          <Spinner size={13} label="运行中" />
        ) : session.status === 'waiting' ? (
          '待处理'
        ) : session.status === 'error' ? (
          '出错'
        ) : inDock ? (
          '右栏'
        ) : (
          relativeTime(session.updatedAt)
        )}
      </span>
    </Link>
    <SessionRowMenu session={session} />
    </div>
  );
}
