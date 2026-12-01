import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSourceTestApp } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([390, 1024, 1440])('uses the approved layout, complete input directory, artifacts and form record tabs at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    await writeFile(join(workspace.path, 'deliverables/dashboard.html'), '<h1>Actual delivered page</h1><button id="increment">Add</button><output id="value">0</output><script>document.querySelector("button").onclick=()=>document.querySelector("output").textContent="1"</script>');
    let firstSeq = 0;
    for (let i = 0; i < 110; i++) {
      const turnId = `outline-${i}`;
      const input = ctx.store.appendEvent({ sessionId, turnId, itemKey: 'user', kind: 'user.message', data: { text: `保存的输入 ${i} ${i === 0 ? '目录找到最早原文' : ''}` } });
      if (!i) firstSeq = input.seq;
      ctx.store.appendEvent({ sessionId, turnId, itemKey: 'answer', kind: 'assistant.message', data: { text: i === 109 ? '[打开仪表盘](deliverables/dashboard.html)' : `完成 ${i}`, phase: 'final' } });
      ctx.store.appendEvent({ sessionId, turnId, itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['answer'] } });
    }
    const formText = '```artifact\n' + JSON.stringify({ type: 'form', title: '页面反馈', fields: [{ id: 'notes', label: '反馈', type: 'textarea', required: true }] }) + '\n```';
    const form = ctx.store.appendEvent({ sessionId, turnId: 'feedback', itemKey: 'form', kind: 'assistant.message', data: { text: formText, phase: 'final' } });
    ctx.store.appendEvent({ sessionId, turnId: 'feedback', itemKey: 'end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['form'] } });
    const events = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width, height: 960 } });
    const errors: string[] = []; page.on('pageerror', cause => errors.push(cause.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${sessionId}`); await page.getByTestId('composer-input').fill('保留我的草稿');
    await page.getByTestId('open-outline').click();
    const outline = page.getByTestId('conversation-outline'); await browserExpect(outline.locator('.outline-entry').first()).toBeVisible(); await browserExpect(outline.locator('input')).toHaveCount(0);
    await outline.getByRole('button', { name: /目录找到最早原文/ }).click();
    if (await page.getByRole('tooltip').isVisible()) await page.getByRole('tooltip').getByRole('button', { name: '定位原消息', exact: true }).click();
    await browserExpect(page.locator(`[data-event-seq="${firstSeq}"].highlight`)).toBeVisible();
    await browserExpect(page.getByTestId('composer-input')).toHaveValue('保留我的草稿');
    await page.getByRole('button', { name: '返回原位置', exact: true }).click();
    await page.getByTestId('open-artifacts').click();
    const catalog = page.getByTestId('artifact-catalog'); await browserExpect(catalog).toContainText('2 项成果');
    await catalog.getByRole('link', { name: /dashboard.html/ }).click();
    const frame = page.frameLocator('[data-testid="html-preview"] iframe');
    await browserExpect(frame.getByRole('heading', { name: 'Actual delivered page' })).toBeVisible();
    await frame.getByRole('button', { name: 'Add', exact: true }).click(); await browserExpect(frame.locator('#value')).toHaveText('1');
    expect(await page.getByTestId('html-preview').locator('iframe').getAttribute('sandbox')).toBe('allow-scripts');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env['WDCC_UI_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_UI_EVIDENCE_DIR'], `preview-${width}.png`) });
    await page.getByTestId('dock-close').click(); await page.getByTestId('open-artifacts').click();
    await catalog.getByRole('link', { name: /页面反馈/ }).click();
    const panel = page.getByTestId('artifact-form'); await panel.getByLabel('反馈', { exact: true }).fill('实际保存的反馈');
    await panel.getByRole('button', { name: '提交', exact: true }).click();
    await browserExpect(panel.getByRole('tab', { name: /提交记录/ })).toHaveAttribute('aria-selected', 'true');
    await browserExpect(panel.getByRole('status')).toHaveText('已保存');
    expect(ctx.store.artifactState(sessionId, form.seq, 0).submissions[0]?.values['notes']).toBe('实际保存的反馈');
    await panel.locator('.artifact-submission summary').click(); await browserExpect(panel).toContainText('实际保存的反馈');
    await panel.getByRole('tab', { name: '表单', exact: true }).click(); await browserExpect(panel.getByLabel('反馈', { exact: true })).toBeVisible();
    if (width >= 1024) {
      const sidebar = page.getByTestId('sidebar'); await browserExpect(sidebar.getByRole('region', { name: '服务器资源使用情况' })).toBeVisible();
      const top = await sidebar.getByTestId('nav-watchdog').evaluate(el => el.getBoundingClientRect().top);
      const workspaceTop = await sidebar.locator('.sidebar-section-title').evaluate(el => el.getBoundingClientRect().top); expect(top).toBeLessThan(workspaceTop);
    }
    expect(ctx.store.allEvents(sessionId)).toEqual(events); expect(errors).toEqual([]);
  } finally { await browser?.close(); await ctx.close(); }
}, 90_000);

it('saves scoped Artifact Skill choices and exposes native discovery without replacing existing tools', async () => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    await seedWorkspaceAndSession(ctx, 'claude-code');
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true }); const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/settings/extensions`);
    const panel = page.getByTestId('extensions-page'); await browserExpect(panel.getByRole('button', { name: '保存选择' })).toBeEnabled();
    await panel.locator('.extension-choices select').nth(1).selectOption('on'); await panel.getByRole('button', { name: '保存选择' }).click();
    await browserExpect(panel.getByRole('status')).toContainText('下次启动');
    await page.reload(); await browserExpect(panel.locator('.extension-choices select').nth(1)).toHaveValue('on');
    expect(ctx.store.extensionSettings().effective['claude-code']).toBe(true);
    expect(await panel.locator('.extension-choices select').nth(2).isDisabled()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await browser?.close(); await ctx.close(); }
});
