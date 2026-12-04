import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([1365, 390])('distinguishes observed use, native availability and unknown retained context at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, 'claude-code');
    ctx.store.updateSession(sessionId, { nativeId: 'native-ui' });
    ctx.store.appendEvent({ sessionId, itemKey: 'init', kind: 'internal', data: { nativeType: 'system/init' }, native: {
      type: 'system', subtype: 'init', session_id: 'native-ui', skills: ['webdcc-artifacts', 'claude-api', ...Array.from({ length: 17 }, (_, i) => `native-skill-${i}`)], memory_paths: { auto: '/native/memory/' },
    } });
    ctx.store.appendEvent({ sessionId, itemKey: 'skill-ok', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'webdcc-artifacts' }, status: 'completed' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'skill-failed', kind: 'tool.call', data: { name: 'Skill', input: { skill: 'claude-api' }, status: 'failed' }, native: { parent_tool_use_id: 'child' } });
    ctx.store.appendEvent({ sessionId, itemKey: 'recall', kind: 'unknown', data: { nativeType: 'system/memory_recall' }, native: { type: 'system', subtype: 'memory_recall', mode: 'synthesize', memories: [{ path: '<synthesis:/native/memory/>', content: 'PRIVATE_MEMORY' }] } });
    const before = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const nativeRequests: string[] = [];
    page.on('request', request => { if (/\/resources\/native(?:\?|$)|\/input\/skills|\/raw(?:\?|$)/.test(request.url())) nativeRequests.push(request.url()); });
    await page.goto(`${base}/s/${sessionId}`);
    await revealSessionInfo(page);
    const panel = page.getByTestId('subagent-dock');
    const skills = panel.getByTestId('session-resources-skills');
    await skills.locator('summary').first().click();
    await browserExpect(skills).toContainText('2 条记录');
    await browserExpect(skills).toContainText('19 个可用 Skill');
    await browserExpect(skills).toContainText('当前上下文的完整加载量无法确认');
    await browserExpect(skills).toContainText('原生调用完成');
    await browserExpect(skills).toContainText('调用失败');
    await browserExpect(skills).toContainText('子任务 · 调用失败');
    const firstSkill = skills.getByTestId('session-resource').first();
    const heading = await firstSkill.locator('.session-resource-heading').boundingBox();
    const more = await firstSkill.getByRole('button', { name: /详情/ }).boundingBox();
    expect(heading).not.toBeNull(); expect(more).not.toBeNull();
    expect(more!.x).toBeGreaterThanOrEqual(heading!.x + heading!.width);
    expect(Math.abs(more!.y + more!.height / 2 - heading!.y - heading!.height / 2)).toBeLessThan(2);
    await skills.getByText('最近原生目录：19 个可用 Skill', { exact: true }).click();
    await browserExpect(skills).toContainText('可用不代表已读取');
    const memory = panel.getByTestId('session-resources-memory');
    await memory.locator('summary').first().click();
    await browserExpect(memory).toContainText('1 条记录');
    await browserExpect(memory).toContainText('原生记忆召回');
    await memory.getByText('原生记忆配置位置（1）', { exact: true }).click();
    await browserExpect(memory).toContainText('配置位置不代表其中的文件已加载');
    await browserExpect(memory).toContainText('/native/memory/');
    await browserExpect(memory.getByRole('link', { name: '<synthesis:/native/memory/>', exact: true })).toHaveCount(0);
    expect(nativeRequests).toEqual([]);
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
