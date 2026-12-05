import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { AgentAdapter } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'] as const)('shows %s MCP observations and explicitly reads only the connected native catalog', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('native resources', ctx.dataDir);
    const session = ctx.store.createSession({ workspaceId: workspace.id, agent });
    const sessionId = session.id, workspaceId = workspace.id;
    ctx.store.updateSession(sessionId, { nativeId: 'native-resource-ui' });
    const adapter: AgentAdapter = new FakeAdapter({ id: agent });
    let sends = 0;
    adapter.send = async () => { sends++; };
    adapter.nativeState = () => ({ nativeId: 'native-resource-ui', turnActive: false });
    adapter.nativeCatalog = async () => agent === 'codex'
      ? { mcp: { available: true, value: { data: [{ name: 'codex-mcp', authStatus: 'oAuth', tools: { lookup: { description: 'PRIVATE_SCHEMA' } } }], nextCursor: 'more' } }, skills: { available: true, value: { data: [{ cwd: ctx.store.getWorkspace(workspaceId)!.path, skills: [{ name: 'codex-skill', enabled: true }], errors: [] }] } } }
      : agent === 'claude-code' ? { mcp: [{ name: 'claude-mcp', status: 'connected', config: { key: 'PRIVATE_CONFIG' } }] }
        : { skills: { skills: [{ name: 'dsh-skill', modelInvocable: true }] }, mcp: [{ name: 'unverified-host-mcp' }] };
    ctx.manager.registerAdapter(adapter);
    await ctx.manager.connectNativeControls(sessionId, { commandId: `connect-resource-${agent}`, action: { type: 'connect' } });
    if (agent !== 'dsh') ctx.store.appendEvent({ sessionId, itemKey: 'call', kind: 'tool.call', data: {
      name: agent === 'codex' ? 'mcpToolCall' : 'mcp__claude-mcp__lookup', input: { server: 'codex-mcp', tool: 'lookup', secret: 'PRIVATE_ARGS' }, status: 'failed',
    } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    let resourceReads = 0;
    page.on('request', request => { if (request.url().endsWith('/resources/native')) resourceReads++; });
    await page.goto(`${base}/s/${sessionId}`); await revealSessionInfo(page);
    const panel = page.getByTestId('subagent-dock'), mcp = panel.getByTestId('session-resources-mcp');
    await mcp.locator('summary').first().click();
    await browserExpect(mcp).toContainText('数量无法确认');
    expect(resourceReads).toBe(0);
    await panel.getByRole('button', { name: '读取原生资源目录', exact: true }).click();
    await browserExpect(panel).toContainText('原生目录查询时间');
    expect(resourceReads).toBe(1); expect(sends).toBe(0);
    if (agent === 'dsh') {
      await browserExpect(mcp).toContainText('统计覆盖不完整');
      await browserExpect(mcp).toContainText('本次原生查询未提供会话 MCP 目录');
      await browserExpect(mcp).not.toContainText('unverified-host-mcp');
    } else {
      await browserExpect(mcp).toContainText('本次查询的原生 MCP 目录：1 项');
      await browserExpect(mcp).toContainText('调用失败');
      if (agent === 'codex') await browserExpect(mcp).toContainText('完整数量无法确认');
    }
    expect(await panel.textContent()).not.toContain('PRIVATE_');
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
