// 既有同构建桌面前端预览的布局/着色器探针：node scripts/tuning-layout-probe.mjs（默认 4174）。
// 静态预览：npm run build:desktop && npm run preview -- --mode desktop --port 4174。
// 不 build、不启动服务器、不请求 AI；只跑 World 合成 ESKF 物理参考选参/独立留出。
// 仅准备阶段 importArchive 写配置；formal 后 evaluate 全只读，交互只用原生 GUI。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import puppeteer from "puppeteer-core";
import { readProvenance } from "./build-provenance.mjs";
import { captureIdentity, captureDriftProblems, fetchServedProvenance, identityProblems } from "./served-build.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const distDir = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const url = process.env.TUNING_LAYOUT_URL ?? process.env.TUNING_PROBE_URL ?? "http://127.0.0.1:4174/";
const evidence = testArtifactTempDir("visual", "tuning-layout-");
const profile = testArtifactTempDir("smoke", "tuning-layout-");
const fixtureRoot = join(evidence, "fixtures"), downloadRoot = join(evidence, "downloads");
mkdirSync(fixtureRoot); mkdirSync(downloadRoot);
const sizes = [{ width: 1440, height: 900 }, { width: 1024, height: 760 }, { width: 760, height: 900 }];
const UI_TIMEOUT = 60000, JOB_TIMEOUT = 600000;
const controls = { gyroNoiseDps: "kalman-proc", obsNoise: "kalman-obs" };
const allControls = ["mahony-kp", "mahony-ki", "madg-beta", "comp-alpha", ...Object.values(controls)];
const keyButtons = ["#btn-tuning-apply", "#btn-tuning-export", "#btn-tuning-import"];
const observations = [], consoleMessages = [], errors = [], requests = [], bindings = [], jobs = [], results = [], reports = [];
const fixtures = { files: {}, hashes: {}, fileHashes: {}, seeds: [73122, 81041], frameCount: 1001, durationSec: 20 };
let browser, page, build, identity, before, after, formal = false, step = "preparation", sequence = 0, outcome = "incomplete", profileCleaned;
const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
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
const waitStatus = pattern => page.waitForFunction(source => new RegExp(source).test(document.querySelector("#tuning-status")?.textContent ?? ""),
  { timeout: UI_TIMEOUT }, pattern.source);
function assertZeroAi(s) {
  assert.deepEqual(requests, [], "不得尝试 AI 请求（探针也会拦截该路径）");
  if (s) { assert.equal(s.aiRequestsUsed, 0); assert.equal(s.aiCandidatesUsed, 0); }
}

async function prepareFixtures() {
  const unregister = register();
  try {
    const [{ World }, { scenarios }, { defaultExperimentConfig }, { serializeAttitudeCsv }, { DEG, qToEuler }] = await Promise.all([
      import("../src/core/world.ts"), import("../src/core/scenarios.ts"), import("../src/core/experiment-config.ts"),
      import("../src/core/csv-export.ts"), import("../src/core/quat.ts"),
    ]);
    const config = defaultExperimentConfig();
    Object.assign(config, { seed: fixtures.seeds[0], scenario: "manual", durationSec: 20, steadyFromSec: 6,
      solveRateHz: 50, autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
    Object.assign(config.imu, { gyroBiasDps: 0.5, gyroNoiseDps: 0.2, gyroWalkDps: 0.01, accelNoise: 0.1,
      magNoise: 0.1, linAccel: 0, vibration: 0 });
    for (const name of ["comp", "mahony", "madg"]) config.estimators[name].accelGate = false;
    config.estimators.comp.rampEnabled = false;
    Object.assign(config.estimators.kalman, { magEnabled: true, kalmanGate: "angle", kalmanResetCov: true,
      params: { gyroNoiseDps: 1.99, obsNoise: 0.005 } });
    fixtures.config = config;
    for (const [index, kind] of ["search", "holdout"].entries()) {
      const world = new World(scenarios.manual, fixtures.seeds[index]); world.setManualTarget([0, 0, 0]);
      const rows = Array.from({ length: 1001 }, (_, i) => {
        const imu = world.step(i === 0 ? 0 : 0.02, config.imu), q = { ...world.q }, e = qToEuler(q);
        return { t: i * 0.02, euler: [[e.roll * DEG, e.pitch * DEG, e.yaw * DEG]], err: [], quats: [], qTrue: q,
          imu, imuConsumed: imu, consumedSolveT: i * 0.02, sourceCalibrated: false };
      });
      const text = serializeAttitudeCsv(rows, [], "groundTruth", true, true, false,
        ["# imu=raw", "# fixture=synthetic-production-World; not hardware capture; qTrue=World.q"]);
      const dir = join(fixtureRoot, kind); mkdirSync(dir); // 每份 CSV 独占新空目录，脚本不在其中执行。
      fixtures.files[kind] = join(dir, "synthetic-world.csv"); writeFileSync(fixtures.files[kind], text, "utf8");
      fixtures.fileHashes[kind] = sha(text); fixtures.hashes[kind] = sha(text.replace(/^\uFEFF/, ""));
    }
    assert.notEqual(fixtures.hashes.search, fixtures.hashes.holdout);
  } finally { unregister(); }
}

async function checkBinding(label, final = false) {
  const local = readProvenance(distDir), served = await fetchServedProvenance(url);
  const pageBuild = page ? await page.evaluate(() => window.attitudeDemo.build()) : undefined;
  const problems = identityProblems({ localProvenance: local, served, pageBuild, distDir });
  if (identity.sourceDigest !== local?.sourceDigest) problems.push("当前源码与构建源码摘要不一致");
  if (final) {
    problems.push(...captureDriftProblems(root, identity, distDir));
    if (JSON.stringify(local) !== JSON.stringify(build)) problems.push("采集期间构建溯源发生变化");
  }
  bindings.push({ label, identity, local, served, pageBuild, problems });
  assert.deepEqual(problems, [], `${label} 必须绑定同一源码/产物/服务/页面构建`);
}

async function capture(label, selector = "#btn-tuning-open", reachable = false) {
  step = label;
  const dom = await page.evaluate(selector => {
    const api = window.attitudeDemo, dialog = document.querySelector("#tuning-workbench"), el = document.querySelector(selector);
    const rect = node => node?.getBoundingClientRect().toJSON() ?? null;
    const name = node => node ? `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""}${node.classList.length ? `.${[...node.classList].join(".")}` : ""}` : null;
    const body = dialog?.open && el && dialog.querySelector(".tuning-body").contains(el) ? dialog.querySelector(".tuning-body") : null;
    const r = rect(el), b = rect(body), inset = 3;
    const clip = { left: Math.max(0, b ? b.left + body.clientLeft : 0), top: Math.max(0, b ? b.top + body.clientTop : 0),
      right: Math.min(innerWidth, b ? b.left + body.clientLeft + body.clientWidth : innerWidth),
      bottom: Math.min(innerHeight, b ? b.top + body.clientTop + body.clientHeight : innerHeight) };
    const samples = r && r.width > 0 && r.height > 0 ? [
      ["center", r.left + r.width / 2, r.top + r.height / 2], ["top-left", r.left + inset, r.top + inset],
      ["top-right", r.right - inset, r.top + inset], ["bottom-left", r.left + inset, r.bottom - inset], ["bottom-right", r.right - inset, r.bottom - inset],
    ].map(([point, x, y]) => { const hit = document.elementFromPoint(x, y); return { point, x, y, hit: name(hit),
      matches: Boolean(hit && (hit === el || el.contains(hit))), header: name(hit?.closest("#app-header,.tuning-head")) }; }) : [];
    const s = api?.tuning.state();
    return { open: Boolean(dialog?.open), view: document.body.dataset.view, pageWidth: document.documentElement.scrollWidth,
      title: document.querySelector("#tuning-main-title")?.textContent, status: document.querySelector("#tuning-status")?.textContent,
      logStatus: document.querySelector("#tuning-log-status")?.textContent, dialog: rect(dialog?.open ? dialog : null),
      geometry: { selector, rect: r, body: b, clip, cornerInsetPx: inset, samples },
      headers: ["#app-header", ".tuning-head"].map(id => { const node = document.querySelector(id), style = node && getComputedStyle(node);
        return { selector: id, rect: rect(node), position: style?.position, top: style?.top, zIndex: style?.zIndex }; }),
      scroll: { windowX: scrollX, windowY: scrollY, containers: [...document.querySelectorAll(".tuning-body,.tuning-main,.tuning-scroll")]
        .map(node => ({ name: name(node), rect: rect(node), top: node.scrollTop, left: node.scrollLeft,
          width: node.clientWidth, height: node.clientHeight, scrollWidth: node.scrollWidth, scrollHeight: node.scrollHeight })) },
      controls: [...document.querySelectorAll(dialog?.open ? "#tuning-workbench input,#tuning-workbench select,#tuning-workbench button" : "#btn-pause,#btn-tuning-open,#view-seg button")]
        .map(node => ({ id: node.id, text: node.tagName === "BUTTON" ? node.textContent.trim() : undefined,
          value: node.value, checked: node.checked, disabled: node.disabled, visible: node.checkVisibility() })),
      state: s && { jobId: s.jobId, running: s.running, accepted: s.accepted, best: s.best, holdoutUsed: s.holdoutUsed,
        aiRequestsUsed: s.aiRequestsUsed, aiCandidatesUsed: s.aiCandidatesUsed, candidates: s.result?.search.length, mode: s.result?.mode } };
  }, selector);
  const screenshot = join(evidence, `${String(++sequence).padStart(3, "0")}-${label}-${page.viewport().width}.png`);
  await page.screenshot({ path: screenshot, fullPage: false });
  observations.push({ step, formal, viewport: page.viewport(), screenshot, dom, reachableChecked: reachable, visualReview: "pending" });
  console.log(`[shot] ${screenshot}`);
  if (dom.open) {
    const r = dom.dialog, viewport = page.viewport();
    assert.ok(r.left >= 0 && r.top >= 0 && r.right <= viewport.width + 1 && r.bottom <= viewport.height + 1, "工作台必须完整位于视口内");
  }
  if (reachable) {
    const { rect: r, clip, samples } = dom.geometry;
    assert.ok(r?.width > 0 && r.height > 0, `${selector} 必须有完整几何`);
    assert.ok(r.left >= clip.left - 0.5 && r.top >= clip.top - 0.5 && r.right <= clip.right + 0.5 && r.bottom <= clip.bottom + 0.5,
      `${selector} 全矩形必须在 body 可视口内：${JSON.stringify(dom.geometry)}`);
    assert.equal(samples.length, 5); assert.ok(samples.every(p => p.matches), `${selector} 中心及四角不得被头部或其它元素遮挡：${JSON.stringify(samples)}`);
  }
  assertZeroAi(dom.state); assert.deepEqual(consoleMessages.filter(m => ["error", "pageerror"].includes(m.type)), []);
}
async function reach(selector, label) {
  const target = await page.$(selector); assert.ok(target, `${selector} 必须存在`);
  try { await target.scrollIntoView(); } finally { await target.dispose(); }
  await capture(`${label}-reach`, selector, true);
}
async function click(selector, label, anchor = selector, settled) {
  assert.ok(formal); assert.ok(await usable(selector), `${selector} 必须可操作`);
  if (keyButtons.includes(selector)) assert.equal(page.viewport().width, 760, "关键按钮必须在 760 宽真实点击");
  await reach(selector, label);
  if (selector === "#btn-tuning-apply") assert.ok(await page.$eval(".tuning-body", el => el.scrollTop > 0), "应用前必须保留验收表滚动位置");
  await page.locator(selector).click();
  if (settled) await settled(); await capture(label, anchor);
}
async function select(selector, value, label) {
  assert.ok(formal); const found = await elements(selector); assert.equal(found.length, 1);
  assert.equal(found[0].tag, "SELECT"); assert.equal(found[0].disabled, false);
  const index = found[0].options.filter(o => !o.disabled).findIndex(o => o.value === value); assert.ok(index >= 0);
  await reach(selector, label); await page.locator(selector).click(); await page.keyboard.press("Home");
  for (let i = 0; i < index; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter"); assert.equal((await elements(selector))[0].value, value); await capture(label, selector, true);
}
async function upload(role, path, label) {
  assert.ok(formal); const button = role === "report" ? "#btn-tuning-import" : `#btn-tuning-${role}-log`;
  assert.equal((await elements(`#tuning-${role}-file`))[0]?.type, "file"); assert.ok(await usable(button));
  if (role === "report") assert.equal(page.viewport().width, 760, "导入报告必须在 760 宽真实点击");
  await reach(button, label);
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.locator(button).click()]);
  await chooser.accept([path]); await waitStatus(role === "report" ? /只读报告已载入/ : /日志已载入/);
  await capture(label, role === "report" ? "#tuning-report-view" : "#tuning-log-status");
  if (role === "report") {
    const target = await page.$("#tuning-report-view");
    try { await target.scrollIntoView(); } finally { await target.dispose(); }
    await capture(`${label}-report`, "#tuning-report-view", true);
  }
}
async function responsive(label, anchors) {
  for (const size of sizes) {
    await page.setViewport(size); await capture(`${label}-viewport`, anchors[0]);
    if (label === "verified-buttons" && size.width === 760) {
      const body = await page.$(".tuning-body"), box = await body.boundingBox(); await body.dispose();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel({ deltaY: 2000 });
      await page.waitForFunction(() => { const el = document.querySelector(".tuning-body"); return el.scrollTop >= el.scrollHeight - el.clientHeight - 1; });
      await capture("verified-scrolled-evidence", "#tuning-explanation");
      assert.ok(await page.$eval(".tuning-body", el => Math.abs(el.querySelector(".tuning-actionbar").getBoundingClientRect().top - el.getBoundingClientRect().top) < 1), "滚至底部后操作栏必须贴住滚动区顶边");
    }
    for (const selector of anchors) await reach(selector, `${label}-${selector.replace(/^[#.]/, "")}`);
  }
}
async function runJob(selector, expected, label) {
  const previous = (await current()).jobId;
  await click(selector, `${label}-start`);
  await page.waitForFunction(id => { const s = window.attitudeDemo.tuning.state(); return s.jobId > id && !s.running; },
    { timeout: JOB_TIMEOUT, polling: 100 }, previous);
  const s = await current(); jobs.push({ label, expected, jobId: s.jobId, status: s.status });
  assert.equal(s.jobId, previous + 1); assert.ok(s.result, s.status); assert.doesNotMatch(s.status, /失败|任务无效|已过期/);
  assert.equal(s.result.buildId, build.buildId); assertZeroAi(s);
  assert.equal(label === "grid" ? s.result.baseline.length + s.result.search.flatMap(i => i.runs).length : s.result.holdout.length, expected);
  await reach(".tuning-actionbar", `${label}-done`); results.push({ label, state: s }); return s;
}
function checkRuns(s) {
  for (const record of [...s.result.baseline, ...s.result.search.flatMap(item => item.runs), ...s.result.holdout]) {
    const { run } = record, stats = run.recordedStats, metric = run.metrics.find(m => m.id === "kalman");
    assert.equal(run.termination.reason, "completed"); assert.ok(Math.abs(run.window.endSec - 20) < 1e-6);
    assert.equal(stats.estimator, "kalman"); assert.equal(stats.reference, "external");
    assert.equal(stats.frames, 1001); assert.equal(stats.consumedFrames, 1001); assert.equal(stats.droppedFrames, 0); assert.equal(stats.rejectedRows, 0);
    assert.ok(metric?.n > 0 && Number.isFinite(metric.steadyRmse)); assert.equal(metric.numericalHealthChecked, true);
    assert.equal(metric.numericalFaults, 0); assert.equal(metric.covarianceResets, 0);
  }
}

try {
  build = readProvenance(distDir); identity = captureIdentity(root, distDir); await checkBinding("start");
  await prepareFixtures();
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(path => path && existsSync(path));
  assert.ok(executablePath, "设置 CHROME_PATH 指向 Chrome/Edge");
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, defaultViewport: sizes[0], timeout: 90000,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-gpu-watchdog"] });
  const context = await browser.createBrowserContext({ downloadBehavior: { policy: "allow", downloadPath: downloadRoot } });
  page = await context.newPage(); page.setDefaultTimeout(UI_TIMEOUT); page.setDefaultNavigationTimeout(90000);
  page.on("console", m => consoleMessages.push({ step, type: m.type(), text: m.text(), location: m.location() }));
  page.on("pageerror", e => consoleMessages.push({ step, type: "pageerror", text: String(e) }));
  await page.setRequestInterception(true);
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/ai/")) { requests.push({ step, path, method: request.method() }); void request.abort(); }
    else void request.continue();
  });
  await page.goto(url, { waitUntil: "networkidle0" }); await page.waitForFunction(() => Boolean(window.attitudeDemo?.experiment));
  await checkBinding("page-ready"); await capture("page-ready");
  // 唯一写状态的 evaluate；不预跑或装载调参工作台。
  const imported = await page.evaluate(config => { const api = window.attitudeDemo.experiment, archive = api.archive(); delete archive.run;
    archive.config = config; return api.importArchive(archive); }, fixtures.config);
  assert.equal(imported.ok, true, JSON.stringify(imported)); await capture("preparation-import");
  if (!(await site()).site.playing) { await page.locator("#btn-pause").click(); await capture("preparation-resume", "#btn-pause"); }
  await page.waitForFunction(() => window.attitudeDemo.experiment.site().simTime >= 0.25);
  await page.locator("#btn-pause").click(); await capture("preparation-paused", "#btn-pause");
  assert.equal((await site()).site.playing, false); assert.equal(await current(), null); formal = true;
  console.log(`[准备完成，formal 正式测试开始] kalman · ${build.buildId} · ${url} · ${evidence}`);
  await responsive("initial", ["#btn-tuning-open"]); await page.setViewport(sizes[0]); await capture("scene-viewport");
  for (const view of ["attitude", "gimbal", "quat", "attitude"]) {
    const frame = await page.evaluate(() => window.attitudeDemo.renderer.info.render.frame);
    await click(`#view-seg .seg-btn[data-view="${view}"]`, `view-${view}`, "#viewport", () => page.waitForFunction((expected, frame) =>
      document.body.dataset.view === expected && window.attitudeDemo.renderer.info.render.frame > frame + 1, { timeout: UI_TIMEOUT }, view, frame));
    const rendering = await page.evaluate(() => {
      const r = window.attitudeDemo.renderer, canvas = r.domElement;
      return { width: canvas.width, height: canvas.height, rect: canvas.getBoundingClientRect().toJSON(),
        lost: r.getContext().isContextLost(), calls: r.info.render.calls, triangles: r.info.render.triangles,
        failedPrograms: r.info.programs.filter(p => p.diagnostics?.runnable === false).length };
    });
    observations.at(-1).rendering = rendering;
    assert.ok(rendering.width > 0 && rendering.height > 0 && rendering.rect.width > 0 && rendering.rect.height > 0);
    assert.equal(rendering.lost, false); assert.ok(rendering.calls > 0 && rendering.triangles > 0); assert.equal(rendering.failedPrograms, 0);
  }
  before = await site(); assert.equal(before.site.paused, true); assert.deepEqual(before.config.estimators.kalman.params, fixtures.config.estimators.kalman.params);
  await click("#btn-tuning-open", "workbench-open", "#tuning-main-title", () => page.waitForSelector("#tuning-workbench[open]"));
  await select("#tuning-estimator", "kalman", "kalman-selected"); await select("#tuning-source", "recorded-imu", "recorded-selected");
  await upload("search", fixtures.files.search, "search-upload");
  assert.equal((await elements("#tuning-truth-confirm"))[0].checked, false);
  assert.equal((await elements('#tuning-evaluation option[value="physical"]'))[0].disabled, true);
  await click("#tuning-truth-confirm", "truth-aligned"); await select("#tuning-evaluation", "physical", "physical-selected");
  await responsive("workbench-initial", ["#tuning-estimator", "#btn-tuning-run", "#btn-tuning-import"]);
  const grid = await runJob("#btn-tuning-run", 13, "grid"); checkRuns(grid);
  assert.equal(grid.result.mode, "exploratory"); assert.equal(grid.result.search.length, 12); assert.equal(grid.accepted, false);
  assert.ok(grid.result.search.every(i => i.candidate.origin === "grid" && i.runs.length === 1));
  assert.equal(new Set(grid.result.search.map(i => i.candidate.effective.gyroNoiseDps)).size, 4);
  assert.equal(new Set(grid.result.search.map(i => i.candidate.effective.obsNoise)).size, 3);
  assert.ok(grid.result.locked); assert.equal(await usable("#btn-tuning-apply"), false); assert.equal(await usable("#btn-tuning-verify"), false);
  assert.deepEqual(await site(), before);
  await upload("holdout", fixtures.files.holdout, "holdout-upload");
  assert.equal((await elements("#tuning-holdout-independent"))[0].checked, false); assert.equal(await usable("#btn-tuning-verify"), false);
  await click("#tuning-holdout-independent", "independent-aligned");
  assert.match((await elements("#tuning-status"))[0].text, /已确认留出日志独立采集及参考对齐/);
  const final = await runJob("#btn-tuning-verify", 2, "holdout"); checkRuns(final);
  assert.equal(final.holdoutUsed, true); assert.equal(final.result.mode, "validated"); assert.equal(final.accepted, true, final.result.acceptance?.reason);
  assert.deepEqual(final.result.locked, grid.result.locked); assert.deepEqual(final.result.search, grid.result.search);
  assert.deepEqual(final.result.holdout.map(r => r.values), [before.config.estimators.kalman.params, final.result.locked]);
  assert.deepEqual(await site(), before);
  await responsive("verified-buttons", keyButtons); // 最后固定 760×900，以下三次操作都重新 scrollIntoView 并核几何。
  assert.deepEqual(page.viewport(), sizes[2]);
  after = structuredClone(before); Object.assign(after.config.estimators.kalman.params, final.result.locked);
  assert.deepEqual(Object.keys(final.result.locked).sort(), Object.keys(controls).sort());
  for (const [key, value] of Object.entries(final.result.locked)) {
    assert.notEqual(value, before.config.estimators.kalman.params[key]);
    const control = after.controls.find(c => c.id === controls[key]); control.value = control.number = value;
  }
  await click("#btn-tuning-apply", "apply-760", "#tuning-status", () => waitStatus(/参数已应用.*已核对读回/));
  assert.deepEqual(await site(), after, "只能修改 ESKF 两参数及对应数值/滑块读回，其余现场完整冻结");
  assert.equal(await usable("#btn-tuning-apply"), false);
  const existing = new Set(readdirSync(downloadRoot));
  await click("#btn-tuning-export", "export-760", "#tuning-status", () => waitStatus(/报告已导出/));
  let filename; const deadline = Date.now() + UI_TIMEOUT;
  while (!filename && Date.now() < deadline) {
    filename = readdirSync(downloadRoot).find(n => !existing.has(n) && /^tuning-report-\d+\.json$/.test(n));
    if (!filename) await delay(100);
  }
  assert.ok(filename, "报告必须实际下载，不拦截 Blob");
  const path = join(downloadRoot, filename), text = readFileSync(path, "utf8"), report = JSON.parse(text);
  reports.push({ path, sha256: sha(text) });
  assert.equal(report.restore, "read-only"); assert.equal(report.buildId, build.buildId);
  assert.equal(report.task.estimator, "kalman"); assert.equal(report.task.source, "recorded-imu"); assert.equal(report.task.evaluation, "physical");
  assert.deepEqual(report.task.baseConfig, before.config); assert.equal(report.task.holdoutIndependent, true);
  for (const role of ["search", "holdout"]) assert.equal(report.task.datasets[role].sha256, fixtures.hashes[role]);
  for (const key of ["mode", "locked", "selection", "acceptance"]) assert.deepEqual(report[key], copy(final.result[key]));
  const compact = r => ({ origin: r.origin, values: r.values, scenario: r.scenario, seed: r.seed, metrics: r.run.metrics,
    window: r.run.window, termination: r.run.termination, recordedStats: r.run.recordedStats });
  assert.deepEqual(report.baseline, copy(final.result.baseline.map(compact))); assert.deepEqual(report.holdout, copy(final.result.holdout.map(compact)));
  assert.deepEqual(report.search, copy(final.result.search.map(item => ({ candidate: item.candidate, runs: item.runs.map(compact) }))));
  assert.equal(report.aiSearch.requestsUsed, 0); assert.equal(report.aiSearch.candidatesUsed, 0);
  const oldState = await current(); await upload("report", path, "readonly-import-760");
  const { status: oldStatus, ...old } = oldState, { status: newStatus, ...now } = await current();
  assert.deepEqual(now, old, "只读导入不得改结果、任务或应用资格"); assert.deepEqual(await site(), after);
  assert.match((await elements("#tuning-report-view"))[0].text, /报告内历史结论，不决定当前应用资格/);
  assertZeroAi(await current()); outcome = "gui-assertions-passed-visual-review-pending";
} catch (error) {
  outcome = "failed"; process.exitCode = 1; errors.push({ step, type: "probe", text: String(error.stack ?? error) });
  if (page) { try { await capture("failure", "#tuning-status"); } catch { /* DOM/布局失败也尽力保留原始截图。 */ }
    try { const screenshot = join(evidence, "failure.png"); await page.screenshot({ path: screenshot });
      observations.push({ step: "failure-raw", screenshot, visualReview: "pending" }); } catch { /* 浏览器可能已关闭。 */ } }
  console.error(error);
} finally {
  try { if (identity) await checkBinding("end", true); }
  catch (error) { outcome = "failed"; process.exitCode = 1; errors.push({ step: "end-binding", text: String(error.stack ?? error) }); }
  try { await browser?.close(); }
  catch (error) { outcome = "failed"; process.exitCode = 1; errors.push({ step: "browser-close", text: String(error) }); }
  finally {
    if (requests.length || consoleMessages.some(m => ["error", "pageerror"].includes(m.type))) {
      outcome = "failed"; process.exitCode = 1; errors.push({ step: "final-console-ai", text: "console error/pageerror 或 AI 请求尝试非零" });
    }
    profileCleaned = cleanupArtifactDir(profile);
    writeFileSync(join(evidence, "browser-console.json"), JSON.stringify(consoleMessages, null, 2));
    writeFileSync(join(evidence, "probe-evidence.json"), JSON.stringify({ outcome, url, build, source: "synthetic-production-World; not hardware capture",
      estimator: "kalman", visualReview: "pending", lastStep: step, bindings, fixtures, before, after, jobs, results, reports,
      requests, errors, consoleErrors: consoleMessages.filter(m => ["error", "pageerror"].includes(m.type)).length,
      warnings: consoleMessages.filter(m => ["warn", "warning"].includes(m.type)), screenshots: observations.length, observations,
      profile, profileCleaned }, null, 2));
    console.log(`[${outcome}] ${build?.buildId ?? "no-build"}；截图须主代理逐张 Read，尚未视觉复核。`);
    console.log(`[evidence] ${join(evidence, "probe-evidence.json")}`);
  }
}
