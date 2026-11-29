import { currentClaudeTaskViews, currentCodexSubagents } from '@webdcc/protocol';
import { useEffect, useRef, useState } from 'react';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { Icon } from './Icon.js';
import { CodexSubagentPanel } from './CodexSubagentPanel.js';
import { ClaudeTaskPanel } from './ClaudeTaskPanel.js';
import { DshSubagentPanel } from './DshSubagentPanel.js';
import { useModalFocus } from '../lib/modal-focus.js';

export function hasSubagents(sessionId: string): boolean {
  const session = store.getSession(sessionId);
  const events = store.getConversationEvents(sessionId);
  if (session?.agent === 'codex') return currentCodexSubagents(events).length > 0;
  if (session?.agent === 'claude-code') {
    const view = currentClaudeTaskViews(events, store.getHot(sessionId));
    return view.tasks.length > 0 || view.unassignedOutputs.length > 0;
  }
  return events.some(event => event.kind === 'tool.call' && (event.data as { name?: string }).name === 'subagent');
}

export function AgentSidePanel({ sessionId, open, onClose }: { sessionId: string; open: boolean; onClose: () => void }): React.ReactElement {
  useStoreVersion();
  const ref = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1023px)').matches);
  useEffect(() => { const media = window.matchMedia('(max-width: 1023px)'); const changed = (): void => setNarrow(media.matches); media.addEventListener('change', changed); return () => media.removeEventListener('change', changed); }, []);
  useModalFocus(ref, onClose, open && narrow, () => document.querySelector('[data-testid="subagents-toggle"]'));
  const session = store.getSession(sessionId);
  const children = currentCodexSubagents(store.getConversationEvents(sessionId));
  const claudeView = currentClaudeTaskViews(session?.agent === 'claude-code' ? store.getConversationEvents(sessionId) : [], session?.agent === 'claude-code' ? store.getHot(sessionId) : []);
  return <aside ref={ref} tabIndex={-1} className="dock agent-side-panel" hidden={!open} data-testid="subagent-dock" aria-label="子 Agent" role={narrow ? 'dialog' : undefined} aria-modal={open && narrow ? true : undefined}>
    <div className="dock-head"><Icon name="tool" size={16} /><strong className="title">子 Agent</strong><span className="spacer" />
      <button type="button" className="icon-btn" onClick={onClose} aria-label="收起子 Agent" title="收起子 Agent"><Icon name="x" size={16} /></button>
    </div>
    <div className="agent-side-content">
      {session?.agent === 'codex' ? <CodexSubagentPanel key={sessionId} sessionId={sessionId} workspaceId={session.workspaceId} children={children} parentState={store.getTurns(sessionId).at(-1)?.state} /> : null}
      {session?.agent === 'claude-code' ? <ClaudeTaskPanel sessionId={sessionId} view={claudeView} /> : null}
      {session?.agent === 'dsh' ? <DshSubagentPanel key={`${sessionId}:${session.nativeId ?? ''}`} sessionId={sessionId} nativeId={session.nativeId} /> : null}
      {session?.agent !== 'dsh' && children.length === 0 && claudeView.tasks.length === 0 && claudeView.unassignedOutputs.length === 0 ? <p className="dock-notice">此会话尚无子 Agent。</p> : null}
    </div>
  </aside>;
}
