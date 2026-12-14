import { describe, expect, it } from 'vitest';
import type { SessionMeta } from './store.js';
import { filterSidebarSessions, isSessionNeedsAttention, isSessionRunning, summarizeSidebarStates } from './sidebar-filter.js';

function session(id: string, values: Partial<SessionMeta> = {}): SessionMeta {
  return { id, workspaceId: 'ws-1', agent: 'codex', status: 'idle', updatedAt: '2026-01-01T00:00:00.000Z', ...values };
}

const workspaces = new Map([['ws-1', 'Frontend'], ['ws-2', 'Research Lab']]);

describe('sidebar session state helpers', () => {
  it('recognizes only running sessions', () => {
    expect(isSessionRunning(session('running', { status: 'running' }))).toBe(true);
    expect(isSessionRunning(session('idle'))).toBe(false);
    expect(isSessionRunning(session('waiting', { status: 'waiting' }))).toBe(false);
    expect(isSessionRunning(session('error', { status: 'error' }))).toBe(false);
  });

  it('recognizes waiting and errored sessions as needing attention', () => {
    expect(isSessionNeedsAttention(session('waiting', { status: 'waiting' }))).toBe(true);
    expect(isSessionNeedsAttention(session('error', { status: 'error' }))).toBe(true);
    expect(isSessionNeedsAttention(session('running', { status: 'running' }))).toBe(false);
    expect(isSessionNeedsAttention(session('idle'))).toBe(false);
  });

  it('includes unread sessions without inventing fields on SessionMeta', () => {
    expect(isSessionNeedsAttention(session('idle'), 2)).toBe(true);
    expect(isSessionNeedsAttention(session('running', { status: 'running' }), 1)).toBe(true);
    expect(isSessionNeedsAttention(session('idle'), 0)).toBe(false);
    expect(isSessionNeedsAttention(session('idle'), -1)).toBe(false);
  });

  it('summarizes each running and attention session once', () => {
    expect(summarizeSidebarStates([
      session('idle'), session('running', { status: 'running' }),
      session('waiting', { status: 'waiting' }), session('error', { status: 'error' }),
    ])).toEqual({ running: 1, attention: 2 });
  });

  it('counts unread attention once and permits running and attention to overlap', () => {
    expect(summarizeSidebarStates([
      session('running', { status: 'running' }), session('waiting', { status: 'waiting' }), session('idle'),
    ], new Map([['running', 3], ['waiting', 4], ['idle', 2], ['missing', 9]]))).toEqual({ running: 1, attention: 3 });
    expect(summarizeSidebarStates([])).toEqual({ running: 0, attention: 0 });
  });
});

describe('filterSidebarSessions', () => {
  const sessions = [
    session('title', { title: 'Deploy the dashboard' }),
    session('workspace', { workspaceId: 'ws-2', title: 'Untitled' }),
    session('agent', { agent: 'claude-code', title: 'Untitled' }),
    session('fallback-title', { title: undefined }),
    session('running', { status: 'running', title: 'Live task' }),
    session('waiting', { status: 'waiting', title: 'Review task' }),
    session('error', { status: 'error', title: 'Failed task' }),
  ];

  it('returns all sessions for an empty query and all status', () => {
    expect(filterSidebarSessions(sessions, { query: '  ', status: 'all', workspaceNames: workspaces })).toEqual(sessions);
  });

  it('matches titles case-insensitively and trims the query', () => {
    expect(filterSidebarSessions(sessions, { query: '  DASHBOARD ', status: 'all', workspaceNames: workspaces }).map(item => item.id)).toEqual(['title']);
  });

  it('matches workspace names from either supported lookup shape', () => {
    expect(filterSidebarSessions(sessions, { query: 'research', status: 'all', workspaceNames: workspaces }).map(item => item.id)).toEqual(['workspace']);
    expect(filterSidebarSessions(sessions, { query: 'frontend', status: 'all', workspaceNames: { 'ws-1': 'Frontend' } }).map(item => item.id)).toEqual(['title', 'agent', 'fallback-title', 'running', 'waiting', 'error']);
  });

  it('matches the displayed agent name and the agent id', () => {
    expect(filterSidebarSessions(sessions, { query: 'CLAUDE CODE', status: 'all', workspaceNames: workspaces }).map(item => item.id)).toEqual(['agent']);
    expect(filterSidebarSessions(sessions, { query: 'claude-code', status: 'all', workspaceNames: workspaces }).map(item => item.id)).toEqual(['agent']);
  });

  it('uses the 新会话 fallback title', () => {
    expect(filterSidebarSessions(sessions, { query: '新会话', status: 'all', workspaceNames: workspaces }).map(item => item.id)).toContain('fallback-title');
  });

  it('filters running and attention states independently of the query', () => {
    expect(filterSidebarSessions(sessions, { query: '', status: 'running', workspaceNames: workspaces }).map(item => item.id)).toEqual(['running']);
    expect(filterSidebarSessions(sessions, { query: '', status: 'attention', workspaceNames: workspaces }).map(item => item.id)).toEqual(['waiting', 'error']);
    expect(filterSidebarSessions(sessions, { query: 'review', status: 'attention', workspaceNames: workspaces }).map(item => item.id)).toEqual(['waiting']);
    expect(filterSidebarSessions(sessions, { query: 'review', status: 'running', workspaceNames: workspaces })).toEqual([]);
  });

  it('filters unread completions and keeps counts consistent with the filtered set', () => {
    const unread = new Map([['title', 2], ['running', 1]]);
    const result = filterSidebarSessions(sessions, { query: '', status: 'attention', workspaceNames: workspaces, unread });
    expect(result.map(item => item.id)).toEqual(['title', 'running', 'waiting', 'error']);
    expect(result).toHaveLength(summarizeSidebarStates(sessions, unread).attention);
    expect(filterSidebarSessions(sessions, { query: 'dashboard', status: 'attention', workspaceNames: workspaces, unread }).map(item => item.id)).toEqual(['title']);
  });

  it('handles empty inputs, missing workspaces, and unknown agent names', () => {
    expect(filterSidebarSessions([], { query: '', status: 'all', workspaceNames: {} })).toEqual([]);
    const unknown = session('unknown', { workspaceId: 'missing', agent: 'Future Harness' });
    expect(filterSidebarSessions([unknown], { query: 'future harness', status: 'all', workspaceNames: {} })).toEqual([unknown]);
    expect(filterSidebarSessions([unknown], { query: 'missing', status: 'all', workspaceNames: new Map() })).toEqual([]);
  });

  it('matches DeepSeek by its display name and DSH by its id', () => {
    const dsh = session('dsh', { agent: 'dsh' });
    for (const query of ['DEEPSEEK HARNESS', 'DSH']) {
      expect(filterSidebarSessions([dsh], { query, status: 'all', workspaceNames: {} })).toEqual([dsh]);
    }
  });

  it('preserves order, object identity and archive metadata without mutating inputs', () => {
    const first = Object.freeze(session('first', { title: 'match', archived: true }));
    const second = Object.freeze(session('second', { title: 'match', pinned: true }));
    const input = Object.freeze([first, second]);
    const names = Object.freeze({ 'ws-1': 'Frontend' });
    const result = filterSidebarSessions(input, { query: 'match', status: 'all', workspaceNames: names });
    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
    expect(summarizeSidebarStates(input)).toEqual({ running: 0, attention: 0 });
  });
});
