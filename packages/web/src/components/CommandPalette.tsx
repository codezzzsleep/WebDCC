import { useEffect, useMemo, useRef, useState } from 'react';
import { agentText } from '../lib/agents.js';
import { relativeTime } from '../lib/format.js';
import { useModalFocus } from '../lib/modal-focus.js';
import { store } from '../lib/store.js';
import { applyTheme, readTheme, subscribeTheme } from '../lib/theme.js';
import { useAppData } from '../lib/appData.js';
import { useStoreVersion } from '../lib/hooks.js';

export type CommandPalettePath = '/new' | '/settings/providers' | '/settings/watchdog' | '/settings/extensions' | '/settings/diagnostics';
interface Item { id: string; group: string; title: string; detail: string; keywords: string; shortcut?: string; run: () => void; }
interface Props {
  open: boolean; collapsed: boolean; mobile: boolean; onClose: () => void;
  onNavigate: (path: CommandPalettePath) => void; onOpenSession: (id: string) => void;
  onToggleSidebar: () => void; onOpenShortcuts: () => void;
}

export function CommandPalette({ open, collapsed, mobile, onClose, onNavigate, onOpenSession, onToggleSidebar, onOpenShortcuts }: Props): React.ReactElement | null {
  if (!open) return null;
  return <OpenCommandPalette
    collapsed={collapsed}
    mobile={mobile}
    onClose={onClose}
    onNavigate={onNavigate}
    onOpenSession={onOpenSession}
    onToggleSidebar={onToggleSidebar}
    onOpenShortcuts={onOpenShortcuts}
  />;
}

function OpenCommandPalette({ collapsed, mobile, onClose, onNavigate, onOpenSession, onToggleSidebar, onOpenShortcuts }: Omit<Props, 'open'>): React.ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  const { workspaces } = useAppData();
  const storeVersion = useStoreVersion();
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | undefined>();
  const [theme, setTheme] = useState(readTheme);
  useModalFocus(dialogRef, onClose, true);
  useEffect(() => subscribeTheme(() => setTheme(readTheme())), []);
  const items = useMemo<Item[]>(() => {
    const names = new Map(workspaces.map(workspace => [workspace.id, workspace.name]));
    const sessions: Item[] = store.getSessions().filter(session => session.archived !== true).map(session => {
      const agent = agentText(session.agent).name;
      const workspace = names.get(session.workspaceId) ?? '未知工作区';
      return { id: 'session:' + session.id, group: '会话', title: session.title?.trim() || '新会话', detail: workspace + ' · ' + agent + ' · ' + relativeTime(session.updatedAt), keywords: (session.title ?? '') + ' ' + workspace + ' ' + agent, run: () => onOpenSession(session.id) };
    });
    const actions: Item[] = [
      { id: 'new', group: '快捷操作', title: '新会话', detail: '创建一个新会话', keywords: 'new session', shortcut: 'Alt+N', run: () => onNavigate('/new') },
      { id: 'theme', group: '快捷操作', title: theme === 'dark' ? '切换亮色主题' : '切换暗色主题', detail: '更改界面外观', keywords: '主题 亮色 暗色 theme', run: () => { const next = theme === 'dark' ? 'light' : 'dark'; applyTheme(next); setTheme(next); } },
      { id: 'sidebar', group: '快捷操作', title: mobile ? (store.drawerOpen ? '收起侧边栏' : '展开侧边栏') : (collapsed ? '展开侧边栏' : '收起侧边栏'), detail: '显示或隐藏会话侧边栏', keywords: '侧栏 sidebar', shortcut: 'Ctrl+B', run: onToggleSidebar },
      { id: 'providers', group: '快捷操作', title: 'Agent 与 Provider', detail: '管理 Agent、Provider 与模型', keywords: 'agent provider 模型', run: () => onNavigate('/settings/providers') },
      { id: 'watchdog', group: '快捷操作', title: 'Watchdog 看门狗', detail: '查看会话监控', keywords: 'watchdog 看门狗', run: () => onNavigate('/settings/watchdog') },
      { id: 'extensions', group: '快捷操作', title: '扩展与交付', detail: '管理扩展和交付能力', keywords: '扩展 交付 extensions', run: () => onNavigate('/settings/extensions') },
      { id: 'diagnostics', group: '快捷操作', title: '诊断信息', detail: '查看运行诊断', keywords: '诊断 diagnostics', run: () => onNavigate('/settings/diagnostics') },
      { id: 'shortcuts', group: '快捷操作', title: '快捷键说明', detail: '查看全局与编辑器快捷键', keywords: '快捷键 help keyboard', shortcut: '?', run: onOpenShortcuts },
    ];
    return [...actions, ...sessions];
  }, [workspaces, storeVersion, collapsed, mobile, onNavigate, onOpenSession, onOpenShortcuts, onToggleSidebar, theme]);
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return needle === '' ? items : items.filter(item => (item.title + ' ' + item.detail + ' ' + item.keywords).toLocaleLowerCase().includes(needle));
  }, [items, query]);
  const active = visible.find(item => item.id === activeId) ?? visible[0];
  const activeIndex = active === undefined ? -1 : visible.indexOf(active);
  const grouped = useMemo(() => {
    const result = new Map<string, Item[]>();
    for (const item of visible) {
      const group = result.get(item.group);
      if (group === undefined) result.set(item.group, [item]);
      else group.push(item);
    }
    return result;
  }, [visible]);
  useEffect(() => {
    if (active !== undefined && active.id !== activeId) setActiveId(active.id);
    if (active === undefined && activeId !== undefined) setActiveId(undefined);
  }, [active, activeId]);
  const select = (item: Item): void => { if (mobile) store.setDrawer(false); onClose(); item.run(); };
  const setActiveIndex = (index: number): void => setActiveId(visible[index]?.id);
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      setActiveIndex(event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : visible.length === 0 ? 0 : (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length);
    } else if (event.key === 'Enter' && active !== undefined) { event.preventDefault(); select(active); }
  };
  const listboxId = 'command-palette-results';
  return <div className="command-palette-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialogRef} className="command-palette" role="dialog" aria-modal="true" aria-label="命令面板" tabIndex={-1}>
      <div className="command-palette-search"><span aria-hidden="true">⌕</span><input autoFocus role="combobox" aria-expanded="true" aria-controls={listboxId} aria-activedescendant={active === undefined ? undefined : `command-palette-option-${active.id}`} value={query} onChange={event => { setQuery(event.target.value); setActiveIndex(0); }} onKeyDown={onKeyDown} placeholder="搜索会话和操作…" aria-label="搜索会话和操作" /><kbd className="command-palette-kbd">ESC</kbd></div>
      <div id={listboxId} className="command-palette-list" role="listbox" aria-label="搜索结果">{visible.length === 0 ? <div className="command-palette-empty">没有匹配结果</div> : [...grouped.entries()].map(([group, groupItems]) => <section className="command-palette-group" key={group} aria-label={group}><div className="command-palette-group-title">{group}</div>{groupItems.map(item => { const selected = active?.id === item.id; return <button id={`command-palette-option-${item.id}`} ref={element => { if (selected) element?.scrollIntoView({ block: 'nearest' }); }} tabIndex={-1} type="button" role="option" aria-selected={selected} key={item.id} className={'command-palette-item' + (selected ? ' active' : '')} onMouseEnter={() => setActiveId(item.id)} onClick={() => select(item)}><span className="command-palette-item-copy"><strong>{item.title}</strong><small>{item.detail}</small></span>{item.shortcut ? <kbd className="command-palette-kbd">{item.shortcut}</kbd> : null}</button>; })}</section>)}</div>
      <div className="command-palette-footer"><span>↑↓ 导航</span><span>Enter 打开</span><span>Esc 关闭</span></div>
    </div>
  </div>;
}

const shortcutRows = [
  ['全局', '打开 / 关闭命令面板', 'Ctrl/Cmd+K'], ['全局', '展开 / 收起侧边栏', 'Ctrl/Cmd+B'], ['全局', '新建会话', 'Alt+N'], ['全局', '打开快捷键说明', '?'],
  ['时间线', '搜索当前时间线', 'Ctrl/Cmd+Shift+F'], ['编辑器', '保存当前编辑', 'Ctrl/Cmd+S'], ['输入框', '浏览空输入框中的历史消息', '↑ / ↓'], ['输入框', '发送 / 插入换行', 'Enter / Shift+Enter'],
];

export function ShortcutsModal({ open, onClose }: { open: boolean; onClose: () => void }): React.ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose, open);
  if (!open) return null;
  return <div className="command-palette-backdrop shortcuts-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><div ref={dialogRef} className="shortcuts-modal" role="dialog" aria-modal="true" aria-label="快捷键说明" tabIndex={-1}><header><div><h2>快捷键说明</h2><p>使用键盘更快地浏览 WebDCC</p></div><button type="button" className="btn small" onClick={onClose} aria-label="关闭快捷键说明">关闭</button></header><div className="shortcuts-grid">{shortcutRows.map(([group, label, key]) => <div className="shortcuts-row" key={group + ':' + label}><span className="shortcuts-group">{group}</span><span>{label}</span><kbd className="command-palette-kbd">{key}</kbd></div>)}</div></div></div>;
}
