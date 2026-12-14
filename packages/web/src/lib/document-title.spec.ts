import { expect, it } from 'vitest';
import { formatSessionDocumentTitle } from './document-title.js';

it('prioritizes pending approvals and questions', () => {
  expect(formatSessionDocumentTitle({ title: 'Review', state: 'running', pendingApprovals: 1, pendingQuestions: 0 })).toBe('[待确认] Review · WebDCC');
  expect(formatSessionDocumentTitle({ title: 'Question', state: 'completed', pendingApprovals: 0, pendingQuestions: 2 })).toBe('[待确认] Question · WebDCC');
});

it('marks running, starting, and waiting sessions', () => {
  for (const state of ['running', 'starting', 'waiting']) {
    expect(formatSessionDocumentTitle({ title: 'Build', state, pendingApprovals: 0, pendingQuestions: 0 })).toBe('[运行中] Build · WebDCC');
  }
});

it('uses the plain title for other states and falls back when the title is empty', () => {
  expect(formatSessionDocumentTitle({ title: 'Done', state: 'completed', pendingApprovals: 0, pendingQuestions: 0 })).toBe('Done · WebDCC');
  expect(formatSessionDocumentTitle({ title: '', state: 'idle', pendingApprovals: 0, pendingQuestions: 0 })).toBe('新会话 · WebDCC');
});
