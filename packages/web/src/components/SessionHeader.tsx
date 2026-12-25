import { useEffect, useRef, useState } from 'react';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { agentText } from '../lib/agents.js';
import { useAppData } from '../lib/appData.js';
import { AgentMark } from './AgentMark.js';
import { Icon } from './Icon.js';
import { useModalFocus } from '../lib/modal-focus.js';
import { NativeControls } from './NativeControls.js';
import { api } from '../lib/api.js';
import { codexDeepLink, sessionLink, sessionReferenceLinkText } from '../lib/session-reference.js';
import { SessionActionItems } from './SessionActions.js';
import { formatSessionDocumentTitle } from '../lib/document-title.js';

interface SessionHeaderProps {
  sessionId: string;
  dockSessionId: string | null;
  onOpenDockSession: (sessionId: string) => void;
  onOpenFiles: () => void;
  agentsOpen: boolean;
  onToggleAgents: () => void;
  onOpenArtifacts: () => void;
}

export function SessionHeader({ sessionId, dockSessionId, onOpenDockSession, onOpenFiles, agentsOpen, onToggleAgents, onOpenArtifacts }: SessionHeaderProps): React.ReactElement {
  useStoreVersion();
  const { providers } = useAppData();
  const session = store.getSession(sessionId);
  const interactionEvents = store.getConversationEvents(sessionId);
  const pendingApprovalIds = new Set<string>();
  const questionStates = new Map<string, string | undefined>();
  for (const event of interactionEvents) {
    if (event.kind === 'approval.request') pendingApprovalIds.add((event.data as { approvalId: string }).approvalId);
    if (event.kind === 'approval.resolved') pendingApprovalIds.delete((event.data as { approvalId: string }).approvalId);
    if (event.kind === 'question') {
      const question = event.data as { questionId: string; status?: string };
      questionStates.set(question.questionId, question.status);
    }
  }
  const pendingApprovals = pendingApprovalIds.size;
  const pendingQuestions = [...questionStates.values()].filter(status => status !== 'answered' && status !== 'skipped').length;
  useEffect(() => {
    document.title = formatSessionDocumentTitle({ title: session?.title, state: session?.status, pendingApprovals, pendingQuestions });
    return () => { document.title = 'WebDCC'; };
  }, [sessionId, session?.title, session?.status, pendingApprovals, pendingQuestions]);
  const [renaming, setRenaming] = useState(false);
  const [headerCollapsed, setHeaderCollapsed] = useState(() => {
    try { return window.localStorage.getItem('wdcc:header-collapsed') === '1'; } catch { return false; }
  });
  const toggleHeaderCollapsed = (): void => {
    setHeaderCollapsed(prev => {
      const next = !prev;
      try { window.localStorage.setItem('wdcc:header-collapsed', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };
  const [draft, setDraft] = useState('');
  const renameSubmitting = useRef(false);
  const renameComposing = useRef(false);
  const [nativeOpen, setNativeOpen] = useState(false);
  const requestedNativeCommand = store.getNativeCommandRequest(sessionId);
  useEffect(() => { if (requestedNativeCommand !== undefined) setNativeOpen(true); }, [sessionId, requestedNativeCommand?.id]);
  const [menu, setMenu] = useState<'more' | 'dock' | null>(null);
  const [copying, setCopying] = useState(false);
  const [copyNotice, setCopyNotice] = useState<{ text: string; error?: boolean }>();
  useEffect(() => {
    if (copyNotice === undefined || copyNotice.error === true) return;
    const timer = setTimeout(() => setCopyNotice(undefined), 3000);
    return () => clearTimeout(timer);
  }, [copyNotice, sessionId]);
  const [manualCopy, setManualCopy] = useState<string>();
  const actionsRef = useRef<HTMLDivElement>(null);
  const copyDialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(copyDialogRef, () => setManualCopy(undefined), manualCopy !== undefined, () => actionsRef.current?.querySelector<HTMLElement>('[data-testid="session-more"]') ?? null);
  const copySource = useRef({ sessionId, generation: 0 });
  copySource.current.sessionId = sessionId;
  useEffect(() => {
    copySource.current.generation++;
    setCopying(false); setCopyNotice(undefined); setManualCopy(undefined);
    setMenu(null); setRenaming(false); setDraft(''); setNativeOpen(false);
    renameSubmitting.current = false;
    return () => { copySource.current.generation++; };
  }, [sessionId]);
  const nativeDialogRef = useRef<HTMLDivElement>(null);
  const agent = session?.agent ?? 'dsh';
  const provider = providers.find((item) => item.id === session?.providerId);
  const modelText = [provider?.name, session?.model].filter((part) => part !== undefined && part !== '').join(' · ');
  const copy = async (kind: 'web' | 'native' | 'deep' | 'reference'): Promise<void> => {
    if (copying) return;
    const sourceId = sessionId, generation = ++copySource.current.generation;
    const current = (): boolean => copySource.current.sessionId === sourceId && copySource.current.generation === generation;
    setCopying(true); setCopyNotice(undefined); setManualCopy(undefined);
    const value = (async () => {
      if (kind === 'web') return sessionLink(location.origin, sourceId);
      if (kind === 'reference') return sessionReferenceLinkText(location.origin, await api.copySessionReference(sourceId));
      const source = await api.sessionReferenceIdentity(sourceId);
      if (!source.nativeId) throw new Error('原生会话尚未建立，暂时没有 Session ID');
      if (kind === 'deep' && source.agent !== 'codex') throw new Error('此会话没有 Codex Deep Link');
      return kind === 'deep' ? codexDeepLink(source.nativeId) : source.nativeId;
    })().then(text => {
      if (!current()) throw new Error('会话已切换，请在来源会话重新复制');
      return text;
    });
    // Safari requires clipboard.write during the user gesture; the promised
    // Blob can wait for the authenticated reference preparation afterwards.
    void value.catch(() => undefined);
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': value.then(text => new Blob([text], { type: 'text/plain' })) })]);
      } else {
        const text = await value;
        if (!navigator.clipboard?.writeText) throw new Error('浏览器未开放剪贴板');
        await navigator.clipboard.writeText(text);
      }
      if (current()) {
        setMenu(null);
        setCopyNotice({ text: kind === 'reference' ? '会话引用已复制，记录在后台准备' : kind === 'native' ? '原生 Session ID 已复制' : kind === 'deep' ? 'Deep Link 已复制' : '会话链接已复制' });
      }
    } catch (cause) {
      let preparationError: unknown;
      const text = await value.catch(error => { preparationError = error; return undefined; });
      if (current()) {
        const error = preparationError ?? cause;
        setCopyNotice({ text: text === undefined ? (error instanceof Error ? error.message : String(error)) : '复制未完成，请在下方选中并复制', error: true });
        setManualCopy(text); if (text !== undefined) setMenu(null);
      }
    } finally { if (current()) setCopying(false); }
  };
  useEffect(() => {
    if (!nativeOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    const dialog = nativeDialogRef.current;
    dialog?.querySelector<HTMLButtonElement>('button')?.focus();
    const key = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { event.preventDefault(); setNativeOpen(false); return; }
      if (event.key !== 'Tab' || !dialog) return;
      const entries = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary')].filter(element => element.getClientRects().length > 0);
      const first = entries[0]; const last = entries.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); previous?.focus(); };
  }, [nativeOpen]);

  useEffect(() => {
    if (menu === null) return;
    const trigger = actionsRef.current?.querySelector<HTMLButtonElement>(`[data-testid="${menu === 'more' ? 'session-more' : 'dock-toggle'}"]`);
    const onDown = (event: MouseEvent): void => {
      if (actionsRef.current !== null && !actionsRef.current.contains(event.target as Node)) setMenu(null);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenu(null);
      trigger?.focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const siblings = store
    .getSessions()
    .filter((item) => item.workspaceId === session?.workspaceId && item.id !== sessionId && item.archived !== true);
  const relation = (id: string, parentId: string | undefined): string => {
    if (id === session?.parentId) return '上一棒';
    if (parentId === sessionId) return '下一棒';
    return '';
  };
  siblings.sort((a, b) => {
    const ra = relation(a.id, a.parentId) === '' ? 1 : 0;
    const rb = relation(b.id, b.parentId) === '' ? 1 : 0;
    return ra - rb || b.updatedAt.localeCompare(a.updatedAt);
  });

  if (headerCollapsed) {
    return (
      <header className="session-header collapsed" data-testid="session-header" style={{ minHeight: 0, height: 0, padding: 0, borderBottom: 'none', position: 'relative', overflow: 'visible' }}>
        <button
          type="button"
          className="icon-btn"
          aria-label="展开顶栏"
          title="展开顶栏"
          onClick={toggleHeaderCollapsed}
          style={{ position: 'absolute', top: 6, right: 12, zIndex: 20, background: 'var(--bg)', border: '1px solid var(--border-l1)', borderRadius: 999, boxShadow: '0 1px 4px rgba(0,0,0,0.08)' }}
        >
          <Icon name="chevronDown" size={16} />
        </button>
      </header>
    );
  }

  return (
    <header className="session-header" data-testid="session-header">
      <div className="session-header-row">
        <button type="button" className="icon-btn drawer-toggle" data-testid="drawer-toggle" aria-label="会话列表" onClick={() => store.setDrawer(true)}>
          <Icon name="menu" size={18} />
        </button>
        {renaming ? (
          <form
            style={{ flex: '1 1 auto', maxWidth: 420 }}
            onSubmit={(event) => {
              event.preventDefault();
              if (renameComposing.current || renameSubmitting.current) return;
              renameSubmitting.current = true;
              if (draft.trim() !== '') store.rename(sessionId, draft.trim());
              setRenaming(false);
            }}
          >
            <label className="visually-hidden" htmlFor="rename-input">
              会话标题
            </label>
            <input id="rename-input" autoFocus value={draft} onChange={(event) => setDraft(event.target.value)} onCompositionStart={() => { renameComposing.current = true; }} onCompositionEnd={() => { renameComposing.current = false; }} onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || renameComposing.current)) event.preventDefault(); }} onBlur={() => { setRenaming(false); renameSubmitting.current = false; }} className="text-input" />
          </form>
        ) : (
          <button
            type="button"
            className="session-title-button"
            data-testid="session-title"
            onClick={() => {
              setDraft(session?.title ?? '');
              setRenaming(true);
            }}
            title="点击改名"
          >
            {session?.title ?? '新会话'}
          </button>
        )}
        {session?.agent ? (
          <span className="harness-chip" title={`${agentText(agent).name}${modelText === '' ? '' : ` · ${modelText}`}`} data-testid="harness-chip">
            <AgentMark agent={agent} />
            <span className="agent-name">{agentText(agent).name}</span>
            {modelText === '' ? null : <span className="chip-model">· {modelText}</span>}
          </span>
        ) : null}
        <span className="spacer" />
        <div className="header-actions" ref={actionsRef}>
          <button type="button" className="btn ghost" aria-expanded={nativeOpen} onClick={() => setNativeOpen(value => !value)}>原生控制</button>
          <button type="button" className="btn ghost" onClick={onOpenArtifacts} aria-label="成果" data-testid="open-artifacts"><Icon name="fileText" /><span className="label">成果</span></button>
          {nativeOpen ? <div ref={nativeDialogRef} role="dialog" aria-modal="true" aria-label="原生控制台" className="native-control-dialog" style={{ position: 'fixed', inset: '5vh 5vw', zIndex: 100, background: 'var(--bg)', color: 'var(--text-primary)', overflowY: 'auto', border: '1px solid var(--border-l1)', borderRadius: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: 16 }}><strong>原生控制台</strong><button type="button" className="btn" onClick={() => setNativeOpen(false)}>关闭</button></div>
            <NativeControls key={sessionId} sessionId={sessionId} agent={session?.agent === 'claude-code' ? 'claude-code' : undefined} initialCommand={store.getNativeCommandRequest(sessionId)?.line} />
          </div> : null}
          <span className="menu-anchor">
            <button
              type="button"
              className={`btn ghost ${dockSessionId !== null ? 'active' : ''}`}
              aria-label="并排对照会话"
              aria-haspopup="menu"
              aria-expanded={menu === 'dock'}
              onClick={() => setMenu(menu === 'dock' ? null : 'dock')}
              title="在右侧并排打开另一个会话"
              data-testid="dock-toggle"
            >
              <Icon name="columns" />
              <span className="label">并排</span>
            </button>
            {menu === 'dock' ? (
              <div className="menu down right" role="menu" style={{ width: 320 }}>
                <div className="menu-group-title">在右侧并排打开（同一工作区）</div>
                {siblings.length === 0 ? <div className="menu-note">同一工作区还没有其他会话</div> : null}
                {siblings.slice(0, 12).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      setMenu(null);
                      onOpenDockSession(item.id);
                    }}
                  >
                    <AgentMark agent={item.agent} />
                    <span className="menu-item-body">
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title ?? '新会话'}</span>
                    </span>
                    <span className="menu-item-sub">{relation(item.id, item.parentId) || agentText(item.agent).name}</span>
                  </button>
                ))}
                <div className="menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setMenu(null);
                    onOpenFiles();
                  }}
                >
                  <Icon name="folder" />
                  工作区文件
                </button>
              </div>
            ) : null}
          </span>
          <span className="menu-anchor">
            <button type="button" className="icon-btn" aria-label="更多" data-testid="session-more" aria-haspopup="menu" aria-expanded={menu === 'more'} onClick={() => setMenu(menu === 'more' ? null : 'more')}>
              <Icon name="more" size={18} />
            </button>
            {menu === 'more' ? (
              <div className="menu down right" role="menu" style={{ width: 200 }}>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setDraft(session?.title ?? '');
                    setRenaming(true);
                    setMenu(null);
                  }}
                >
                  <Icon name="edit" />
                  重命名
                </button>
                {session ? <SessionActionItems session={session} onSelect={() => setMenu(null)} /> : null}
                <a role="menuitem" className="menu-item" href={`/api/sessions/${sessionId}/export`} download onClick={() => setMenu(null)}>
                  <Icon name="fileText" />
                  导出会话
                </a>
                <a role="menuitem" className="menu-item" href={`/api/sessions/${sessionId}/trace?format=jsonl`} download onClick={() => setMenu(null)}>
                  <Icon name="fileText" />
                  下载真实交互轨迹
                </a>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  disabled={copying}
                  onClick={() => void copy('web')}
                >
                  <Icon name="link" />
                  复制链接
                </button>
                <button type="button" role="menuitem" className="menu-item" disabled={copying || !session?.nativeId}
                  title={session?.nativeId ? '复制此 Agent 的原生会话身份' : '原生会话尚未建立'} onClick={() => void copy('native')}>
                  <Icon name="copy" />复制原生 Session ID
                </button>
                {agent === 'codex' ? <button type="button" role="menuitem" className="menu-item" disabled={copying || !session?.nativeId}
                  title="在 Codex 桌面应用中打开此原生会话" onClick={() => void copy('deep')}>
                  <Icon name="link" />复制 Deep Link
                </button> : null}
                <button type="button" role="menuitem" className="menu-item" disabled={copying} data-testid="copy-session-reference"
                  title="复制身份、链接和可读取的上下文索引，完整记录在后台准备"
                  onClick={() => void copy('reference')}>
                  <Icon name="copy" /><span className="menu-item-body">{copying ? '正在准备复制…' : '复制会话引用'}<span className="menu-item-sub">复制链接与读取入口，记录后台准备</span></span>
                </button>
              </div>
            ) : null}
          </span>
          <button type="button" className="icon-btn" aria-label="收起顶栏" title="收起顶栏" onClick={toggleHeaderCollapsed}>
            <Icon name="chevronUp" size={16} />
          </button>
          <button type="button" className={`btn ghost agent-inspector-toggle ${agentsOpen ? 'active' : ''}`} aria-label="会话信息" aria-expanded={agentsOpen} aria-controls="agent-inspector" onClick={onToggleAgents} title="会话信息" data-testid="subagents-toggle"><Icon name="informationList" size={18} /><span className="label">会话信息</span></button>
        </div>
      </div>
      {copyNotice ? <div className="session-copy-notice session-toast" role={copyNotice.error ? 'alert' : 'status'}>{copyNotice.text}</div> : null}
      {manualCopy !== undefined ? <div className="modal-backdrop" onClick={() => setManualCopy(undefined)}>
        <div ref={copyDialogRef} tabIndex={-1} className="modal" role="dialog" aria-modal="true" aria-label="手动复制会话信息" onClick={event => event.stopPropagation()}>
          <h2>复制会话信息</h2>
          <label htmlFor="session-reference-copy">选中以下内容后复制</label>
          <textarea id="session-reference-copy" className="text-input" rows={8} style={{ width: '100%', resize: 'vertical' }}
            readOnly autoFocus value={manualCopy} onFocus={event => event.currentTarget.select()} />
          <div className="modal-actions"><button type="button" className="btn" onClick={() => setManualCopy(undefined)}>关闭</button></div>
        </div>
      </div> : null}
    </header>
  );
}

/** 接续会话顶部的"接续自…" */
export function RelayBar({ sessionId, onOpen, onCompare }: { sessionId: string; onOpen: (id: string) => void; onCompare: (id: string) => void }): React.ReactElement | null {
  useStoreVersion();
  const session = store.getSession(sessionId);
  const parentId = session?.parentId;
  useEffect(() => {
    if (parentId !== undefined && store.getSession(parentId) === undefined) void store.ensureSession(parentId);
  }, [parentId]);
  if (parentId === undefined) return null;
  const parent = store.getSession(parentId);
  return (
    <div className="relay-bar" data-testid="relay-bar">
      <Icon name="cornerDownRight" size={14} strokeWidth={2} />
      <span style={{ flex: '0 0 auto' }}>{session?.handoffKind === 'native-fork' ? '分叉自' : '接续自'}</span>
      <button type="button" className="link" onClick={() => onOpen(parentId)}>
        {parent?.title ?? '上一个会话'}
      </button>
      {parent === undefined ? null : <span style={{ flex: '0 0 auto' }}>· {agentText(parent.agent).name}</span>}
      <button type="button" className="compare" onClick={() => onCompare(parentId)}>
        在右侧对照
      </button>
    </div>
  );
}
