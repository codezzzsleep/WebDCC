/* global process, URL, document, innerWidth */
/* Optional reviewer utility. Uses an existing Playwright installation; no runtime code. */
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import vm from 'node:vm';

const require = createRequire(process.env.WEBDCC_PLAYWRIGHT_FROM || import.meta.url);
const { chromium } = require('@playwright/test');
const root = fileURLToPath(new URL('.', import.meta.url));
const context = { window: {} };
vm.runInNewContext(await readFile(join(root, 'catalog.js'), 'utf8'), context);
const screens = context.window.SCREENS;
const base = process.env.WEBDCC_DESIGN_BASE || 'http://127.0.0.1:8847';
const only = process.env.WEBDCC_DESIGN_ONLY?.split(',');
const previous = only ? JSON.parse(await readFile(join(root, 'capture-report.json'), 'utf8')).captures : [];
const browser = await chromium.launch({ headless: true });
const errors = [], report = [];
try {
  const jobs = [
    ...['desktop', 'mobile'].flatMap(device => screens.map(screen => ({ screen, device, theme:'light', width:device === 'desktop' ? 1440 : 390, height:device === 'desktop' ? 960 : 844 }))),
    ...['chat','outline','preview','providers'].flatMap(id => [
      { screen:screens.find(s => s.id===id), device:'tablet', theme:'light', width:1024, height:900 },
      { screen:screens.find(s => s.id===id), device:'dark', theme:'dark', width:1440, height:960 },
    ]),
    ...['preview','form','model','providers'].map(id => ({screen:screens.find(s => s.id===id),device:'dark-mobile',theme:'dark',width:390,height:844})),
  ];
  const page = await browser.newPage({ deviceScaleFactor:1.5 });
  page.on('pageerror', e => errors.push(String(e)));
  for (const job of jobs.filter(j => !only || only.includes(j.screen.id))) {
    if(!job.screen) throw new Error('Unknown capture screen');
    await page.setViewportSize({width:job.width,height:job.height});
    await page.goto(`${base}/mockups.html?screen=${job.screen.id}&theme=${job.theme}`);
    await page.evaluate(() => document.fonts.ready);
    const metrics = await page.evaluate(() => ({
      horizontalOverflow:document.documentElement.scrollWidth > innerWidth,
      text:document.body.innerText.length,
      primary:!!document.querySelector('.chat,.welcome,.settings-body,.login'),
      sendVisible:[...document.querySelectorAll('.send')].filter(e=>e.offsetParent).every(e=>{const r=e.getBoundingClientRect(),p=e.closest('.composer').getBoundingClientRect();return r.right<=p.right && r.left>=p.left;}),
      surface:document.querySelector('.modal-head h2,.popover-head strong,.dock-title,.outline-head strong')?.textContent || null,
      scrolls:[...document.querySelectorAll('.scroll')].filter(e => e.offsetParent && e.scrollHeight > e.clientHeight+12).map(e => ({type:e.className,overflow:e.scrollHeight-e.clientHeight})),
    }));
    if(metrics.horizontalOverflow || !metrics.sendVisible || metrics.text < 80 || !metrics.primary) errors.push(`${job.device}/${job.screen.id}: ${JSON.stringify(metrics)}`);
    const dir=join(root,'screens',job.device);await mkdir(dir,{recursive:true});
    const name=`${job.screen.number}-${job.screen.id}.png`;
    await page.screenshot({path:join(dir,name)});
    let detail=null;
    if(['desktop','mobile'].includes(job.device)) {
      const full=await page.evaluate(() => {
        const node=document.querySelector('.modal-body') || document.querySelector('.dock-body') || document.querySelector('.settings-body') || document.querySelector('.conversation');
        if(!node || node.scrollHeight <= node.clientHeight+12) return null;
        const width=Math.ceil(node.getBoundingClientRect().width),clone=node.cloneNode(true);
        document.body.replaceChildren(clone);clone.id='full-content-export';
        Object.assign(clone.style,{width:width+'px',height:'auto',maxHeight:'none',overflow:'visible',minHeight:'0',margin:'0',flex:'none'});
        document.body.style.width=width+'px';document.body.style.height='auto';
        return width;
      });
      if(full){const details=join(root,'screens','details',job.device);await mkdir(details,{recursive:true});await page.setViewportSize({width:full,height:job.height});await page.locator('#full-content-export').screenshot({path:join(details,name)});detail=`screens/details/${job.device}/${name}`;}
    }
    report.push({id:job.screen.id,number:job.screen.number,device:job.device,theme:job.theme,width:job.width,height:job.height,path:`screens/${job.device}/${name}`,detail,...metrics});
    if(report.length % 20 === 0) process.stdout.write(`Captured ${report.length}/${jobs.length}\n`);
  }
  // Check the two review interactions that substantiate the proposed experience.
  await page.setViewportSize({width:1440,height:960});
  await page.goto(`${base}/mockups.html?screen=outline`);
  await page.locator('#outline-query').fill('文件');
  const visibleMatches=await page.locator('.outline-item:visible').count();
  if(visibleMatches!==1)errors.push(`Outline search: expected 1 match, found ${visibleMatches}`);
  await page.locator('.outline-item:visible').click();
  if(!(await page.locator('.jump-status').textContent()).includes('3'))errors.push('Outline did not indicate selected input');
  await page.goto(`${base}/mockups.html?screen=preview`);
  await page.locator('#demo-range').fill('50');
  if(await page.locator('#demo-range-value').textContent()!=='50%')errors.push('HTML review demo range did not update');
  const interaction={outlineSearch:visibleMatches===1,rangeDemo:await page.locator('#demo-range-value').textContent()==='50%'};
  const combined = [...previous.filter(c => !report.some(r => r.id===c.id && r.device===c.device)), ...report];
  await writeFile(join(root,'capture-report.json'),JSON.stringify({scope:'Static UI mockups only; no native/model/deployment acceptance',sourceBase:'07d3f995c7e18bf62f8e2887602ebdabd1746bbf',screenFamilies:screens.length,artboards:combined.length,interactions:interaction,errors,captures:combined},null,2)+'\n');
  process.stdout.write(JSON.stringify({screenFamilies:screens.length,artboards:combined.length,recaptured:report.length,errors,interactions:interaction})+'\n');
  if(errors.length)process.exitCode=1;
} finally {await browser.close();}
