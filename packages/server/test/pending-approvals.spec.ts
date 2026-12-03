import { expect, it } from 'vitest';
import { createTestApp } from './helpers.js';

it('discovers unresolved original approvals outside the recent window, with bounded pagination and session isolation', async () => {
  const ctx = await createTestApp();
  try {
    const workspace = ctx.store.createWorkspace('Pending approvals', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const other = ctx.store.createSession({ workspaceId: workspace.id, agent: 'codex' });
    const append = (sid: string, id: string) => ctx.store.appendEvent({ sessionId: sid, itemKey: id, kind: 'approval.request',
      data: { approvalId: id, title: 'Original ' + id, detail: 'Original request', options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] } });
    for (let index = 0; index < 105; index++) append(session.id, String(index).padStart(4, '0'));
    append(other.id, 'other');
    ctx.store.appendEvent({ sessionId: session.id, itemKey: 'resolved', kind: 'approval.resolved', data: { approvalId: '0000', optionId: 'deny', by: 'user' } });
    for (let index = 0; index < 225; index++) ctx.store.appendEvent({ sessionId: session.id, itemKey: 'padding-' + index, kind: 'internal', data: { nativeType: 'padding' } });
    const url = `/api/sessions/${session.id}/pending-approvals`;
    expect((await ctx.app.inject({ url })).statusCode).toBe(401);
    let after: string | undefined; const ids: string[] = []; let pages = 0;
    do {
      const response = await ctx.app.inject({ url: url + (after === undefined ? '' : '?after=' + after), headers: { cookie: ctx.cookie } });
      expect(response.statusCode).toBe(200);
      const page = response.json(); pages++;
      expect(page.sessionId).toBe(session.id); expect(page.throughSeq).toBe(331); expect(page.events.length).toBeLessThanOrEqual(50);
      ids.push(...page.events.map((event: { data: { approvalId: string } }) => event.data.approvalId));
      after = page.nextCursor;
    } while (after !== undefined);
    expect(pages).toBe(3); expect(ids).toHaveLength(104); expect(new Set(ids).size).toBe(104);
    expect(ids).not.toContain('0000'); expect(ids).not.toContain('other');
    expect(ctx.store.listEvents(session.id, { before: 332, limit: 200 }).some(event => event.kind === 'approval.request')).toBe(false);
    expect((await ctx.app.inject({ url: url + '?after=' + 'x'.repeat(2049), headers: { cookie: ctx.cookie } })).statusCode).toBe(400);
  } finally { await ctx.close(); }
});
