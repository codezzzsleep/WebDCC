import { expect, it } from 'vitest';
import { formatSessionDocumentTitle } from './document-title.js';

it('prioritizes pending approvals, questions, and waiting state', () => {
  expect(formatSessionDocumentTitle({ title: 'Review', state: 'running', pendingApprovals: 1, pendingQuestions: 0 })).toBe('🟡 Review · WebDCC');
  expect(formatSessionDocumentTitle({ title: 'Question', state: 'completed', pendingApprovals: 0, pendingQuestions: 2 })).toBe('🟡 Question · WebDCC');
  expect(formatSessionDocumentTitle({ title: 'Waiting', state: 'waiting', pendingApprovals: 0, pendingQuestions: 0 })).toBe('🟡 Waiting · WebDCC');
});

it('marks running and error sessions with compact symbols', () => {
  for (const state of ['running', 'starting']) {
    expect(formatSessionDocumentTitle({ title: 'Build', state, pendingApprovals: 0, pendingQuestions: 0 })).toBe('🟢 Build · WebDCC');
  }
  for (const state of ['error', 'failed']) {
    expect(formatSessionDocumentTitle({ title: 'Crash', state, pendingApprovals: 0, pendingQuestions: 0 })).toBe('🔴 Crash · WebDCC');
  }
});

it('uses the plain title for other states and falls back when the title is empty', () => {
  expect(formatSessionDocumentTitle({ title: 'Done', state: 'completed', pendingApprovals: 0, pendingQuestions: 0 })).toBe('Done · WebDCC');
  expect(formatSessionDocumentTitle({ title: '', state: 'idle', pendingApprovals: 0, pendingQuestions: 0 })).toBe('新会话 · WebDCC');
});
