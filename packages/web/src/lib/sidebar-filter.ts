import { agentText } from './agents.js';
import type { SessionMeta } from './store.js';

export type SidebarStatusFilter = 'all' | 'running' | 'attention';

export interface SidebarFilterOptions {
  query: string;
  status: SidebarStatusFilter;
  workspaceNames: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Unread counts live outside SessionMeta; callers supply a snapshot explicitly. */
  unread?: ReadonlyMap<string, number>;
}

function workspaceName(workspaceNames: SidebarFilterOptions['workspaceNames'], workspaceId: string): string {
  const lookup = workspaceNames as ReadonlyMap<string, string>;
  return typeof lookup.get === 'function'
    ? lookup.get(workspaceId) ?? ''
    : (workspaceNames as Readonly<Record<string, string>>)[workspaceId] ?? '';
}

export function isSessionRunning(session: SessionMeta): boolean {
  return session.status === 'running';
}

export function isSessionNeedsAttention(session: SessionMeta, unread = 0): boolean {
  // The store projects pending interactions into waiting; SessionMeta has no
  // pendingApproval/pendingQuestion fields. Completed sessions can still be unread.
  return session.status === 'waiting' || session.status === 'error' || unread > 0;
}

export function filterSidebarSessions(sessions: readonly SessionMeta[], { query, status, workspaceNames, unread }: SidebarFilterOptions): SessionMeta[] {
  const needle = query.trim().toLowerCase();
  return sessions.filter(session => {
    if (status === 'running' && !isSessionRunning(session)) return false;
    if (status === 'attention' && !isSessionNeedsAttention(session, unread?.get(session.id))) return false;
    if (needle === '') return true;
    const agent = agentText(session.agent).name;
    return [session.title ?? '新会话', workspaceName(workspaceNames, session.workspaceId), agent, session.agent]
      .some(value => value.toLowerCase().includes(needle));
  });
}

export function summarizeSidebarStates(sessions: readonly SessionMeta[], unread?: ReadonlyMap<string, number>): { running: number; attention: number } {
  let running = 0;
  let attention = 0;
  for (const session of sessions) {
    if (isSessionRunning(session)) running += 1;
    if (isSessionNeedsAttention(session, unread?.get(session.id))) attention += 1;
  }
  return { running, attention };
}
