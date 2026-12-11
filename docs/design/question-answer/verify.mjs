/* global process, console, localStorage, location, innerHeight, innerWidth, document */
// Run from the repository root after installing its development dependencies.
import { chromium, expect } from '@playwright/test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
const directory = path.dirname(fileURLToPath(import.meta.url));
(async () => {
  const output = process.argv[2] || await fs.mkdtemp(path.join(os.tmpdir(), 'webdcc-question-design-'));
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const checks = [];
  const url = pathToFileURL(path.join(directory, 'prototype.html')).href;
  try {
    await page.goto(url); await page.evaluate(() => { localStorage.clear(); location.reload(); });
    await page.getByRole('dialog', { name: '回答问题', exact: true }).waitFor();
    for (const [width, height] of [[1440, 900], [840, 900], [390, 844], [390, 420]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => { location.hash = 'long'; });
      await expect(page.locator('.prompt')).toContainText('https://example.com/');
      const geometry = await page.locator('.q-dialog').evaluate(element => {
        const footer = element.querySelector('.q-foot').getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        return { fits: rect.top >= 0 && rect.bottom <= innerHeight + 1 && rect.right <= innerWidth + 1,
          footerVisible: footer.top >= 0 && footer.bottom <= innerHeight + 1,
          noOverflow: element.scrollWidth <= element.clientWidth + 1 };
      });
      if (!Object.values(geometry).every(Boolean)) throw Error(JSON.stringify({ width, height, geometry }));
      await page.locator('.q-body').evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.getByRole('textbox', { name: '其他回答' }).fill('保留中文、多行和长地址\n第二行');
      if (height === 900 || height === 844) {
        await page.screenshot({ path: path.join(output, `question-${width}.png`) });
      }
      await page.keyboard.press('Escape'); await expect(page.locator('#open-answer')).toBeFocused();
      await page.locator('#open-answer').click();
      await expect(page.getByRole('textbox', { name: '其他回答' })).toHaveValue('保留中文、多行和长地址\n第二行');
      await page.getByRole('button', { name: '提交', exact: true }).click();
      await page.getByRole('heading', { name: '回答已提交', exact: true }).waitFor();
      checks.push({ width, height, geometry, longTextSubmitted: true });
      await page.evaluate(() => { location.hash = 'single'; });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('radio').first().check();
    await page.getByRole('textbox', { name: '其他回答' }).fill('只改回答问题，保留原布局。');
    await page.reload(); await expect(page.getByRole('textbox', { name: '其他回答' })).toHaveValue('只改回答问题，保留原布局。');
    await page.screenshot({ path: path.join(output, 'question-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: path.join(output, 'question-mobile.png') });
    await page.evaluate(() => { location.hash = 'failure'; });
    await page.getByRole('textbox', { name: '其他回答' }).fill('失败仍保留');
    await page.getByRole('button', { name: '提交', exact: true }).click();
    await expect(page.locator('#q-status')).toContainText('提交失败');
    await expect(page.getByRole('textbox', { name: '其他回答' })).toHaveValue('失败仍保留');
    await page.evaluate(() => { location.hash = 'uncertain'; });
    await page.getByRole('textbox', { name: '其他回答' }).fill('未知结果只查询原提交');
    await page.getByRole('button', { name: '提交', exact: true }).click();
    await expect(page.locator('#q-status')).toContainText('待核对');
    await expect(page.getByRole('button', { name: '提交', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '查询提交结果', exact: true }).click();
    await page.getByRole('heading', { name: '回答已提交', exact: true }).waitFor();
    await page.evaluate(() => { location.hash = 'multi'; });
    await page.getByRole('radio').first().check();
    await page.getByRole('button', { name: '保存本题答案', exact: true }).click();
    await expect(page.locator('#q-status')).toContainText('等待其他问题');
    await page.getByRole('button', { name: '回答下一题', exact: true }).click();
    await page.getByRole('checkbox').first().check();
    await page.getByRole('button', { name: '提交本组回答', exact: true }).click();
    await page.getByRole('heading', { name: '回答已提交', exact: true }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; location.hash = 'blocking'; });
    await expect(page.locator('.q-card')).toContainText('正在等待你回答');
    await page.screenshot({ path: path.join(output, 'question-light.png') });
    if (errors.length) throw Error(errors.join('\n'));
    await fs.writeFile(path.join(output, 'verification.json'), JSON.stringify({ pass: true, checks,
      drafts: 'close/reopen and reload', group: 'save per question then submit group',
      failure: 'preserved', uncertain: 'query without resending', pageErrors: errors,
      limits: 'offline design simulation, no real native submission or phone keyboard validation' }, null, 2));
    console.log(`Design checks passed. Screenshots and results: ${output}`);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
