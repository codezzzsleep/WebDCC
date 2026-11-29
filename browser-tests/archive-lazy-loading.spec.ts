import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSourceTestApp } from './helpers.js';

it.each(['codex', 'claude-code', 'dsh'])('%s lists archived names without reading bodies, queues or files until the conversation opens', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const active = ctx.store.createWorkspace('使用中的项目', ctx.dataDir);
    const archived = ctx.store.createWorkspace('已归档项目', join(ctx.dataDir, 'archive'));
    ctx.store.archiveWorkspace(archived.id, true);
    const targets = [];
    for (const [index, workspace] of [active, archived, active].entries()) {
      // Store real persisted records without starting any native/model work.
      const session = ctx.store.createSession({ workspaceId: workspace.id, agent });
      const title = ['已归档对话', '归档项目里的对话', '未打开的对话'][index]!;
      ctx.store.updateSession(session.id, { title, archived: index === 0 });
      ctx.store.appendFeed(session.id, { created: true, agent, workspaceId: workspace.id, title, archived: index === 0 });
      ctx.store.appendEvent({ sessionId: session.id, turnId: 'saved-turn', itemKey: 'saved-body', kind: 'assistant.message', data: { text: `SAVED BODY ${index} ` + '内容'.repeat(20000) } });
      for (let n = 0; n < 2; n++) {
        const commandId = `${session.id}-queue-${n}`;
        const input = { text: `QUEUED BODY ${index}-${n} ` + '正文'.repeat(20000) };
        ctx.store.journal.claim({ op: 'send', clientCommandId: commandId, sessionId: session.id, ...input });
        ctx.store.journal.enqueue(commandId, session.id, `${session.id}-queued-turn-${n}`, input);
      }
      ctx.manager.queueChanged(session.id);
      targets.push({ ...session, title });
    }
    const sourceEvents = targets.map(target => ctx.store.allEvents(target.id));
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const requests: string[] = []; const contentFrames: string[] = []; const feeds = new Set<string>(); let feedCount = 0;
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    page.on('websocket', socket => socket.on('framereceived', frame => {
      const message = JSON.parse(String(frame.payload)) as { op: string; sessionId?: string };
      if (message.op === 'feed' && message.sessionId) { feeds.add(message.sessionId); feedCount++; }
      if (['event', 'snapshot', 'delta', 'update'].includes(message.op)) contentFrames.push(String(frame.payload));
    }));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/new?w=${active.id}&agent=${agent}`);
    await browserExpect(page.getByTestId('archived-row')).toContainText('已归档对话');
    await page.getByTestId('workspace-archive-toggle').click();
    await browserExpect(page.getByTestId(`workspace-${archived.id}`)).toContainText('已归档项目');
    await expect.poll(() => feeds.size).toBe(3);
    await page.waitForTimeout(150);
    const unopenedRequests = requests.filter(path => targets.some(target => path.startsWith(`/api/sessions/${target.id}`)) || /\/workspaces\/[^/]+\/(fs|raw|preview)/.test(path));
    const evidence = process.env['WDCC_ARCHIVE_COMPOSER_EVIDENCE_DIR'];
    if (evidence) await writeFile(join(evidence, `archive-${agent}.json`), JSON.stringify({ unopenedRequests, contentFrames: contentFrames.length }, null, 2));
    expect(unopenedRequests).toEqual([]); expect(contentFrames).toEqual([]);
    const beforeLive = requests.length;
    const previousFeeds = feedCount;
    for (const target of targets) ctx.manager.queueChanged(target.id);
    await expect.poll(() => feedCount).toBeGreaterThanOrEqual(previousFeeds + targets.length);
    await page.waitForTimeout(150);
    expect(requests.slice(beforeLive).filter(path => targets.some(target => path.startsWith(`/api/sessions/${target.id}`)))).toEqual([]);
    await page.getByTestId('archived-row').click();
    await browserExpect(page.getByTestId('assistant-message')).toContainText('SAVED BODY 0');
    await browserExpect(page.getByTestId('user-message').filter({ hasText: 'QUEUED BODY 0-0' })).toBeVisible();
    expect(requests.some(path => path === `/api/sessions/${targets[0]!.id}/queue`)).toBe(true);
    const reads = requests.filter(path => path === `/api/sessions/${targets[0]!.id}/queue`).length;
    ctx.manager.queueChanged(targets[0]!.id);
    await expect.poll(() => requests.filter(path => path === `/api/sessions/${targets[0]!.id}/queue`).length).toBeGreaterThan(reads);
    await page.getByTestId('nav-new').click(); await browserExpect(page.getByTestId('new-session-input')).toBeVisible();
    const afterClose = requests.length; const beforeClosedFeed = feedCount;
    ctx.manager.queueChanged(targets[0]!.id); await expect.poll(() => feedCount).toBeGreaterThan(beforeClosedFeed); await page.waitForTimeout(150);
    expect(requests.slice(afterClose).filter(path => path === `/api/sessions/${targets[0]!.id}/queue`)).toEqual([]);
    await page.reload(); await browserExpect(page.getByTestId('archived-row')).toBeVisible();
    expect(targets.map(target => ctx.store.allEvents(target.id))).toEqual(sourceEvents);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
