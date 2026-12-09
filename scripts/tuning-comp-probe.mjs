// 互补 α 本地仿真回归：不启动代理、不发送 AI；日志与 AI 扩展由 source 探针验收。
// 静态预览：npm run build:desktop && npm run preview -- --mode desktop --port 4174。
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";
import { readProvenance } from "./build-provenance.mjs";
import { fetchServedProvenance, identityProblems } from "./served-build.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const url = process.env.TUNING_PROBE_URL ?? "http://localhost:4174/";
const distDir = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const served = await fetchServedProvenance(url);
assert.deepEqual(identityProblems({ localProvenance: readProvenance(distDir), served, distDir }), []);
const profile = testArtifactTempDir("smoke", "tuning-alpha-");
const evidence = testArtifactTempDir("visual", "tuning-alpha-");
const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(path => path && existsSync(path));
const errors = [], aiRequests = [];
let browser, page;
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const run = async selector => {
  const previous = (await current()).jobId;
  await page.locator(selector).click();
  await page.waitForFunction(id => {
    const s = window.attitudeDemo.tuning.state();
    return s.jobId > id && !s.running;
  }, { timeout: 120000, polling: 250 }, previous);
  const result = await current();
  assert.ok(result.result, result.status);
  return result;
};
const shot = async name => { await page.screenshot({ path: `${evidence}/${name}.png` }); console.log(`[shot] ${evidence}/${name}.png`); };
try {
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true,
    defaultViewport: { width: 1440, height: 900 }, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-background-timer-throttling"] });
  page = await browser.newPage();
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push(String(e)));
  page.on("request", r => { if (new URL(r.url()).pathname.startsWith("/api/ai/")) aiRequests.push(r.url()); });
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: evidence });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.attitudeDemo?.experiment));
  const fixture = await page.evaluate(() => {
    const archive = window.attitudeDemo.experiment.archive();
    delete archive.run;
    const c = archive.config;
    Object.assign(c, { seed: 23122, scenario: "manual", durationSec: 10, steadyFromSec: 6, autoCoarseAlign: false });
    Object.assign(c.imu, { gyroBiasDps: 0, gyroNoiseDps: 0, accelNoise: 1, linAccel: 0, vibration: 0, magNoise: 0 });
    for (const id of ["comp", "mahony", "madg"]) c.estimators[id].accelGate = false;
    c.estimators.comp.rampEnabled = false;
    c.estimators.comp.params.alpha = 5;
    return archive;
  });
  const clean = structuredClone(fixture);
  Object.assign(clean.config, { seed: 11942, initialAttitude: { kind: "random" } });
  clean.config.imu.accelNoise = 0;
  for (const [label, archive] of [["clean", clean], ["noise", fixture]]) {
    for (const alpha of [0.5, 5]) {
      const copy = structuredClone(archive); copy.config.estimators.comp.params.alpha = alpha;
      writeFileSync(`${evidence}/${label}-alpha-${alpha}.json`, JSON.stringify(copy, null, 2));
    }
  }
  const imported = await page.evaluate(a => window.attitudeDemo.experiment.importArchive(a), fixture);
  assert.equal(imported.ok, true, JSON.stringify(imported));
  await page.waitForFunction(() => window.attitudeDemo.state.simTime > 0.1);
  await page.locator("#btn-pause").click();
  const site = () => page.evaluate(() => {
    const api = window.attitudeDemo;
    const { toasts, chartSizes, ...rest } = api.experiment.site();
    return { config: api.experiment.config(10), site: rest, chartSizes: chartSizes.map(({ count, cap }) => ({ count, cap })),
      controls: ["mahony-kp", "mahony-ki", "madg-beta", "comp-alpha"].map(id => [id, document.getElementById(id).valueAsNumber,
        document.querySelector(`[data-num="${id}"]`).valueAsNumber]), display: api.state.source };
  });
  const before = await site();
  assert.equal(before.site.playing, false);
  await page.locator("#btn-tuning-open").click();
  await page.waitForSelector("#tuning-workbench[open]");
  await page.select("#tuning-estimator", "comp");
  assert.equal(await page.$eval("#tuning-source", e => !e.disabled && e.value === "simulation"), true);
  await shot("01-local-grid");
  const exploration = await run("#btn-tuning-run");
  assert.equal(exploration.result.mode, "exploratory");
  assert.equal(exploration.result.search.length, 12);
  assert.ok(exploration.best?.alpha < 1, JSON.stringify(exploration.best));
  assert.equal(await page.$eval("#tuning-ai", e => e.hidden), false);
  assert.deepEqual(aiRequests, []);
  assert.deepEqual(await site(), before, "选参不得改变现场");
  assert.ok(await page.$eval("#tuning-comp-readings", e => /σ/.test(e.textContent) && /基线/.test(e.textContent)));
  await shot("02-comparison");
  const verified = await run("#btn-tuning-verify");
  assert.equal(verified.result.acceptance?.kind, "locked", verified.status);
  assert.equal(verified.result.holdout.length, 4);
  assert.deepEqual(verified.result.locked, exploration.result.locked);
  assert.deepEqual(await site(), before, "独立验证不得改变现场");
  await shot("03-verified");
  for (const width of [1024, 760]) {
    await page.setViewport({ width, height: 768 });
    await page.waitForFunction(() => {
      const d = document.querySelector("#tuning-workbench"), b = d.querySelector(".tuning-actionbar");
      return d.getBoundingClientRect().right <= innerWidth && b.scrollWidth <= b.clientWidth + 1;
    });
    await shot(`verified-${width}`);
  }
  await page.setViewport({ width: 1440, height: 900 });
  await page.locator("#btn-tuning-export").click();
  await page.waitForFunction(() => /报告已导出/.test(document.querySelector("#tuning-status").textContent));
  let filename;
  for (let i = 0; i < 100 && !filename; i++) {
    filename = readdirSync(evidence).find(n => /^tuning-report-.*\.json$/.test(n));
    if (!filename) await delay(100);
  }
  assert.ok(filename, "调参报告应实际下载");
  const report = JSON.parse(readFileSync(`${evidence}/${filename}`, "utf8"));
  assert.equal(report.task.estimator, "comp");
  assert.equal(report.aiSearch?.requestsUsed ?? 0, 0);
  assert.equal(report.aiSearch?.candidatesUsed ?? 0, 0);
  assert.ok(report.baseline.every(r => Number.isFinite(r.metrics.find(m => m.id === "comp").steadyErrorStdDeg)));
  await page.locator("#btn-tuning-apply").click();
  await page.waitForFunction(() => /参数已应用/.test(document.querySelector("#tuning-status").textContent));
  const expected = structuredClone(before), alpha = verified.result.locked.alpha;
  expected.config.estimators.comp.params.alpha = alpha;
  expected.controls.find(row => row[0] === "comp-alpha").splice(1, 2, alpha, alpha);
  assert.deepEqual(await site(), expected, "只允许改 α，其他算法和曲线原样保留");
  await shot("04-applied");
  await (await page.$("#tuning-report-file")).uploadFile(`${evidence}/${filename}`);
  await page.waitForFunction(() => /只读报告已载入/.test(document.querySelector("#tuning-status").textContent));
  assert.match(await page.$eval("#tuning-report-view", e => e.textContent), /互补滤波/);
  assert.deepEqual(await site(), expected);
  await page.select("#tuning-estimator", "madg");
  assert.equal((await current()).result, null);
  assert.equal(await page.$eval("#tuning-source", e => e.disabled), false);
  assert.deepEqual(aiRequests, []);
  assert.deepEqual(errors, []);
  console.log(`[PASS] α 5 → ${alpha}；网格12组、独立验证、仅α读回、只读报告、零AI请求、控制台零错误；构建 ${report.buildId}`);
} catch (error) {
  if (page) { try { await shot("99-failure"); console.error((await current()).status); } catch { /* 页面可能未就绪 */ } }
  throw error;
} finally {
  try { await browser?.close(); } finally { cleanupArtifactDir(profile); }
}
