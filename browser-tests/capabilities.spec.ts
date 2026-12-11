import { chromium, type Browser } from '@playwright/test';
import { expect, it } from 'vitest';
import type { CapabilitySnapshot, ProbeResult } from '@webdcc/protocol';
import { CodexAdapter } from '../packages/adapters/codex/src/adapter.js';
import { createSourceTestApp } from './helpers.js';

it('capability diagnostics refresh reviewed versions, probe rejection and recovery without claiming verified functionality', async () => {
  const ctx = await createSourceTestApp();
  let browser: Browser | undefined;
  try {
    const adapter = new CodexAdapter();
    let probe: ProbeResult = { installed: true, version: '0.169.0', pinnedVersion: '0.167.0', compatible: true, auth: 'unknown', notes: [] };
    adapter.probe = async () => probe;
    ctx.manager.registerAdapter(adapter);
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const address = ctx.app.server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'wdcc-auth', value: ctx.cookie.slice('wdcc-auth='.length), url: base }]);
    const snapshotAfter = async (operation: () => Promise<unknown>): Promise<CapabilitySnapshot> => {
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/capabilities' && response.status() === 200),
        operation(),
      ]);
      return await response.json() as CapabilitySnapshot;
    };
    const first = await snapshotAfter(() => page.goto(`${base}/settings/capabilities`));
    const runtime = page.locator('p').filter({ has: page.locator('strong', { hasText: 'Codex' }) });
    await expect.poll(() => runtime.textContent()).toContain('0.169.0 · 版本兼容');
    expect(first.runtimes.find(value => value.agent === 'codex')?.compatibility).toBe('compatible');
    expect(await page.getByText('已验证', { exact: true }).count()).toBe(0);
    expect(await page.getByRole('heading', { name: '核心工作流' }).count()).toBe(1);
    expect(await page.locator('summary').filter({ hasText: '跨 Harness 任务协作 · 待实现' }).count()).toBe(1);
    expect(await page.locator('summary').filter({ hasText: '持久定时执行 · 待实现' }).count()).toBe(1);
    const configuration = page.locator('details').filter({ has: page.locator('summary', { hasText: 'AI 配置管理 · 部分接入' }) }).first();
    await configuration.locator('summary').click();
    expect(await configuration.textContent()).toContain('共享 MCP token 不证明会话身份');
    await configuration.locator('summary').click();
    expect(await page.locator('summary').filter({ hasText: '接入范围待核实' }).count()).toBeGreaterThan(0);
    for (const version of ['0.168.0', '0.167.0']) {
      probe = { ...probe, version };
      await snapshotAfter(() => page.getByRole('button', { name: '重新检查' }).click());
      await expect.poll(() => runtime.textContent()).toContain(`${version} · 版本兼容`);
    }
    probe = { ...probe, compatible: false, notes: ['原生握手未通过审核合同'] };
    const rejected = await snapshotAfter(() => page.getByRole('button', { name: '重新检查' }).click());
    await expect.poll(() => runtime.textContent()).toContain('0.167.0 · 版本不兼容');
    expect(rejected.runtimes.find(value => value.agent === 'codex')?.compatibility).toBe('incompatible');
    expect(rejected.revision).not.toBe(first.revision);
    expect(rejected.capabilities.filter(value => value.agent === 'codex').every(value => value.reason.includes('原生握手未通过审核合同'))).toBe(true);
    const stale = await page.request.get(`${base}/api/capabilities?revision=${first.revision}`);
    expect(stale.status()).toBe(409);
    probe = { installed: true, pinnedVersion: '0.167.0', compatible: true, auth: 'unknown', notes: [] };
    await snapshotAfter(() => page.reload());
    await expect.poll(() => runtime.textContent()).toContain('版本未知 · 版本尚未确认');
    probe = { ...probe, version: '0.169.0' };
    await snapshotAfter(() => page.reload());
    await expect.poll(() => runtime.textContent()).toContain('0.169.0 · 版本兼容');
    expect(await page.getByText('已验证', { exact: true }).count()).toBe(0);
    const methodGroup = page.locator('details').filter({ has: page.locator('summary', { hasText: 'Codex · 模型目录' }) }).first();
    await methodGroup.locator('summary').first().click();
    expect(await methodGroup.textContent()).toContain('原生验证：未知');
    expect(await methodGroup.textContent()).toContain('尚无当前能力的验收记录');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.getByTestId('sidebar').evaluate(element => element.getBoundingClientRect().right <= 0)).toBe(true);
    await page.getByRole('heading', { name: '核心工作流' }).scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (process.env['WDCC_CAPABILITY_SCREENSHOT_DIR']) await page.screenshot({ path: `${process.env['WDCC_CAPABILITY_SCREENSHOT_DIR']}/capabilities-390.png`, fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('heading', { name: '核心工作流' }).scrollIntoViewIfNeeded();
    if (process.env['WDCC_CAPABILITY_SCREENSHOT_DIR']) await page.screenshot({ path: `${process.env['WDCC_CAPABILITY_SCREENSHOT_DIR']}/capabilities-1440.png`, fullPage: true });
    // Historical success stays visible as history, without a current success badge.
    const staleSnapshot = structuredClone(first);
    const model = staleSnapshot.capabilities.find(value => value.id === 'codex.model');
    if (model === undefined) throw new Error('Missing model capability');
    model.nativeVerified = 'unknown';
    model.evidenceAssessments = [{ id: 'historical-model-run', capabilityId: model.id, agent: 'codex', methods: model.methods,
      layer: 'live-provider', route: 'structured', result: 'passed', observedAt: '2026-12-10T00:00:00Z', reference: 'docs/acceptance/historical-model.json', applicability: 'stale', mismatches: ['nativeVersion', 'target.hostId'] }];
    await page.route('**/api/capabilities**', route => route.fulfill({ json: staleSnapshot }));
    await snapshotAfter(() => page.getByRole('button', { name: '重新检查' }).click());
    await methodGroup.locator('summary').first().click();
    await methodGroup.getByText('证据记录', { exact: true }).click();
    expect(await methodGroup.textContent()).toContain('已失效');
    expect(await methodGroup.textContent()).toContain('target.hostId');
    expect(await methodGroup.textContent()).toContain('原生验证：未知');
    await page.unroute('**/api/capabilities**');
    await page.route('**/api/capabilities**', route => route.fulfill({ status: 503, json: { error: 'controlled-probe-unavailable' } }));
    await page.getByRole('button', { name: '重新检查' }).click();
    await expect.poll(() => page.getByRole('alert').textContent()).toContain('controlled-probe-unavailable');
    expect(await page.locator('summary').count()).toBe(0);
  } finally { await browser?.close(); await ctx.close(); }
}, 60_000);
