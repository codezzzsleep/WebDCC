export interface SessionDocumentTitleInput {
  title: string | null | undefined;
  state: string | null | undefined;
  pendingApprovals: number;
  pendingQuestions: number;
}

export function formatSessionDocumentTitle({ title, state, pendingApprovals, pendingQuestions }: SessionDocumentTitleInput): string {
  const sessionTitle = title?.trim() || '新会话';
  const prefix = pendingApprovals > 0 || pendingQuestions > 0 || state === 'waiting'
    ? '🟡 '
    : state === 'error' || state === 'failed'
      ? '🔴 '
      : state === 'running' || state === 'starting'
        ? '🟢 '
        : '';
  return `${prefix}${sessionTitle} · WebDCC`;
}
