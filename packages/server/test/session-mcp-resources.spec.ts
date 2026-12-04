import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';

it.each(['codex', 'claude-code'] as const)('records %s MCP tool identity and latest failure separately from connected servers', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const other = await seedWorkspaceAndSession(ctx, agent);
    const data = (status: 'running' | 'completed' | 'failed') => agent === 'codex'
      ? { name: 'mcpToolCall', input: { server: 'reference', tool: 'lookup', arguments: { secret: 'PRIVATE_ARGS' } }, status }
      : { name: 'mcp__reference__lookup', input: { secret: 'PRIVATE_ARGS' }, status };
    ctx.store.appendEvent({ sessionId, itemKey: 'call', kind: 'tool.call', data: data('running') });
    ctx.store.appendEvent({ sessionId, itemKey: 'call', kind: 'tool.call', data: { ...data('completed'), output: 'PRIVATE_OUTPUT' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'retry', kind: 'tool.call', data: data('failed') });
    ctx.store.appendEvent({ sessionId: other.sessionId, itemKey: 'foreign', kind: 'tool.call', data: data('completed') });
    ctx.store.appendEvent({ sessionId, itemKey: 'child', kind: 'tool.call', data: data('completed'), native: { parent_tool_use_id: 'parent' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'dynamic', kind: 'tool.call', data: { name: 'dynamicToolCall', input: { namespace: 'mcp-looking', tool: 'not-MCP' }, status: 'completed' } });
    const result = ctx.store.sessionResources(sessionId);
    expect(result.totals.mcp).toBe(2);
    expect(result.mcp?.filter(entry => entry.scope !== 'subagent')).toEqual([expect.objectContaining({ source: 'mcp-call', status: 'failed', name: agent === 'codex' ? 'reference / lookup' : 'mcp__reference__lookup' })]);
    expect(result.mcp?.filter(entry => entry.scope === 'subagent')).toEqual([expect.objectContaining({ status: 'completed', parentToolUseId: 'parent' })]);
    expect(result.context?.mcp).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
    ctx.store.saveConversation(sessionId, { id: 'reset', uuid: 'boundary', resetSeq: result.throughSeq });
    expect(ctx.store.sessionResources(sessionId).mcp).toEqual([]);
  } finally { await ctx.close(); }
});

it('projects the Claude initialization MCP connection snapshot, including explicit empty and unknown', async () => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.updateSession(sessionId, { nativeId: 'main' });
    const init = (id: string, native: Record<string, unknown>) => ctx.store.appendEvent({ sessionId, itemKey: id, kind: 'internal', data: { nativeType: 'system/init' }, native: { type: 'system', subtype: 'init', session_id: 'main', ...native } });
    init('catalog', { mcp_servers: [{ name: 'reference', status: 'connected', config: { secret: 'PRIVATE_CONFIG' } }, { name: 'needs-login', status: 'needs-auth' }] });
    const result = ctx.store.sessionResources(sessionId);
    expect(result.context?.mcp).toMatchObject({ total: 2, complete: true, entries: [{ name: 'reference', status: 'connected' }, { name: 'needs-login', status: 'needs-auth' }] });
    expect(result.totals.mcp).toBe(0); expect(JSON.stringify(result)).not.toContain('PRIVATE_');
    init('empty', { mcp_servers: [] });
    expect(ctx.store.sessionResources(sessionId).context?.mcp).toMatchObject({ total: 0, complete: true });
    init('unknown', {});
    expect(ctx.store.sessionResources(sessionId).context?.mcp).toBeUndefined();
  } finally { await ctx.close(); }
});
