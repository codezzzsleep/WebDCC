export interface SessionDocumentTitleInput {
  title: string | null | undefined;
  state: string | null | undefined;
  pendingApprovals: number;
  pendingQuestions: number;
}

export function formatSessionDocumentTitle({ title, state, pendingApprovals, pendingQuestions }: SessionDocumentTitleInput): string {
  const sessionTitle = title?.trim() || '新会话';
  const prefix = pendingApprovals > 0 || pendingQuestions > 0
    ? '[待确认] '
    : state === 'running' || state === 'starting' || state === 'waiting'
      ? '[运行中] '
      : '';
  return `${prefix}${sessionTitle} · WebDCC`;
}
