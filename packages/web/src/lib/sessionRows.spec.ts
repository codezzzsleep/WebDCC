import { describe, expect, it } from 'vitest';
import { sessionRows } from './sessionRows.js';
import type { SessionMeta } from './store.js';

function session(id: string, parentId?: string, handoffKind?: SessionMeta['handoffKind']): SessionMeta {
  return { id, workspaceId: 'w', agent: 'codex', status: 'idle', updatedAt: '2026-11-13T00:00:00Z', ...(parentId === undefined ? {} : { parentId }), ...(handoffKind === undefined ? {} : { handoffKind }) };
}

const levels = (list: SessionMeta[]): Record<string, number> => Object.fromEntries(sessionRows(list).map(({ session, depth }) => [session.id, depth]));

describe('手动转交层级和 Watchdog 同级接续', () => {
  it('orders explicit use and creation independently from background activity, including descendants and pins', () => {
    const old = { ...session('old'), createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z' };
    const recent = { ...session('recent'), createdAt: '2026-11-11T00:00:00Z' };
    expect(sessionRows([old, recent]).map(row => row.session.id)).toEqual(['recent', 'old']);
    expect(sessionRows([{ ...old, lastUsedAt: '2026-11-12T00:00:00Z' }, recent]).map(row => row.session.id)).toEqual(['old', 'recent']);
    const child = { ...session('child', 'old', 'manual'), createdAt: '2026-11-10T00:00:00Z', lastUsedAt: '2026-11-13T00:00:00Z' };
    expect(sessionRows([old, child, recent]).map(row => row.session.id)).toEqual(['old', 'child', 'recent']);
    expect(sessionRows([old, child, { ...recent, pinned: true }]).map(row => row.session.id)).toEqual(['recent', 'old', 'child']);
  });
  it('手动转交和旧的无类型转交均逐层缩进', () => {
    expect(levels([session('root'), session('child', 'root', 'manual'), session('grandchild', 'child')])).toEqual({ root: 0, child: 1, grandchild: 2 });
  });

  it('根会话的自动接续仍为根，之后手动转交产生下一层', () => {
    expect(levels([session('root'), session('recovery', 'root', 'watchdog'), session('manual', 'recovery', 'manual')])).toEqual({ root: 0, recovery: 0, manual: 1 });
  });

  it('子会话的连续自动接续共享其父级，手动后代仍多一层', () => {
    const list = [session('root'), session('child', 'root', 'manual'), session('grandchild', 'child', 'manual'), session('recovery', 'child', 'watchdog'), session('next-recovery', 'recovery', 'watchdog'), session('next-manual', 'next-recovery', 'manual')];
    expect(levels(list)).toEqual({ root: 0, child: 1, grandchild: 2, recovery: 1, 'next-recovery': 1, 'next-manual': 2 });
  });

  it('搜索或归档隐藏父级后，会话仍能作为根展示', () => {
    expect(levels([session('child', 'hidden', 'manual'), session('recovery', 'child', 'watchdog')])).toEqual({ child: 0, recovery: 0 });
  });

  it('保留手动会话树的置顶和近期后代排序', () => {
    const pinned = { ...session('pinned'), pinned: true };
    const parent = { ...session('parent'), updatedAt: '2026-11-12T00:00:00Z' };
    const child = { ...session('child', 'parent', 'manual'), updatedAt: '2026-11-14T00:00:00Z' };
    expect(sessionRows([session('other'), parent, child, pinned]).map(row => row.session.id)).toEqual(['pinned', 'parent', 'child', 'other']);
  });

  it('置顶接续会话只提升其显示位置，取消后恢复原树，原身份不变', () => {
    const root = session('parent'), child = session('child', 'parent', 'manual'), leaf = session('leaf', 'child', 'manual');
    const pinned = { ...child, pinned: true };
    expect(sessionRows([root, pinned, leaf]).map(row => [row.session.id, row.depth])).toEqual([['child', 0], ['leaf', 1], ['parent', 0]]);
    expect(pinned.parentId).toBe('parent');
    expect(sessionRows([root, { ...pinned, pinned: false }, leaf]).map(row => [row.session.id, row.depth])).toEqual([['parent', 0], ['child', 1], ['leaf', 2]]);
  });
});
