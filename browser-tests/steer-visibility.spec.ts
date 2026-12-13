import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { Adapter, AdapterEvent, CreateOpts } from '@webdcc/protocol';
import { FakeAdapter } from '../packages/testing/fake-adapter/src/index.js';
import { createSourceTestApp, revealSessionInfo } from './helpers.js';

it.each(['codex', 'dsh'])('%s actually submitted steer appears at the current execution position, retains pending status and survives cold refresh', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined; let admit: (() => void) | undefined;
  try {
    let receive!: (id: string, event: AdapterEvent) => void; let opts!: CreateOpts;
    const adapter = new FakeAdapter({ id: agent as 'codex' | 'dsh' }) as FakeAdapter & Pick<Adapter, 'steer'>;
    adapter.onEvent = callback => { receive = callback; }; const create = adapter.create.bind(adapter);
    adapter.create = async value => { opts = value; return create(value); }; adapter.send = async () => undefined;
    const gate = new Promise<void>(resolve => { admit = resolve; }); let calls = 0;
    adapter.steer = async () => { calls++; await gate; };
    ctx.manager.registerAdapter(adapter);
    const workspace = ctx.store.createWorkspace('Steer UI', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: agent as 'codex' | 'dsh' });
    await ctx.manager.send(session.id, { text: 'Original request' });
    const emit = (event: AdapterEvent) => receive(session.id, { ...event, runtime: opts.runtime });
    emit({ type: 'turn.start', nativeTurnId: 'original-native-turn' });
    for (let i = 0; i < 260; i++) emit({ type: 'item.complete', nativeTurnId: 'original-native-turn', itemKey: `before-${i}`, kind: 'command', data: { command: `Earlier action ${i}`, status: 'completed', exitCode: 0 } });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1365, height: 900 } }); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`);
    await browserExpect(page.getByTestId('steer-send-button')).toBeVisible();
    await page.locator('textarea').fill('User steering at this exact point'); await page.getByTestId('steer-send-button').click();
    await expect.poll(() => calls).toBe(1);
    const bubble = page.getByTestId('additional-user-input').filter({ hasText: 'User steering at this exact point' });
    await browserExpect(bubble).toBeVisible(); await browserExpect(bubble).toContainText('正在提交');
    const event = ctx.store.allEvents(session.id).findLast(event => event.kind === 'user.message')!;
    expect(event.data).toMatchObject({ text: 'User steering at this exact point', intent: 'steer' });
    const geometry = await bubble.boundingBox(); const timeline = await page.getByTestId('timeline').boundingBox();
    expect(geometry!.y).toBeGreaterThanOrEqual(timeline!.y - 2); expect(geometry!.y + geometry!.height).toBeLessThanOrEqual(timeline!.y + timeline!.height + 2);
    emit({ type: 'item.complete', nativeTurnId: 'original-native-turn', itemKey: 'after-steer', kind: 'command', data: { command: 'Action after steering', status: 'completed' } });
    await browserExpect(page.getByText('Action after steering', { exact: true })).toBeVisible();
    const positions = await page.getByTestId('timeline').evaluate(element => [...element.querySelectorAll('[data-event-seq]')].map(row => Number(row.getAttribute('data-event-seq'))));
    expect(positions.indexOf(event.seq)).toBeGreaterThan(positions.indexOf(event.seq - 1));
    expect(positions.indexOf(event.seq)).toBeLessThan(positions.indexOf(event.seq + 1));
    admit(); await browserExpect(bubble).toContainText('原生已接收');
    await bubble.getByText('从这条补充继续查看').click(); expect(page.url()).toContain(`#e-${event.seq}`);
    for (let i = 0; i < 350; i++) emit({ type: 'item.complete', nativeTurnId: 'original-native-turn', itemKey: `later-${i}`, kind: 'command', data: { command: `Much later action ${i}`, status: 'completed' } });
    // Wait for the recent history window to hydrate before checking the
    // steer summary; reload() can resolve while the timeline is still empty.
    await page.reload(); await page.getByText('Much later action 349', { exact: true }).waitFor();
    await browserExpect(page.getByTestId('latest-steer')).toContainText('User steering at this exact point');
    await page.getByRole('button', { name: '定位补充位置' }).click();
    await browserExpect(page.getByTestId('additional-user-input').filter({ hasText: 'User steering at this exact point' })).toBeVisible();
    expect(await page.getByTestId('user-message').filter({ hasText: 'User steering at this exact point' }).count()).toBe(0);
    expect(await page.getByTestId('additional-user-input').filter({ hasText: 'User steering at this exact point' }).count()).toBe(1);
    await page.getByRole('button', { name: '定位补充位置' }).click();
    await browserExpect(page.getByTestId('additional-user-input').filter({ hasText: 'User steering at this exact point' })).toBeVisible();
    const fresh = await browser.newPage({ viewport: { width: 1365, height: 900 } });
    await fresh.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await fresh.goto(`${base}/s/${session.id}`);
    await fresh.getByText('Much later action 349', { exact: true }).waitFor();
    await browserExpect(fresh.getByTestId('latest-steer')).toContainText('User steering at this exact point');
    await fresh.getByRole('button', { name: '定位补充位置' }).click();
    await browserExpect(fresh.getByTestId('additional-user-input').filter({ hasText: 'User steering at this exact point' })).toBeVisible();
    expect(calls).toBe(1); expect(errors).toEqual([]);
  } finally { admit?.(); await browser?.close(); await ctx.close(); }
}, 30_000);

it.each(['codex', 'claude-code', 'dsh'])('%s keeps the middle column readable for long input and returns from the right information panel without losing the draft', async agent => {
  const ctx = await createSourceTestApp(); let browser: Browser | undefined;
  try {
    const workspace = ctx.store.createWorkspace('Wide composer', ctx.dataDir);
    const session = await ctx.manager.createSession({ workspaceId: workspace.id, agent: agent as 'codex' | 'claude-code' | 'dsh' });
    ctx.store.updateSession(session.id, { title: '项目检查与子任务结果复核'.repeat(8) });
    const base = await ctx.app.listen({ host: '127.0.0.1', port: 0 }); browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    await page.goto(`${base}/s/${session.id}`); const input = page.getByTestId('main-column').locator('textarea');
    const draft = 'A long unsent draft to verify the available writing space.\n'.repeat(20); await input.fill(draft);
    const main = await page.getByTestId('main-column').boundingBox(); const box = await input.boundingBox(); expect(box!.width).toBeLessThanOrEqual(780); expect(box!.width).toBeGreaterThan(Math.min(700, main!.width * 0.8));
    expect(Math.abs(box!.x + box!.width / 2 - main!.x - main!.width / 2)).toBeLessThanOrEqual(2);
    await revealSessionInfo(page); const side = page.getByTestId('subagent-dock'); await browserExpect(side).toBeVisible();
    const narrower = await page.getByTestId('main-column').boundingBox(); expect((await input.boundingBox())!.width).toBeLessThanOrEqual(780); expect((await input.boundingBox())!.width).toBeGreaterThan(Math.min(700, narrower!.width * 0.8));
    expect((await side.boundingBox())!.x).toBeGreaterThanOrEqual(narrower!.x + narrower!.width);
    await page.getByRole('button', { name: '收起会话信息' }).click(); await browserExpect(input).toHaveValue(draft);
    await page.getByTestId('dock-toggle').click(); await page.getByRole('menuitem', { name: '工作区文件', exact: true }).click();
    await browserExpect(page.getByTestId('dock')).toBeVisible(); await browserExpect(side).toBeHidden();
    await revealSessionInfo(page); await browserExpect(side).toBeVisible(); await browserExpect(page.getByTestId('dock')).toHaveCount(0);
    await page.getByRole('button', { name: '收起会话信息' }).click(); await browserExpect(input).toHaveValue(draft);
    await page.setViewportSize({ width: 390, height: 844 });
    const entry = page.getByTestId('subagents-toggle'); const before = await entry.boundingBox();
    expect(before!.x + before!.width).toBeLessThanOrEqual(390);
    expect((await page.getByTestId('session-title').boundingBox())!.width).toBeGreaterThan(24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    await entry.click();
    expect(Math.abs((await entry.boundingBox())!.x - before!.x)).toBeLessThan(2);
    await browserExpect(side).toBeVisible(); expect((await side.boundingBox())!.width).toBeLessThan(390); expect((await side.boundingBox())!.x).toBeGreaterThan(0);
    await page.keyboard.press('Escape'); await browserExpect(side).toBeHidden();
    await browserExpect(page.getByTestId('subagents-toggle')).toBeFocused();
    await browserExpect(input).toBeVisible(); await browserExpect(input).toHaveValue(draft);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  } finally { await browser?.close(); await ctx.close(); }
}, 30_000);
