// recorded-IMU GUI 探针；npm run build:desktop 后再运行。本脚本不 build、不读取真实 Key。
// 默认 comp→kalman；LIVE=1 + ESTIMATOR=comp|kalman 仅一次真实确认，URL 指向已启动的同源代理。
// 配置导入仅在各新页面准备阶段；formal 后 evaluate/DOM 查询全只读，操作仅原生 GUI。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import puppeteer from "puppeteer-core";
import { readProvenance } from "./build-provenance.mjs";
import { captureIdentity, captureDriftProblems, fetchServedProvenance, identityProblems } from "./served-build.mjs";
import { createTuningAiServer } from "./tuning-ai-server.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const live = process.env.TUNING_SOURCE_LIVE === "1";
const selected = process.env.TUNING_SOURCE_ESTIMATOR ?? (live ? "comp" : "both");
assert.ok(["comp", "kalman", ...(!live ? ["both"] : [])].includes(selected), "LIVE 必须选择一个算法，确保仅一次真实确认");
const estimators = selected === "both" ? ["comp", "kalman"] : [selected];
const root = fileURLToPath(new URL("..", import.meta.url));
const distDir = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const evidence = testArtifactTempDir("visual", "tuning-source-");
const profile = testArtifactTempDir("smoke", "tuning-source-");
const fixtureRoot = join(evidence, "fixtures"), downloadRoot = join(evidence, "downloads");
mkdirSync(fixtureRoot); mkdirSync(downloadRoot);
const UI_TIMEOUT = 60000, JOB_TIMEOUT = 600000, MODEL_TIMEOUT = 180000;
const KEY = "source-probe-loopback-only", MODEL = "fake-tuning-source";
const controls = { alpha: "comp-alpha", gyroNoiseDps: "kalman-proc", obsNoise: "kalman-obs" };
const allControls = ["mahony-kp", "mahony-ki", "madg-beta", ...Object.values(controls)];
const sizes = [{ width: 1440, height: 900 }, { width: 1024, height: 760 }, { width: 760, height: 900 }];
const errors = [], consoleMessages = [], requests = [], responses = [], upstreamCalls = [], upstreamErrors = [];
const observations = [], jobs = [], summaries = [], preparations = [], results = [], reports = [], fixtures = {};
let browser, page, proxy, upstream, url, build, estimator, formal = false, step = "准备", sequence = 0, outcome = "incomplete";
const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
const valueKey = value => JSON.stringify(Object.entries(value).sort());
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
});
const close = async server => { if (server?.listening) { server.closeIdleConnections?.(); await new Promise(resolve => server.close(resolve)); } };
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const site = () => page.evaluate(ids => {
  const api = window.attitudeDemo, { toasts, chartSizes, ...frozen } = api.experiment.site();
  const { sourceKind, simResets } = api.plumbing();
  return { config: api.experiment.config(10), site: frozen, chartSizes: chartSizes.map(({ count, cap }) => ({ count, cap })),
    controls: ids.map(id => ({ id, value: document.getElementById(id).valueAsNumber,
      number: document.querySelector(`[data-num="${id}"]`).valueAsNumber, step: document.getElementById(id).step })),
    sourceKind, simResets, displaySource: api.state.source };
}, allControls);
const elements = selector => page.$$eval(selector, list => list.map(el => ({ tag: el.tagName, type: el.getAttribute("type"),
  text: el.textContent?.trim() ?? "", visible: el.checkVisibility(), disabled: el.matches(":disabled"), checked: el.checked,
  value: el.value, options: el instanceof HTMLSelectElement ? [...el.options].map(o => ({ value: o.value, disabled: o.disabled })) : [] })));
const usable = async selector => (await elements(selector)).some(el => el.visible && !el.disabled);
const operable = async selector => { const found = await elements(selector); assert.equal(found.length, 1, `${selector} 必须唯一`);
  assert.ok(found[0].visible && !found[0].disabled, `${selector} 必须实际可操作`); return found[0]; };
const waitStatus = pattern => page.waitForFunction(source => new RegExp(source).test(document.querySelector("#tuning-status")?.textContent ?? ""),
  { timeout: UI_TIMEOUT }, pattern.source);
const apiPaths = () => requests.map(r => r.path);
const frozenApi = paths => { assert.deepEqual(apiPaths(), paths, "本地复算、上传、下载不得发出 AI 请求"); assert.deepEqual(upstreamErrors, []); };

async function prepareFixtures() {
  const unregister = register();
  try {
    const [{ World }, { scenarios }, { defaultExperimentConfig }, { serializeAttitudeCsv, serializeRawImuCsv }, { DEG, qToEuler }] = await Promise.all([
      import("../src/core/world.ts"), import("../src/core/scenarios.ts"), import("../src/core/experiment-config.ts"),
      import("../src/core/csv-export.ts"), import("../src/core/quat.ts"),
    ]);
    for (const id of estimators) {
      const config = defaultExperimentConfig();
      Object.assign(config, { seed: id === "comp" ? 23122 : 73122, scenario: "manual", durationSec: 20, steadyFromSec: 6,
        solveRateHz: 50, autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
      Object.assign(config.imu, { gyroBiasDps: id === "comp" ? 0 : 0.5, gyroWalkDps: id === "comp" ? 0 : 0.01,
        gyroNoiseDps: id === "comp" ? 0.05 : 0.2, accelNoise: id === "comp" ? 1 : 0.1,
        magNoise: 0.1, linAccel: 0, vibration: 0 });
      for (const name of ["comp", "mahony", "madg"]) config.estimators[name].accelGate = false;
      config.estimators.comp.rampEnabled = false;
      Object.assign(config.estimators.kalman, { magEnabled: true, kalmanGate: "angle", kalmanResetCov: true });
      config.estimators[id].params = id === "comp" ? { alpha: 5 } : { gyroNoiseDps: 1.99, obsNoise: 0.005 };
      const make = seed => {
        const world = new World(scenarios.manual, seed); world.setManualTarget([0, 0, 0]);
        return Array.from({ length: 1001 }, (_, i) => {
          const imu = world.step(i === 0 ? 0 : 0.02, config.imu), q = { ...world.q }, e = qToEuler(q);
          return { t: i * 0.02, euler: [[e.roll * DEG, e.pitch * DEG, e.yaw * DEG]], err: [], quats: [], qTrue: q,
            imu, imuConsumed: imu, consumedSolveT: i * 0.02, sourceCalibrated: false };
        });
      };
      const search = make(config.seed), holdout = make(config.seed + 7919);
      const meta = ["# imu=raw", "# fixture=synthetic-production-World; not hardware capture; qTrue=World.q"];
      const physical = rows => serializeAttitudeCsv(rows, [], "groundTruth", true, true, false, meta);
      const texts = { search: physical(search), shifted: physical(search.map(row => ({ ...row, t: row.t + 1700000000 }))),
        holdout: physical(holdout), noTruth: serializeRawImuCsv(search.map(row => ({ t: row.t, ...row.imu })), meta) };
      fixtures[id] = { config, seeds: [config.seed, config.seed + 7919], files: {}, hashes: {}, fileHashes: {}, frameCount: 1001, durationSec: 20 };
      for (const [kind, text] of Object.entries(texts)) {
        const dir = join(fixtureRoot, `${id}-${kind}`); mkdirSync(dir); // 每份 fixture 各用新空目录，绝不在其中执行脚本。
        const path = join(dir, "synthetic-world.csv"); writeFileSync(path, text, "utf8");
        fixtures[id].files[kind] = path; fixtures[id].fileHashes[kind] = sha(text);
        // File.text() 按 UTF-8 解码时去掉 BOM；任务指纹使用解码文本，另保留原始文件哈希。
        fixtures[id].hashes[kind] = sha(text.replace(/^\uFEFF/, ""));
      }
      assert.notEqual(fixtures[id].hashes.search, fixtures[id].hashes.holdout);
    }
  } finally { unregister(); }
}

async function capture(label, anchor = "#tuning-main-title", responsive = false) {
  step = `${estimator}-${label}`;
  const number = String(++sequence).padStart(3, "0");
  for (const viewport of responsive ? sizes : [sizes[0]]) {
    await page.setViewport(viewport);
    const targetSelector = (await elements(anchor)).some(el => el.visible) ? anchor : "#tuning-main-title";
    const target = await page.$(targetSelector); assert.ok(target, `证据锚点 ${targetSelector}`);
    await target.scrollIntoView(); await target.dispose();
    const dom = await page.evaluate(selector => {
      const dialog = document.querySelector("#tuning-workbench"), target = document.querySelector(selector), r = target.getBoundingClientRect();
      if (!dialog?.open) return { open: false, text: document.body.innerText, pageWidth: document.documentElement.scrollWidth,
        anchor: selector, anchorVisible: target.checkVisibility() && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth };
      const rect = dialog.getBoundingClientRect(), s = window.attitudeDemo.tuning.state();
      return { open: dialog.open, title: document.querySelector("#tuning-main-title").textContent,
        text: dialog.innerText, status: document.querySelector("#tuning-status").textContent,
        estimator: document.querySelector("#tuning-estimator").value, source: document.querySelector("#tuning-source").value,
        anchor: selector, anchorVisible: target.checkVisibility() && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth,
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, pageWidth: document.documentElement.scrollWidth,
        containers: [...dialog.querySelectorAll(".tuning-shell,.tuning-body,.tuning-main,.tuning-actionbar")].map(el => ({ name: el.className, width: el.clientWidth, scroll: el.scrollWidth })),
        inputs: [...dialog.querySelectorAll("input,select,button")].map(el => ({ id: el.id, text: el.textContent,
          value: el.value, checked: el.checked, visible: el.checkVisibility(), disabled: el.disabled })),
        state: s && { jobId: s.jobId, running: s.running, accepted: s.accepted, best: s.best, holdoutUsed: s.holdoutUsed,
          aiRequestsUsed: s.aiRequestsUsed, aiCandidatesUsed: s.aiCandidatesUsed, candidates: s.result?.search.length, mode: s.result?.mode } };
    }, targetSelector);
    const screenshot = `${number}-${step}-${viewport.width}.png`;
    await page.screenshot({ path: join(evidence, screenshot), fullPage: false });
    observations.push({ step, viewport, screenshot, dom, visualReview: "pending" });
    assert.ok(dom.anchorVisible, "截图必须展示目标证据");
    if (dom.open) {
      assert.ok(dom.rect.left >= -1 && dom.rect.right <= viewport.width + 1 && dom.rect.top >= -1 && dom.rect.bottom <= viewport.height + 1, "弹窗必须位于视口内");
      assert.ok(dom.pageWidth <= viewport.width + 1, "页面不能横向溢出");
      for (const c of dom.containers) assert.ok(c.scroll <= c.width + 1, `${viewport.width} 下 ${c.name} 不得横向溢出`);
    }
    assert.deepEqual(errors, [], "控制台错误与 pageerror 必须为零");
    console.log(`[shot] ${join(evidence, screenshot)}`);
  }
  if (responsive) await page.setViewport(sizes[0]);
}
async function click(selector, label, anchor = selector, settled) {
  assert.ok(formal); await operable(selector); await page.locator(selector).click();
  if (settled) await settled(); await capture(label, anchor);
}
async function select(selector, value, label) {
  assert.ok(formal); const found = await operable(selector); assert.equal(found.tag, "SELECT");
  const index = found.options.filter(o => !o.disabled).findIndex(o => o.value === value); assert.ok(index >= 0, `${value} 必须是可选项`);
  // 一次原生下拉选择：键盘按可用选项顺序操作，不使用 select()/派发事件。
  await page.locator(selector).click(); await page.keyboard.press("Home");
  for (let i = 0; i < index; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter"); assert.equal((await elements(selector))[0].value, value); await capture(label, selector);
}
async function upload(role, path, label) {
  assert.ok(formal); const button = role === "report" ? "#btn-tuning-import" : `#btn-tuning-${role}-log`;
  assert.equal((await elements(`#tuning-${role}-file`))[0]?.type, "file"); await operable(button);
  const before = await page.$eval("#tuning-status", el => el.textContent);
  const independent = (await elements("#tuning-holdout-independent"))[0].checked;
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.locator(button).click()]); await chooser.accept([path]);
  await page.waitForFunction((before, independent, role) => {
    const text = document.querySelector("#tuning-status").textContent;
    return (role === "report" ? /只读报告已载入/ : /日志已载入/).test(text) &&
      (text !== before || independent && !document.querySelector("#tuning-holdout-independent").checked);
  }, { timeout: UI_TIMEOUT }, before, independent, role);
  await capture(label, role === "report" ? "#tuning-report-view" : "#tuning-log-status");
}
async function runJob(action, expected, label) {
  const previous = (await current()).jobId, progress = [];
  await action(); const deadline = Date.now() + JOB_TIMEOUT; let s;
  do {
    s = await current();
    if (s.jobId > previous) {
      assert.equal(s.jobId, previous + 1); assert.doesNotMatch(s.status, /失败|任务无效|已过期/);
      const match = s.status.match(/复算中\s+(\d+)\s*\/\s*(\d+)/);
      if (match) { const entry = { done: Number(match[1]), total: Number(match[2]) }; assert.equal(entry.total, expected);
        if (progress.at(-1)?.done !== entry.done) progress.push(entry); }
      if (!s.running) break;
    }
    await delay(25);
  } while (Date.now() < deadline);
  jobs.push({ estimator, label, jobId: s.jobId, expected, progress });
  assert.ok(s.jobId > previous && !s.running && s.result, `${label} 未完成：${s.status}`);
  assert.ok(progress.some(p => p.done > 0), "必须观察到真实 DOM 进度，不能从终态推断复算次数");
  assert.equal(s.result.buildId, build.buildId); await capture(`${label}-done`); return s;
}
function checkRuns(s, truth = true) {
  for (const record of [...s.result.baseline, ...s.result.search.flatMap(item => item.runs), ...s.result.holdout]) {
    const run = record.run, stats = run.recordedStats, m = run.metrics.find(m => m.id === estimator);
    assert.equal(run.termination.reason, "completed"); assert.ok(Math.abs(run.window.endSec - 20) < 1e-6);
    assert.ok(Math.abs(run.termination.endSec - 20) < 1e-6); assert.equal(stats.estimator, estimator);
    assert.equal(stats.frames, 1001); assert.equal(stats.consumedFrames, 1001); assert.equal(stats.droppedFrames, 0);
    assert.equal(stats.rejectedRows, 0); assert.equal(stats.reference, truth ? "external" : "none");
    assert.ok(stats.maxSubstepSec <= 0.05 + 1e-12); assert.ok(Number.isFinite(stats.behavior.driftRmsDeg));
    if (truth) assert.ok(m?.n > 0 && Number.isFinite(m.steadyRmse));
    else if (estimator === "comp") assert.deepEqual(run.metrics, []);
    if (estimator === "comp" && truth) assert.ok(Number.isFinite(m.steadyErrorStdDeg));
    if (estimator === "kalman") {
      assert.ok(Number.isFinite(stats.firstSolveSec) && stats.firstSolveSec > 0);
      assert.equal(m.numericalHealthChecked, true); assert.equal(m.numericalFaults, 0); assert.equal(m.covarianceResets, 0);
      for (const prefix of ["steadyNisAccel", "steadyNisMag"]) { assert.ok(m[`${prefix}Count`] > 0); assert.ok(Number.isFinite(m[`${prefix}Mean`])); }
      assert.equal(m.neesBiasCount, 0); assert.equal(m.steadyNeesBiasCount, 0);
      assert.ok(!Number.isFinite(m.neesBiasMean) && !Number.isFinite(m.steadyNeesBiasMean), "没有已知零偏真值，bias NEES 必须不可用");
      if (truth) assert.ok(m.steadyNeesAttCount > 0 && Number.isFinite(m.steadyNeesAttMean));
      else { assert.equal(m.n, 0); assert.ok(!Number.isFinite(m.rmse) && !Number.isFinite(m.steadyRmse));
        assert.equal(m.neesAttCount, 0); assert.equal(m.steadyNeesAttCount, 0); assert.ok(!Number.isFinite(m.steadyNeesAttMean)); }
    }
  }
}
async function exploratory(s, before, count) {
  assert.equal(s.result.mode, "exploratory"); assert.deepEqual(s.result.holdout, []); assert.equal(s.result.acceptance, null);
  assert.equal(s.holdoutUsed, false); assert.equal(s.accepted, false); assert.equal(s.result.search.length, count);
  assert.equal(new Set(s.result.search.map(i => valueKey(i.candidate.effective))).size, count);
  assert.equal(await usable("#btn-tuning-apply"), false); assert.deepEqual(await site(), before, "隔离复算不得改变现场");
}
async function aiRounds(initial, before) {
  let accumulated = initial;
  for (let round = 1; round <= (live ? 1 : 2); round++) {
    const paths = apiPaths(), upstreamBefore = upstreamCalls.length;
    await click("#btn-ai-request", `ai${round}-preview`, "#ai-confirm", () => page.waitForSelector("#btn-ai-send:enabled", { visible: true }));
    frozenApi([...paths, "/api/ai/session"]); assert.equal(upstreamCalls.length, upstreamBefore, "预览不能请求上游");
    assert.equal((await current()).aiRequestsUsed, round - 1);
    const confirmation = (await elements("#ai-confirm-text"))[0].text;
    const bytes = Number(confirmation.match(/(\d+)\s*字节/)?.[1]); assert.ok(bytes > 0);
    await click("#btn-ai-send", `ai${round}-response`, "#ai-result", () => page.waitForFunction(() => {
      const result = document.querySelector("#ai-result"), status = document.querySelector("#ai-status").textContent;
      return result.querySelector("input[type=checkbox]:enabled") || /AI 未给出新的有效候选|AI 搜索已停止/.test(status);
    }, { timeout: MODEL_TIMEOUT }));
    frozenApi([...paths, "/api/ai/session", "/api/ai/advise"]);
    const request = requests.at(-1).request, payload = JSON.parse(request.postData() ?? await request.fetchPostData());
    assert.deepEqual(Object.keys(payload).sort(), ["summarySha256", "summaryText"]);
    const text = payload.summaryText, summary = JSON.parse(text);
    assert.equal(sha(text), payload.summarySha256); assert.equal(Buffer.byteLength(text), bytes);
    assert.equal(summary.estimator, estimator); assert.equal(summary.source, "recorded-imu"); assert.equal(summary.evaluation, "physical");
    assert.deepEqual(Object.keys(summary.parameters).sort(), Object.keys(fixtures[estimator].config.estimators[estimator].params).sort());
    assert.deepEqual(summary.search.map(item => item.candidate), accumulated.result.search.map(item => ({ ...item.candidate.effective, origin: item.candidate.origin })));
    const measured = (sent, runs) => { assert.equal(sent.length, runs.length); sent.forEach((r, i) => {
      assert.deepEqual([r.case, r.seed, r.termination], [runs[i].scenario, runs[i].seed, runs[i].run.termination.reason]);
      assert.equal(r.metrics.steadyRmse, runs[i].run.metrics.find(m => m.id === estimator).steadyRmse);
      assert.equal(r.behavior.driftRmsDeg, runs[i].run.recordedStats.behavior.driftRmsDeg);
    }); };
    measured(summary.baseline.runs, accumulated.result.baseline); summary.search.forEach((item, i) => measured(item.runs, accumulated.result.search[i].runs));
    assert.deepEqual(Object.keys(summary.baseline).sort(), [...Object.keys(fixtures[estimator].config.estimators[estimator].params), "runs"].sort());
    assert.equal(summary.round.index, round); assert.equal(summary.round.candidatesUsed, accumulated.aiCandidatesUsed);
    assert.equal(summary.round.requestLimit, 2); assert.equal(summary.round.candidateLimit, 8);
    assert.equal(summary.data.captureCompleteness, "unknown"); assert.equal(summary.data.search.sha256, fixtures[estimator].hashes.search);
    assert.doesNotMatch(text, /"(?:frames|rawImu|finalQuats|holdout|holdoutSeeds|baseConfig|config|apiKey|token)"\s*:/i);
    if (!live) { assert.equal(upstreamCalls.length, round); assert.equal(upstreamCalls.at(-1).text, text); }
    summaries.push({ estimator, round, bytes, sha256: payload.summarySha256, text });
    const suggested = await current(); assert.equal(suggested.jobId, accumulated.jobId); assert.deepEqual(suggested.result, accumulated.result);
    assert.equal(suggested.aiRequestsUsed, round); assert.equal(suggested.aiCandidatesUsed, accumulated.aiCandidatesUsed);
    const boxes = await page.$$eval("#ai-result input[type=checkbox]", inputs => inputs.filter(el => el.checkVisibility() && !el.disabled)
      .map(el => ({ text: el.closest("label").textContent, checked: el.checked })));
    assert.ok(boxes.length <= 4); if (!live) assert.equal(boxes.length, 4);
    if (!boxes.length) { assert.equal(live, true); assert.match((await elements("#ai-status"))[0].text, /未给出新的有效候选/); accumulated = suggested; break; }
    assert.ok(boxes.every(box => box.checked));
    const values = boxes.map(box => { const match = box.text.match(estimator === "comp" ? /α\s*([\d.e+-]+)/ : /Q\s*σ\s*([\d.e+-]+)°\/s\s*\/\s*R\s*σ\s*([\d.e+-]+)/);
      assert.ok(match, `可见候选必须展示参数：${box.text}`); return estimator === "comp" ? { alpha: Number(match[1]) } : { gyroNoiseDps: Number(match[1]), obsNoise: Number(match[2]) }; });
    assert.equal(new Set(values.map(valueKey)).size, values.length);
    assert.ok(values.every(v => !accumulated.result.search.some(i => valueKey(i.candidate.effective) === valueKey(v))));
    if (!live) assert.deepEqual(values, upstreamCalls.at(-1).candidates);
    const buttons = await page.$$("#ai-result button"); let compute;
    for (const button of buttons) if (await button.evaluate(el => el.checkVisibility() && !el.disabled && /复算.*候选/.test(el.textContent))) { assert.ok(!compute); compute = button; }
    assert.ok(compute, "AI 卡必须有唯一可操作的复算入口");
    const previous = accumulated;
    accumulated = await runJob(async () => { await compute.click(); await capture(`ai${round}-compute-start`, "#ai-result"); }, 1 + boxes.length, `ai${round}-compute`);
    await Promise.all(buttons.map(button => button.dispose()));
    await exploratory(accumulated, before, previous.result.search.length + boxes.length); checkRuns(accumulated);
    assert.deepEqual(accumulated.result.search.slice(0, previous.result.search.length), previous.result.search);
    assert.deepEqual(accumulated.result.search.slice(previous.result.search.length).map(i => ({ origin: i.candidate.origin, values: i.candidate.effective })), values.map(values => ({ origin: "ai", values })));
    assert.deepEqual(accumulated.result.baseline, initial.result.baseline); assert.equal(accumulated.aiCandidatesUsed, previous.aiCandidatesUsed + boxes.length);
    assert.equal(await page.$$eval("#ai-result input,#ai-result button", list => list.some(el => el.checkVisibility() && !el.disabled)), false, "已提交卡片不可复用");
    assert.ok((await elements("#ai-result .tuning-ai-card")).length); frozenApi([...paths, "/api/ai/session", "/api/ai/advise"]);
    await capture(`ai${round}-retained`, "#ai-result .tuning-ai-card", round === 2);
  }
  if (!live) { assert.equal(accumulated.aiRequestsUsed, 2); assert.equal(accumulated.aiCandidatesUsed, 8); assert.equal(accumulated.result.search.length, 20); }
  else assert.equal(accumulated.aiRequestsUsed, 1);
  return accumulated;
}
async function reportRoundtrip(final, before, directory, label, apply = false) {
  const existing = new Set(readdirSync(directory)), paths = apiPaths();
  await click("#btn-tuning-export", `${label}-export`, "#tuning-status", () => waitStatus(/报告已导出/));
  let filename; const deadline = Date.now() + UI_TIMEOUT;
  while (!filename && Date.now() < deadline) { filename = readdirSync(directory).find(n => !existing.has(n) && /^tuning-report-\d+\.json$/.test(n)); if (!filename) await delay(100); }
  assert.ok(filename, "报告必须实际下载，不能拦截 Blob"); const path = join(directory, filename), text = readFileSync(path, "utf8"), report = JSON.parse(text);
  assert.equal(report.restore, "read-only"); assert.equal(report.buildId, build.buildId); assert.equal(report.task.estimator, estimator);
  assert.equal(report.task.source, "recorded-imu"); assert.equal(report.task.evaluation, final.result.evaluation);
  assert.deepEqual(report.task.baseConfig, before.config); assert.equal(report.task.datasets.search.sha256, fixtures[estimator].hashes[final.result.evaluation === "physical" ? "search" : "noTruth"]);
  if (final.holdoutUsed) { assert.equal(report.task.holdoutIndependent, true); assert.equal(report.task.datasets.holdout.sha256, fixtures[estimator].hashes.holdout); }
  for (const key of ["mode", "locked", "selection", "acceptance"]) assert.deepEqual(report[key], copy(final.result[key]));
  const compact = r => ({ origin: r.origin, values: r.values, scenario: r.scenario, seed: r.seed, metrics: r.run.metrics,
    window: r.run.window, termination: r.run.termination, recordedStats: r.run.recordedStats });
  assert.deepEqual(report.baseline, copy(final.result.baseline.map(compact))); assert.deepEqual(report.holdout, copy(final.result.holdout.map(compact)));
  assert.deepEqual(report.search, copy(final.result.search.map(item => ({ candidate: item.candidate, runs: item.runs.map(compact) }))));
  if (final.aiRequestsUsed) { assert.equal(report.aiSearch.requestsUsed, final.aiRequestsUsed); assert.equal(report.aiSearch.candidatesUsed, final.aiCandidatesUsed);
    assert.equal(report.aiSearch.requestLimit, 2); assert.equal(report.aiSearch.candidateLimit, 8); assert.equal(report.aiSearch.rounds.reduce((n, r) => n + r.candidateCount, 0), final.aiCandidatesUsed); }
  assert.doesNotMatch(text, /"(?:rawImu|finalQuats|apiKey|token)"\s*:|"frames"\s*:\s*[[{]/i); assert.ok(!text.includes(KEY));
  const expected = structuredClone(before);
  if (apply && final.accepted) {
    await click("#btn-tuning-apply", `${label}-apply`, "#tuning-main-title", () => waitStatus(/参数已应用.*已核对读回/));
    Object.assign(expected.config.estimators[estimator].params, final.result.locked);
    for (const [key, value] of Object.entries(final.result.locked)) { const control = expected.controls.find(c => c.id === controls[key]); control.value = control.number = value; }
    assert.equal(await usable("#btn-tuning-apply"), false);
  } else assert.equal(await usable("#btn-tuning-apply"), false);
  assert.deepEqual(await site(), expected, "只允许所选算法参数与对应两种控件读回改变");
  const oldState = await current(); await upload("report", path, `${label}-readonly-import`);
  const { status: oldStatus, ...old } = oldState, { status: newStatus, ...now } = await current();
  assert.deepEqual(now, old, "只读导入不得启动任务、改变结果或解锁应用"); assert.deepEqual(await site(), expected);
  assert.match((await elements("#tuning-report-view"))[0].text, /报告内历史结论，不决定当前应用资格/);
  await capture(`${label}-report`, "#tuning-report-view", label === "physical"); frozenApi(paths);
  reports.push({ estimator, label, path, sha256: sha(text), accepted: final.accepted }); return expected;
}
async function probe(id) {
  estimator = id; formal = false; step = `${id}-preparation`;
  const downloadDir = join(downloadRoot, id); mkdirSync(downloadDir);
  const context = await browser.createBrowserContext({ downloadBehavior: { policy: "allow", downloadPath: downloadDir } });
  page = await context.newPage(); page.setDefaultTimeout(UI_TIMEOUT); page.setDefaultNavigationTimeout(90000);
  page.on("console", m => { const entry = { estimator: id, step, type: m.type(), text: m.text(), location: m.location() }; consoleMessages.push(entry); if (m.type() === "error") errors.push(entry); });
  page.on("pageerror", e => { const entry = { estimator: id, step, type: "pageerror", text: String(e) }; consoleMessages.push(entry); errors.push(entry); });
  page.on("request", request => { const path = new URL(request.url()).pathname; if (path.startsWith("/api/ai/")) requests.push({ estimator: id, path, method: request.method(), request }); });
  page.on("response", async response => {
    if (new URL(response.url()).pathname !== "/api/ai/advise") return;
    try { responses.push({ estimator: id, status: response.status(), body: await response.json() }); }
    catch (error) { responses.push({ estimator: id, status: response.status(), error: String(error) }); }
  });
  await page.goto(url, { waitUntil: "networkidle0" }); await page.waitForFunction(() => Boolean(window.attitudeDemo?.experiment));
  assert.deepEqual(identityProblems({ localProvenance: build, served: await fetchServedProvenance(url), distDir, pageBuild: await page.evaluate(() => window.attitudeDemo.build()) }), []);
  // 唯一有副作用的 evaluate；本页尚未进入 formal，且不装载/预跑被测调参功能。
  const imported = await page.evaluate(config => { const api = window.attitudeDemo.experiment, archive = api.archive(); delete archive.run;
    archive.config = config; return api.importArchive(archive); }, fixtures[id].config);
  assert.equal(imported.ok, true, JSON.stringify(imported));
  if (!(await site()).site.playing) await page.locator("#btn-pause").click();
  await page.waitForFunction(() => window.attitudeDemo.experiment.site().simTime >= 0.25); await page.locator("#btn-pause").click();
  const before = await site(); assert.equal(before.site.playing, false); assert.equal(before.site.paused, true);
  assert.deepEqual(before.config.estimators[id].params, fixtures[id].config.estimators[id].params); assert.equal(await current(), null);
  preparations.push({ estimator: id, method: "new-context/archive-import-before-formal", source: "synthetic-production-World", before });
  formal = true; console.log(`[准备完成，正式测试开始] ${id} · ${live ? "一次真实确认" : "回环假上游"} · ${build.buildId}`);
  const pathsBefore = apiPaths(); await capture("formal-start", "#btn-tuning-open");
  await click("#btn-tuning-open", "open", "#tuning-main-title"); await select("#tuning-estimator", id, "estimator");
  await select("#tuning-source", "recorded-imu", "recorded-source"); await upload("search", fixtures[id].files.search, "search-upload");
  assert.equal((await elements("#tuning-truth-confirm"))[0].checked, false);
  assert.equal((await elements('#tuning-evaluation option[value="physical"]'))[0].disabled, true);
  assert.equal(await usable("#btn-tuning-verify"), false); assert.equal(await usable("#btn-tuning-apply"), false);
  await click("#tuning-truth-confirm", "truth-confirmed"); assert.equal((await elements("#tuning-evaluation"))[0].value, "physical");
  assert.match((await elements("#tuning-status"))[0].text, /已确认选参参考来源与对齐/);
  const grid = await runJob(() => click("#btn-tuning-run", "grid-start"), 13, "grid");
  await exploratory(grid, before, 12); checkRuns(grid); assert.equal(grid.result.baseline.length, 1);
  assert.equal(grid.aiRequestsUsed, 0); assert.equal(grid.aiCandidatesUsed, 0);
  assert.equal(await usable("#btn-tuning-verify"), false, "尚未导入并确认独立留出");
  assert.ok(grid.result.search.every(i => i.candidate.origin === "grid" && i.runs.length === 1));
  if (id === "kalman") { assert.equal(new Set(grid.result.search.map(i => i.candidate.effective.gyroNoiseDps)).size, 4);
    assert.equal(new Set(grid.result.search.map(i => i.candidate.effective.obsNoise)).size, 3); }
  const table = await page.$("#tuning-table"), handle = await table.evaluateHandle(el => el.closest("details").querySelector("summary"));
  await handle.asElement().click(); await capture("grid-details", "#tuning-table", true); await handle.dispose(); await table.dispose(); frozenApi(pathsBefore);
  const explored = id === "comp" || live ? await aiRounds(grid, before) : grid, locked = explored.result.locked;
  if (!live) assert.ok(locked, "固定合成正例必须能锁定候选");
  if (locked) { assert.deepEqual(Object.keys(locked).sort(), Object.keys(before.config.estimators[id].params).sort());
    assert.deepEqual(explored.best, locked); assert.equal(explored.result.search.filter(i => valueKey(i.candidate.effective) === valueKey(locked)).length, 1); }
  for (const [kind, name] of [["search", "same-file"], ["shifted", "shifted-copy"]]) {
    await upload("holdout", fixtures[id].files[kind], `${name}-upload`); await click("#tuning-holdout-independent", `${name}-confirmed`, "#tuning-log-status");
    assert.match((await elements("#tuning-log-status"))[0].text, /与选参输入相同/);
    assert.equal(await usable("#btn-tuning-verify"), false); assert.equal((await current()).jobId, explored.jobId); assert.equal((await current()).holdoutUsed, false);
  }
  await upload("holdout", fixtures[id].files.holdout, "independent-unconfirmed");
  assert.equal((await elements("#tuning-holdout-independent"))[0].checked, false); assert.equal(await usable("#btn-tuning-verify"), false);
  await capture("holdout-confirmation-required", "#tuning-holdout-row", true); await click("#tuning-holdout-independent", "independent-confirmed");
  assert.match((await elements("#tuning-status"))[0].text, /已确认留出日志独立采集及参考对齐/);
  let final = explored;
  if (locked) {
    final = await runJob(() => click("#btn-tuning-verify", "verify-start"), 2, "independent-verify"); checkRuns(final);
    assert.equal(final.holdoutUsed, true); assert.equal(final.result.mode, "validated"); assert.equal(final.result.holdout.length, 2);
    assert.deepEqual(final.result.locked, locked); assert.deepEqual(final.result.search, explored.result.search);
    assert.deepEqual(final.result.holdout.map(r => r.values), [before.config.estimators[id].params, locked]);
    assert.equal(final.accepted, final.result.acceptance?.kind === "locked"); if (!live) assert.equal(final.accepted, true, final.result.acceptance?.reason);
    assert.equal(await usable("#btn-tuning-verify"), false); assert.deepEqual(await site(), before);
    await capture("verified", "#tuning-holdout-table", true);
  } else { assert.equal(live, true); assert.equal(await usable("#btn-tuning-verify"), false); await capture("baseline-retained"); }
  results.push({ estimator: id, phase: "physical", result: final });
  const after = await reportRoundtrip(final, before, downloadDir, "physical", true), physicalPaths = apiPaths();
  if (live) { assert.deepEqual(await site(), after); await context.close(); page = null; return; }
  // ESKF 固定 4×3 网格排除当前基线；应用了网格点后，诊断只有另外 11 个有效候选。
  const diagnosticCount = id === "kalman" && final.accepted && grid.result.search.some(i => valueKey(i.candidate.effective) === valueKey(locked)) ? 11 : 12;
  await upload("search", fixtures[id].files.noTruth, "no-truth-upload");
  assert.equal((await elements("#tuning-evaluation"))[0].value, "diagnostic");
  assert.equal((await elements('#tuning-evaluation option[value="physical"]'))[0].disabled, true);
  await select("#tuning-evaluation", "static", "static-selected"); assert.equal(await usable("#btn-tuning-run"), false);
  await click("#tuning-static-confirm", "static-confirmed");
  for (const mode of ["static", "diagnostic"]) {
    if (mode === "diagnostic") await select("#tuning-evaluation", mode, "diagnostic-selected");
    const diagnosed = await runJob(() => click("#btn-tuning-run", `${mode}-start`), 1 + diagnosticCount, mode);
    await exploratory(diagnosed, after, diagnosticCount); checkRuns(diagnosed, false); assert.equal(diagnosed.result.evaluation, mode);
    assert.equal(await usable("#btn-tuning-verify"), false); assert.equal(await usable("#btn-tuning-apply"), false);
    if (mode === "diagnostic") { assert.equal(diagnosed.result.locked, null); assert.equal(diagnosed.result.selection.kind, "diagnostic"); }
    results.push({ estimator: id, phase: mode, result: diagnosed }); await capture(`${mode}-no-unlock`, id === "kalman" ? "#tuning-kalman-readings" : "#tuning-main-title", mode === "diagnostic");
    await reportRoundtrip(diagnosed, after, downloadDir, mode); frozenApi(physicalPaths);
  }
  assert.deepEqual(await site(), after); await context.close(); page = null;
}

try {
  await prepareFixtures();
  if (live) url = process.env.TUNING_SOURCE_URL ?? process.env.TUNING_PROBE_URL ?? "http://127.0.0.1:8787/";
  else {
    upstream = createServer((req, res) => { let body = ""; req.on("data", chunk => { body += chunk; }); req.on("end", () => {
      try {
        assert.equal(req.url, "/v1/chat/completions"); assert.equal(req.headers.authorization, `Bearer ${KEY}`);
        const payload = JSON.parse(body), user = payload.messages.find(m => m.role === "user").content, text = user.slice(user.indexOf("\n") + 1), summary = JSON.parse(text);
        assert.equal(summary.estimator, "comp"); assert.ok(upstreamCalls.length < 2, "假上游最多两次确认");
        const { min, max, step } = summary.parameters.alpha.control, seen = new Set([summary.baseline.alpha, ...summary.search.map(i => i.candidate.alpha)]);
        const candidates = Array.from({ length: Math.round((max - min) / step) + 1 }, (_, i) => Number((min + i * step).toFixed(8)))
          .filter(alpha => !seen.has(alpha)).slice(0, 4).map(alpha => ({ alpha })); assert.equal(candidates.length, 4);
        upstreamCalls.push({ text, candidates });
        const content = JSON.stringify({ observations: [`合成日志假上游第 ${upstreamCalls.length} 轮；只作为待复算假设`], hypotheses: ["α 候选必须本地复算"],
          searchSpace: { alpha: [min, max] }, candidates, validation: ["最后只复核一组锁定参数的独立合成日志"], risks: ["合成日志不是硬件精度验收"] });
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
      } catch (error) { upstreamErrors.push(String(error)); res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); }
    }); });
    const upstreamPort = await listen(upstream), reservation = createServer(), port = await listen(reservation);
    await close(reservation); // 生产代理按实际端口校验 Host/Origin；两端口均由 OS 分配。
    proxy = createTuningAiServer({ dist: distDir, port, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, model: MODEL, apiKey: KEY, timeoutMs: MODEL_TIMEOUT });
    await listen(proxy.server, port); url = `http://127.0.0.1:${port}/`;
  }
  build = readProvenance(distDir); const identity = captureIdentity(root, distDir);
  assert.equal(identity.sourceDigest, build.sourceDigest, "源码必须与构建一致");
  assert.deepEqual(identityProblems({ localProvenance: build, served: await fetchServedProvenance(url), distDir }), []);
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(path => path && existsSync(path));
  assert.ok(executablePath, "设置 CHROME_PATH 指向 Chrome/Edge");
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, defaultViewport: sizes[0], timeout: 90000,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-gpu-watchdog"] });
  for (const id of estimators) await probe(id);
  assert.deepEqual(errors, []); assert.deepEqual(upstreamErrors, []);
  assert.equal(requests.filter(r => r.path === "/api/ai/advise").length, live ? 1 : estimators.includes("comp") ? 2 : 0);
  const finalBuild = readProvenance(distDir); assert.deepEqual(finalBuild, build, "测试期间构建不得漂移");
  assert.deepEqual(captureDriftProblems(root, identity, distDir), [], "测试期间源码与产物不得漂移");
  assert.deepEqual(identityProblems({ localProvenance: finalBuild, served: await fetchServedProvenance(url), distDir }), []);
  outcome = "gui-assertions-passed-visual-review-pending";
  console.log(`[PASS GUI] ${estimators.join("→")} · ${build.buildId} · ${evidence}；合成日志；截图待逐张视觉复核。`);
} catch (error) {
  if (page) { try { await capture("failure", "#tuning-status"); } catch { /* 页面或布局失败也尽力保留原始截图。 */ }
    try { await page.screenshot({ path: join(evidence, "failure.png") }); } catch { /* 浏览器可能已关闭。 */ } }
  outcome = "failed"; errors.push({ step, type: "probe", text: String(error.stack ?? error) }); throw error;
} finally {
  try { await browser?.close(); } finally {
    cleanupArtifactDir(profile); await close(proxy?.server); await close(upstream);
    writeFileSync(join(evidence, "browser-console.json"), JSON.stringify(consoleMessages, null, 2));
    writeFileSync(join(evidence, "browser-summary.json"), JSON.stringify({ outcome, build, url, mode: live ? "live" : "loopback-fake",
      estimators, source: "synthetic-production-World", screenshots: observations.length, visualReview: "pending",
      consoleErrors: consoleMessages.filter(m => ["error", "pageerror"].includes(m.type)).length,
      consoleWarnings: consoleMessages.filter(m => ["warn", "warning"].includes(m.type)).length,
      phases: results.map(r => ({ estimator: r.estimator, phase: r.phase, accepted: r.result.accepted, locked: r.result.result.locked, selection: r.result.result.selection, acceptance: r.result.result.acceptance })), reports }, null, 2));
    writeFileSync(join(evidence, "summary-requests.json"), JSON.stringify(summaries, null, 2));
    writeFileSync(join(evidence, "probe-evidence.json"), JSON.stringify({ outcome, mode: live ? "live" : "loopback-fake", url, build,
      estimators, lastStep: step, preparations, fixtures, reports, errors, upstreamErrors, upstreamCount: upstreamCalls.length,
      requests: requests.map(({ request, ...entry }) => entry), responses, jobs, results, observations, visualReview: "pending" }, null, 2));
    console.log(`[evidence] ${join(evidence, "probe-evidence.json")}`);
  }
}
