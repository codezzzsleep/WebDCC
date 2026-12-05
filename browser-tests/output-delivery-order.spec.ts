import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';
import { seedWorkspaceAndSession } from '../packages/server/test/helpers.js';

it.each([1365, 390])('keeps the most recently listed file first in both output views after refresh at %spx', async width => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const { sessionId, workspaceId } = await seedWorkspaceAndSession(ctx, 'codex');
    ctx.store.updateSession(sessionId, { title: '交付文件排序验证' });
    const workspace = ctx.store.getWorkspace(workspaceId)!;
    await mkdir(join(workspace.path, 'deliverables'));
    for (const name of ['z-first.md', 'a-second.md', 'm-third.md', 'previous.md']) await writeFile(join(workspace.path, 'deliverables', name), `# ${name}\n\n实际交付内容。`);
    ctx.store.appendEvent({ sessionId, turnId: 'old', itemKey: 'old', kind: 'assistant.message', data: { phase: 'final', text: '[旧文件](deliverables/previous.md)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'old', itemKey: 'old-end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['old'] } });
    ctx.store.appendEvent({ sessionId, turnId: 'new', itemKey: 'new', kind: 'assistant.message', data: { phase: 'final', text: '[第一次](deliverables/z-first.md) [第二份](deliverables/a-second.md) [第三份](deliverables/m-third.md) [最后再次交付](deliverables/z-first.md)' } });
    ctx.store.appendEvent({ sessionId, turnId: 'new', itemKey: 'new-end', kind: 'turn.completed', data: { status: 'completed', answerItemKeys: ['new'] } });
    const before = ctx.store.allEvents(sessionId);
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    for (let pass = 0; pass < 2; pass++) {
      await page.goto(`${base}/s/${sessionId}`); await revealSessionInfo(page);
      const outputs = page.getByTestId('session-resources-outputs');
      await browserExpect(outputs.locator('.session-resource-name')).toHaveText(['z-first.md', 'm-third.md', 'a-second.md']);
      await outputs.getByRole('button', { name: '全部 4 项', exact: true }).click();
      await browserExpect(outputs.locator('.session-resource-name')).toHaveText(['z-first.md', 'm-third.md', 'a-second.md', 'previous.md']);
      if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `output-information-${width}-${pass}.png`) });
      await page.goto(`${base}/s/${sessionId}?dock=artifacts`);
      const catalog = page.getByTestId('artifact-catalog');
      await browserExpect(catalog.locator('.artifact-open strong')).toHaveText(['z-first.md', 'm-third.md', 'a-second.md', 'previous.md']);
      if (process.env['WDCC_ARTIFACT_EVIDENCE_DIR']) await page.screenshot({ path: join(process.env['WDCC_ARTIFACT_EVIDENCE_DIR'], `output-catalog-${width}-${pass}.png`) });
      await catalog.getByRole('link', { name: /z-first.md/ }).click();
      await browserExpect(page.getByTestId('file-preview')).toContainText('实际交付内容。');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(errors).toEqual([]); expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await browser?.close(); await ctx.close(); }
}, 45_000);
