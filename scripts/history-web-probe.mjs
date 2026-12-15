// E2：以真实静态 import 和无缓存请求对照首屏。后续 GUI 只操作页面上可见的控件。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, posix, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseAst } from 'rollup/parseAst';
import puppeteer from 'puppeteer-core';
import { readProvenance } from './build-provenance.mjs';
import { captureIdentity, captureDriftProblems, fetchServedProvenance, identityProblems } from './served-build.mjs';
import { testArtifactTempDir, cleanupArtifactDir } from './test-artifacts.mjs';
import { webModuleEntry, captureStartupScripts, checkStartupScripts } from './startup-scripts.mjs';

const root = resolve(import.meta.dirname, '..'), dir = join(root, 'dist'), url = 'http://127.0.0.1:4173/';
const before = captureIdentity(root), build = readProvenance(dir);
assert.equal(before.sourceDigest, build.sourceDigest);
const out = testArtifactTempDir('screenshots', 'de-web-');
console.log(out);
const profile = testArtifactTempDir('smoke', 'de-cold-');
const executablePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
const report = { build, graph: {}, rounds: [], hits: [], screens: [], consoleErrors: [], pageErrors: [], pass: false };
const assets = readdirSync(join(dir, 'assets'));
function visit(path) {
  if (report.graph[path]) return;
  const js = readFileSync(join(dir, path));
  const deps = parseAst(js.toString()).body.filter(n => n.type === 'ImportDeclaration' || n.type.startsWith('Export') && n.source)
    .map(n => posix.normalize(posix.join(posix.dirname(path), n.source.value)));
  report.graph[path] = { deps, bytes: js.length, gzip: gzipSync(js, { level: 9 }).length };
  deps.forEach(visit);
}
visit(webModuleEntry(readFileSync(join(dir, 'index.html'), 'utf8'), url));
report.staticBytes = Object.values(report.graph).reduce((s, n) => s + n.bytes, 0);
report.staticGzip = Object.values(report.graph).reduce((s, n) => s + n.gzip, 0);
let browser, page;
async function foreground() {
  await page.bringToFront();
  if (process.platform === 'win32' && !await page.evaluate(() => document.hasFocus())) {
    execFileSync('powershell.exe', ['-NoProfile','-Command', '(New-Object -ComObject WScript.Shell).AppActivate(' + browser.process().pid + ')'], {windowsHide:true});
  }
  await page.waitForFunction(() => !document.hidden && document.hasFocus(), {timeout:8000});
}
async function launch(label) {
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: false, defaultViewport: {width: 1366, height: 768},
    args: ['--window-size=1420,900', '--no-first-run', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  [page] = await browser.pages();
  await page.bringToFront();
  await page.setCacheEnabled(false); await page.setBypassServiceWorker(true);
  page.on('console', m => { if (m.type() === 'error') report.consoleErrors.push(m.text()); });
  page.on('pageerror', e => report.pageErrors.push(String(e)));
  await checkLoad(label, () => page.goto(url, { waitUntil: 'domcontentloaded' }));
}
async function checkLoad(label, navigate) {
  const requests = await captureStartupScripts(page, navigate);
  const round = { label, requests };
  report.rounds.push(round);
  round.warmups = checkStartupScripts(requests, url, report.graph, assets);
  const pageBuild = await page.evaluate(() => window.attitudeDemo.build());
  assert.deepEqual(identityProblems({localProvenance: build, served: await fetchServedProvenance(url), pageBuild, distDir: dir}), []);
  assert.equal(await page.$('#btn-tuning-open'), null);
  await foreground();
}
async function shot(name) {
  const path = join(out, name + '.png');
  const state = await page.evaluate(() => ({ focus: document.hasFocus(), visible: document.visibilityState, overflow: document.documentElement.scrollWidth - innerWidth,
    status: document.querySelector('#history-status')?.innerText, text: document.querySelector('dialog[open]')?.innerText,
    note: document.querySelector('#history-note')?.value, source: document.querySelector('#replay-counts')?.textContent }));
  report.screens.push({ path, ...state });
  await page.screenshot({path});
  assert.ok(state.focus && state.visible === 'visible' && !state.overflow, name);
}
async function click(selector) {
  const el = await page.waitForSelector(selector, {visible: true, timeout: 8000});
  await el.scrollIntoView();
  console.log('target',selector);
  await page.waitForFunction(s => {
    const e = document.querySelector(s), { left:x,top:y,width:w,height:h } = e.getBoundingClientRect();
    return !e.disabled && x >= 0 && y >= 0 && w > 8 && h > 8 && x+w <= innerWidth && y+h <= innerHeight &&
      [[4,4],[w-4,4],[4,h-4],[w-4,h-4],[w/2,h/2]].every(([i,j]) => e.contains(document.elementFromPoint(x+i,y+j)));
  }, {timeout: 4500}, selector);
  const rect = await el.boundingBox();
  report.hits.push({selector, rect, points: 5});
  await page.mouse.click(rect.x+rect.width/2, rect.y+rect.height/2);
}
async function openHistory() {
  await click('[data-workspace="experiment"]');
  await page.waitForSelector('body[data-workspace="experiment"]');
  if (await page.$('#sec-experiments.collapsed')) await click('#sec-experiments .panel-toggle');
  await click('#btn-history');
  await page.waitForSelector('#history-dialog[open] #history-save:enabled');
}
try {
  await launch('cold');
  report.cold = report.rounds[0].requests; report.browser = await browser.version();
  await checkLoad('reload', () => page.reload({waitUntil:'networkidle0'}));
  await shot('01-start');
  await click('#btn-pause');
  await openHistory(); await shot('02-empty');
  await click('#history-note'); await page.keyboard.sendCharacter('固定增益，观察姿态误差'); await shot('03-draft');
  await click('#history-save'); await page.waitForSelector('#history-saved:not([hidden])'); await shot('04-saved');
  await click('#history-close');
  await click('[data-num="mahony-kp"]');
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
  await page.keyboard.type('2.5'); await page.keyboard.press('Enter');
  assert.equal(await page.$eval('#mahony-kp', e => e.valueAsNumber), 2.5);
  await shot('05-edit');
  await click('#btn-reset'); await click('#btn-pause');
  await page.waitForFunction(() => window.attitudeDemo.experiment.archive().run.elapsedSec >= 2);
  await click('#btn-pause'); await click('#btn-history'); await click('#history-note'); await page.keyboard.sendCharacter('Kp 提高到 2.5');
  await click('#history-save'); await page.waitForSelector('#history-table .diff'); await shot('06-compare');
  await browser.close(); browser = null;
  await launch('restart'); await openHistory();
  const text = () => page.$eval('#history-table', t => t.innerText);
  assert.match(await text(), /Kp 提高到 2.5/); assert.match(await text(), /固定增益/); assert.match(await text(), /mahony.params.kp/);
  await shot('07-restart');
  const liveKp = () => page.$eval('#mahony-kp', e => e.valueAsNumber);
  const initial = await liveKp();
  await click('#history-run'); await page.waitForFunction(() => document.querySelector('#history-status').textContent.includes('重跑与 A 一致'), {timeout:15000});
  assert.equal(await liveKp(), initial); await shot('08-replay');
  page.once('dialog', d => d.accept()); await click('#history-restore');
  await page.waitForSelector('#history-dialog:not([open])'); assert.equal(await liveKp(), 2.5);
  assert.equal(await page.$eval('#btn-pause', b => b.textContent), '继续'); await shot('09-restore');
  await click('#raw-record-toggle'); await click('#btn-pause');
  await page.waitForFunction(() => window.attitudeDemo.raw().rows > 50);
  await click('#btn-pause'); const count = () => page.evaluate(() => window.attitudeDemo.raw().rows);
  const n = await count(); page.once('dialog', d => d.dismiss()); await click('#btn-reset'); assert.equal(await count(), n);
  await shot('10-reset-cancel');
  page.once('dialog', d => d.accept()); await click('#btn-reset'); assert.equal(await count(), 0);
  await click('#btn-export'); await page.waitForSelector('#export-pending button');
  assert.ok((await page.$eval('#export-pending', d => d.textContent)).includes(`保留 ${n}`)); await shot('11-pending');
  const cdp = await page.createCDPSession(); await cdp.send('Page.setDownloadBehavior', {behavior:'allow', downloadPath:out});
  await click('#export-pending button');
  await page.waitForFunction(() => document.querySelector('#export-pending').textContent.includes('确认已保存'));
  await shot('12-export');
  const csv = readFileSync(join(out, readdirSync(out).find(n => n.endsWith('.csv'))),'utf8');
  assert.equal(csv.trim().split('\n').filter(s => /^\d/.test(s)).length, n); assert.match(csv,/truth_qw/); assert.match(csv,/# imu=raw/);
  await click('#export-pending button'); await click('#export-cancel');
  assert.deepEqual(report.consoleErrors, []); assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(captureDriftProblems(root,before), []); report.pass = true;
} catch(e) {
  report.error = String(e); if(page && !page.isClosed()) await shot('failure').catch(()=>{}); throw e;
} finally {
  await browser?.close(); cleanupArtifactDir(profile);
  writeFileSync(join(out,'report.json'),JSON.stringify(report,null,2));
  console.log({pass: report.pass, hits:report.hits.length, staticBytes: report.staticBytes, staticGzip:report.staticGzip, out});
}
