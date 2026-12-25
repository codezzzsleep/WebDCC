import { useEffect, useRef, useState } from 'react';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { Icon } from './Icon.js';
import { CodexSubagentPanel } from './CodexSubagentPanel.js';
import { ClaudeTaskPanel } from './ClaudeTaskPanel.js';
import { DshSubagentPanel } from './DshSubagentPanel.js';
import { useModalFocus } from '../lib/modal-focus.js';
import { SessionResources } from './SessionResources.js';
import { SubagentModelSettings } from './SubagentModelSettings.js';
import { getSubagentViews } from '../lib/subagent-views.js';
import type { SubagentSelection } from '../lib/subagent-navigation.js';

export function hasSubagents(sessionId: string): boolean {
  const session = store.getSession(sessionId);
  const { codex, claude, events } = getSubagentViews(sessionId);
  if (session?.agent === 'codex') return codex.length > 0;
  if (session?.agent === 'claude-code') return claude.tasks.length > 0 || claude.unassignedOutputs.length > 0;
  return events.some(event => event.kind === 'tool.call' && (event.data as { name?: string }).name === 'subagent');
}

export function AgentSidePanel({ sessionId, open, mode, request, onClose, onModeChange, onJump }: {
  sessionId: string; open: boolean; mode: 'info' | 'tasks'; request?: SubagentSelection; onClose: () => void; onModeChange: (mode: 'info' | 'tasks') => void; onJump: (seq: number) => void;
}): React.ReactElement {
  useStoreVersion();
  const ref = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1023px)').matches);
  useEffect(() => { const media = window.matchMedia('(max-width: 1023px)'); const changed = (): void => setNarrow(media.matches); media.addEventListener('change', changed); return () => media.removeEventListener('change', changed); }, []);
  useModalFocus(ref, onClose, open && narrow, () => document.querySelector('[data-testid="subagents-toggle"]'));
  const session = store.getSession(sessionId);
  const { codex: children, claude: claudeView } = getSubagentViews(sessionId);
  const running = children.filter(child => child.nativeStatus === 'running').length + claudeView.tasks.filter(task => !task.ambient && task.status === 'running').length;
  const title = '会话信息';
  return <aside id="agent-inspector" ref={ref} tabIndex={-1} className={`agent-side-panel ${mode === 'tasks' ? 'subagent-reader' : ''}`} hidden={!open} data-testid="subagent-dock" data-mode={mode} aria-label={title} role={open && narrow ? 'dialog' : undefined} aria-modal={open && narrow ? true : undefined}>
    <div className="dock-head"><strong className="title">{title}</strong><span className="spacer" />
      <button type="button" className="icon-btn" onClick={onClose} aria-label={`收起${title}`} title={`收起${title}`}><Icon name="x" size={16} /></button>
    </div>
    <div className="session-info-tabs" role="tablist" aria-label="会话信息内容" onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'info' : event.key === 'End' ? 'tasks' : mode === 'info' ? 'tasks' : 'info';
      onModeChange(next); ref.current?.querySelector<HTMLButtonElement>(`[data-info-tab="${next}"]`)?.focus();
    }}>
      <button type="button" role="tab" id="session-info-tab" data-info-tab="info" aria-selected={mode === 'info'} aria-controls="session-info-content" tabIndex={mode === 'info' ? 0 : -1} onClick={() => onModeChange('info')}>文件与资源</button>
      <button type="button" role="tab" id="session-tasks-tab" data-info-tab="tasks" data-testid="tasks-toggle" aria-selected={mode === 'tasks'} aria-controls="session-tasks-content" tabIndex={mode === 'tasks' ? 0 : -1} onClick={() => onModeChange('tasks')}>子 Agent{running > 0 ? <span className="subagent-count">{running}</span> : null}</button>
    </div>
    <div id="session-info-content" className="agent-side-content" role="tabpanel" aria-labelledby="session-info-tab" hidden={mode !== 'info'}>
      {open && mode === 'info' && session !== undefined ? <SessionResources key={`${sessionId}:${session.conversation?.resetSeq ?? 0}`} sessionId={sessionId} workspaceId={session.workspaceId} agent={session.agent} resetSeq={session.conversation?.resetSeq ?? 0} onJump={onJump} /> : null}
    </div>
    <div id="session-tasks-content" className="agent-side-content" role="tabpanel" aria-labelledby="session-tasks-tab" hidden={mode !== 'tasks'}>
      {session?.agent === 'codex' ? <CodexSubagentPanel key={`${sessionId}:${session.conversation?.resetSeq ?? 0}`} sessionId={sessionId} workspaceId={session.workspaceId} children={children} parentState={store.getTurns(sessionId).at(-1)?.state} request={request} /> : null}
      {session?.agent === 'claude-code' ? <ClaudeTaskPanel key={`${sessionId}:${session.conversation?.resetSeq ?? 0}`} sessionId={sessionId} workspaceId={session.workspaceId} view={claudeView} request={request} active={open && mode === 'tasks'} /> : null}
      {session?.agent === 'dsh' ? <DshSubagentPanel key={`${sessionId}:${session.nativeId ?? ''}`} sessionId={sessionId} nativeId={session.nativeId} active={open && mode === 'tasks'} /> : null}
      {session?.agent !== 'dsh' && children.length === 0 && claudeView.tasks.length === 0 && claudeView.unassignedOutputs.length === 0 ? <p className="dock-notice">此会话尚无子 Agent。</p> : null}
      {open && mode === 'tasks' && session?.agent === 'codex' ? <SubagentModelSettings key={sessionId} sessionId={sessionId} mainModel={session.model} /> : null}
    </div>
  </aside>;
}
