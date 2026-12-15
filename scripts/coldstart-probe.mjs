// 桌面前端冷启动探针：先记录首屏网络请求，再展开调参面板确认专属 chunk 只在点击后出现。
// 静态预览：npm run build:desktop && npm run preview -- --mode desktop --port 4174。
// 仅验证浏览器中的桌面前端懒加载，不代表实际 Electron 验收。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { readProvenance } from "./build-provenance.mjs";
import { fetchServedProvenance, identityProblems } from "./served-build.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const url = process.env.TUNING_PROBE_URL ?? "http://localhost:4174/";
const distDir = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const served = await fetchServedProvenance(url);
assert.deepEqual(identityProblems({ localProvenance: readProvenance(distDir), served, distDir }), []);
const tuningAssets = readdirSync(new URL("../dist-desktop/assets/", import.meta.url)).filter(name => /^tuning.*\.js$/.test(name)).map(name => `assets/${name}`);
assert.ok(tuningAssets.length >= 3, `应找到 UI/core/worker 三个调参产物：${tuningAssets.join(",")}`);

const candidates = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].filter((p) => p && existsSync(p));
const profile = testArtifactTempDir("smoke", "tuning-cold-");
const shotDir = testArtifactTempDir("visual", "tuning-regression-");
const reportDir = testArtifactTempDir("smoke", "tuning-report-");
const errors = [];
const runJob = async (page, button = "#btn-tuning-run") => {
  const before = await page.evaluate(() => window.attitudeDemo.tuning.state().jobId);
  await page.locator(button).click();
  await page.waitForFunction(id => window.attitudeDemo.tuning.state().jobId > id, { timeout: 10000 }, before)
    .catch(async error => { throw new Error(`${button} 未启动：${await page.$eval("#tuning-status", el => el.textContent)}`, { cause: error }); });
  await page.waitForFunction(id => {
    const state = window.attitudeDemo.tuning.state();
    return state.jobId > id && !state.running;
  }, { timeout: 120000, polling: 250 }, before).catch(async error => {
    const status = await page.$eval("#tuning-status", el => el.textContent);
    throw new Error(`${button} 未完成：${status}`, { cause: error });
  });
  const state = await page.evaluate(() => window.attitudeDemo.tuning.state());
  assert.ok(state.result, state.status);
  return state;
};
const canApply = page => page.$eval("#btn-tuning-apply", el => el.checkVisibility() && !el.disabled);
const assertExploration = async (page, state) => {
  assert.equal(state.result.mode, "exploratory", state.status);
  assert.equal(state.result.holdout.length, 0, "网格不得读取留出");
  assert.equal(state.accepted, false);
  assert.equal(await canApply(page), false);
};
let browser;
try {
  browser = await puppeteer.launch({ executablePath: candidates[0], userDataDir: profile, headless: true,
    defaultViewport: { width: 1440, height: 900 }, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  const downloadCdp = await browser.target().createCDPSession();
  const downloadEvents = [];
  downloadCdp.on("Browser.downloadWillBegin", event => downloadEvents.push({ type: "begin", ...event }));
  downloadCdp.on("Browser.downloadProgress", event => downloadEvents.push({ type: "progress", ...event }));
  await downloadCdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: reportDir, eventsEnabled: true });
  const requests = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
  const cold = requests.slice();
  assert.deepEqual(tuningAssets.filter((name) => cold.includes(`/${name}`)), [], "冷启动不得下载调参 chunk");
  const launcher = "#btn-tuning-open";
  assert.equal(await page.$$eval(launcher, buttons => buttons.length), 1, "只保留一个入口");
  assert.equal(await page.$eval(launcher, button => button.matches("#panel > .panel-tools ~ .workspace-switch ~ #btn-tuning-open") && !button.closest(".panel-section")), true,
    "调参入口应在工具栏与工作模式栏之后，独立于可折叠分区");
  for (const view of ["gimbal", "quat", "attitude"]) {
    await page.click(`#view-seg [data-view=${view}]`);
    await page.waitForFunction(expected => document.body.dataset.view === expected, {}, view);
    assert.equal(await page.$eval(launcher, button => button.checkVisibility()), view === "attitude", `入口可见性：${view}`);
  }
  await page.click("#panel-expand-all");
  await page.click("#panel-collapse-all");
  assert.equal(await page.$eval(launcher, button => button.checkVisibility() && !button.disabled), true, "全部收起后调参入口仍可用");
  assert.deepEqual(tuningAssets.filter(name => requests.includes(`/${name}`)), [], "切视图与手风琴操作不得加载调参");
  mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: `${shotDir}/launcher.png`, fullPage: false });
  await page.click(launcher);
  await page.waitForFunction(() => document.querySelector("#tuning-workbench")?.open === true);
  const opened = await page.evaluate(() => ({
    status: document.querySelector("#tuning-status")?.textContent,
    tuningRequests: performance.getEntriesByType("resource").filter(entry => /tuning-(core|ui)-/.test(entry.name)).length,
    state: window.attitudeDemo.tuning.state(),
  }));
  assert.ok(opened.tuningRequests >= 2, `打开后应加载调参 UI/core，实测 ${opened.tuningRequests}`);
  assert.equal(opened.state.jobId, 0, "打开工作台不得自动运行");
  assert.equal(requests.some(path => /tuning\.worker-|\/api\/ai\//.test(path)), false, "打开工作台不得启动 Worker 或连接 AI");

  // 用公开档案入口装载可复现的恒定零偏场景。
  const imported = await page.evaluate(() => {
    const archive = window.attitudeDemo.experiment.archive();
    archive.config.imu.gyroBiasDps = 2;
    archive.config.imu.gyroNoiseDps = 0.05;
    archive.config.estimators.mahony.params = { kp: 1, ki: 0 };
    return window.attitudeDemo.experiment.importArchive(archive);
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  // 同一事件轮内取消，避免靠 Worker 耗时碰运气。
  const cancelled = await page.evaluate(() => {
    const { tuning } = window.attitudeDemo;
    document.querySelector("#btn-tuning-run").click();
    const started = tuning.state();
    const cancel = document.querySelector("#btn-tuning-cancel");
    const canCancel = cancel.checkVisibility() && !cancel.disabled;
    cancel.click();
    return { running: started.running, canCancel, jobId: started.jobId };
  });
  assert.equal(cancelled.running && cancelled.canCancel, true, "启动网格后必须可取消");
  await page.waitForFunction(id => {
    const state = window.attitudeDemo.tuning.state();
    return state.jobId === id && !state.running && !state.result;
  }, {}, cancelled.jobId);

  const firstGrid = await runJob(page);
  await assertExploration(page, firstGrid);
  assert.ok(firstGrid.best, firstGrid.status);
  const grid = await page.evaluate(() => ({
    rows: document.querySelectorAll("#tuning-table tbody tr").length,
    collapsed: Boolean(document.querySelector("#tuning-table")?.closest("details:not([open])")),
    workerRequests: performance.getEntriesByType("resource").filter((entry) => /tuning\.worker-|worker-core-/.test(entry.name)).length,
  }));
  assert.ok(grid.workerRequests >= 1);
  assert.ok(grid.rows >= 2, "即使累计表收起，也应能统计候选行");
  assert.equal(grid.collapsed, true, "累计表应默认折叠");
  await page.waitForSelector("#btn-tuning-verify:enabled", { visible: true });

  // 在验收之前改现场测试过期；恢复后仍可使用尚未消耗的同种子留出。
  const biasBefore = await page.$eval("#imu-gyro-bias", el => Number(el.value));
  const changeBias = value => page.$eval("#imu-gyro-bias", (el, next) => {
    el.value = String(next);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
  await changeBias(biasBefore + 0.1);
  await page.waitForFunction(() => {
    const verify = document.querySelector("#btn-tuning-verify");
    return !verify?.checkVisibility() || verify.disabled;
  });
  assert.equal(await canApply(page), false, "现场变化后旧结果不得应用");
  assert.deepEqual(await page.evaluate(() => window.attitudeDemo.experiment.config(10).estimators.mahony.params), { kp: 1, ki: 0 });
  await page.screenshot({ path: `${shotDir}/grid-stale.png`, fullPage: false });
  await changeBias(biasBefore);

  const freshGrid = await runJob(page);
  await assertExploration(page, freshGrid);
  await page.waitForSelector("#btn-tuning-verify:enabled", { visible: true });
  const verified = await runJob(page, "#btn-tuning-verify");
  assert.equal(verified.result.mode, "validated", verified.status);
  assert.equal(verified.result.acceptance?.kind, "locked", verified.status);
  assert.equal(verified.holdoutUsed, true);
  assert.equal(verified.accepted, true);
  assert.equal(await canApply(page), true, "留出通过后才应开放应用");
  assert.deepEqual(await page.evaluate(() => window.attitudeDemo.experiment.config(10).estimators.mahony.params), { kp: 1, ki: 0 });
  await page.screenshot({ path: `${shotDir}/grid-holdout.png`, fullPage: false });
  for (const width of [1024, 760]) {
    await page.setViewport({ width, height: 768 });
    await page.waitForFunction(() => {
      const dialog = document.querySelector("#tuning-workbench");
      const action = dialog.querySelector(".tuning-actionbar");
      return dialog.getBoundingClientRect().right <= innerWidth && action.scrollWidth <= action.clientWidth + 1;
    });
    await page.screenshot({ path: `${shotDir}/verified-${width}.png`, fullPage: false });
  }
  await page.setViewport({ width: 1440, height: 900 });
  await page.click("#btn-tuning-apply");
  const applied = await page.evaluate(() => ({
    status: document.querySelector("#tuning-status")?.textContent ?? "",
    config: window.attitudeDemo.experiment.config(10).estimators.mahony.params,
    bias: Number(document.querySelector("#imu-gyro-bias")?.value),
  }));
  assert.match(applied.status, /参数已应用/);
  assert.equal(await canApply(page), false, "应用后必须立即关闭入口，防止重复提交");
  assert.deepEqual(applied.config, verified.result.locked, "实际参数必须读回为通过验收的候选");
  assert.ok(applied.config.ki > 0, `应用后 Mahony 参数未更新：${JSON.stringify(applied.config)}`);
  assert.ok(Math.abs(applied.bias - biasBefore) < 1e-9, "恢复拖动后的现场应回到原始偏置");
  console.log(`[PASS] 网格仅探索 ${grid.rows} 行 · 取消及过期拦截 · 显式留出后应用读回 ${applied.config.kp}/${applied.config.ki}`);
  console.log(`[shot] ${shotDir}/grid-stale.png`);
  console.log(`[shot] ${shotDir}/grid-holdout.png`);

  // 真实日志：外部真值物理模式、无真值静止模式、行为诊断模式。
  const header = ["t_ms", "gyro_x_dps", "gyro_y_dps", "gyro_z_dps", "accel_x_ms2", "accel_y_ms2", "accel_z_ms2", "mag_x_ut", "mag_y_ut", "mag_z_ut"];
  const rows = Array.from({ length: 100 }, (_, i) => [i * 5, 0, 0, 0, 0, 0, 9.80665, 30, 0, 40]);
  const withTruth = ["# imu=raw", [...header, "truth_qw", "truth_qx", "truth_qy", "truth_qz"].join(","),
    ...rows.map(row => [...row, 1, 0, 0, 0].join(","))].join("\n");
  const noTruth = ["# imu=raw", header.join(","), ...rows.map(row => row.join(","))].join("\n");
  const truthCsv = `${shotDir}/truth.csv`;
  const noTruthCsv = `${shotDir}/no-truth.csv`;
  writeFileSync(truthCsv, withTruth, "utf8");
  writeFileSync(noTruthCsv, noTruth, "utf8");
  await page.select("#tuning-source", "recorded-imu");
  await (await page.$("#tuning-search-file")).uploadFile(truthCsv);
  await page.waitForFunction(() => /选参日志已载入/.test(document.querySelector("#tuning-status")?.textContent ?? ""));
  await page.select("#tuning-evaluation", "physical");
  assert.equal(await page.$eval("#tuning-truth-confirm", el => el.checked), false, "上传日志不得自动确认真值");
  await page.click("#tuning-truth-confirm");
  const physicalLog = await runJob(page);
  await assertExploration(page, physicalLog);
  assert.equal(physicalLog.result.evaluation, "physical");
  assert.match(physicalLog.result.selection.kind, /^(keep-baseline|locked)$/);
  assert.equal(await page.$eval("#btn-tuning-export", el => el.disabled), false, "运行后应可导出只读报告");

  // 门槛 A：同一日志的生产回放终态必须与 Worker 基线终态一致。
  await page.$eval("#replay-speed", element => {
    element.value = "0";
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const replayImported = await page.evaluate(text => window.attitudeDemo.replay.import(text, "tuning-truth.csv"), withTruth);
  assert.match(replayImported, /^ok:/);
  await page.waitForFunction(() => {
    const info = window.attitudeDemo.replay.info;
    return info.frames > 0 && info.idx >= info.frames;
  }, { timeout: 30000 });
  const trajectory = await page.evaluate(() => {
    const live = window.attitudeDemo.ests.find(estimator => estimator.id === "mahony")?.q;
    const worker = window.attitudeDemo.tuning.state()?.result?.baseline?.[0]?.run?.finalQuats?.mahony;
    return { live, worker };
  });
  assert.ok(trajectory.live && trajectory.worker, "缺少生产/Worker 终态");
  const maxDiff = sign => Math.max(...["w", "x", "y", "z"].map(key => Math.abs(trajectory.live[key] - sign * trajectory.worker[key])));
  const maxDQ = Math.min(maxDiff(1), maxDiff(-1));
  assert.ok(maxDQ < 1e-6, `生产回放与 Worker 终态不一致，最大分量差 ${maxDQ}`);
  await page.evaluate(() => window.attitudeDemo.replay.stop());
  console.log(`[PASS] 生产回放 vs Worker Mahony 终态最大分量差 ${maxDQ.toExponential(2)}`);

  await (await page.$("#tuning-search-file")).uploadFile(noTruthCsv);
  await page.waitForFunction(() => /无真值/.test(document.querySelector("#tuning-status")?.textContent ?? ""));
  assert.equal(await page.$eval("#tuning-evaluation", el => el.value), "diagnostic");
  await page.select("#tuning-evaluation", "static");
  await page.$eval("#tuning-static-confirm", el => { if (!el.checked) el.click(); });
  const staticLog = await runJob(page);
  await assertExploration(page, staticLog);
  assert.equal(staticLog.result.evaluation, "static");

  await page.select("#tuning-evaluation", "diagnostic");
  const diagnosticLog = await runJob(page);
  await assertExploration(page, diagnosticLog);
  assert.equal(diagnosticLog.result.evaluation, "diagnostic");
  assert.equal(diagnosticLog.result.selection.kind, "diagnostic");
  assert.equal(diagnosticLog.best, null);
  await page.$eval("#tuning-result", element => element.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: `${shotDir}/recorded-diagnostic.png`, fullPage: false });
  console.log(`[PASS] 真实日志三模式 · 物理：${physicalLog.result.selection.kind} · 静止：${staticLog.result.selection.kind} · 诊断不锁定`);
  console.log(`[shot] ${shotDir}/recorded-diagnostic.png`);

  // 报告真实下载 + 只读导入：新页面隔离长交互状态。
  const reportPage = await browser.newPage();
  await reportPage.setViewport({ width: 1440, height: 900 });
  await reportPage.bringToFront();
  reportPage.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  reportPage.on("pageerror", error => errors.push(String(error)));
  await reportPage.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
  await reportPage.click("#btn-tuning-open");
  await reportPage.waitForFunction(() => document.querySelector("#tuning-workbench")?.open === true);
  await assertExploration(reportPage, await runJob(reportPage));
  const beforeReport = await reportPage.evaluate(() => window.attitudeDemo.experiment.config(10).estimators.mahony.params);
  await reportPage.evaluate(() => {
    const native = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      globalThis.__lastReportBlob = blob;
      return native.call(this, blob);
    };
  });
  await reportPage.click("#btn-tuning-export");
  await reportPage.waitForFunction(() => /报告已导出/.test(document.querySelector("#tuning-status")?.textContent ?? ""));
  await reportPage.waitForFunction(() => globalThis.__lastReportBlob instanceof Blob);
  const reportText = await reportPage.evaluate(() => globalThis.__lastReportBlob.text());
  await new Promise(resolve => setTimeout(resolve, 300));
  const started = downloadEvents.find(event => event.type === "begin" && event.suggestedFilename?.endsWith(".json"));
  const received = downloadEvents.filter(event => event.type === "progress" && event.guid === started?.guid)
    .some(event => event.totalBytes === Buffer.byteLength(reportText, "utf8") && event.receivedBytes === event.totalBytes);
  assert.ok(started, `报告没有发起浏览器下载：${JSON.stringify(downloadEvents)}`);
  assert.ok(received, `浏览器没有接收完整报告字节：${JSON.stringify(downloadEvents)}`);
  const reportPath = `${reportDir}/tuning-report.json`;
  writeFileSync(reportPath, reportText, "utf8");
  assert.doesNotMatch(reportText, /"frames"\s*:/, "报告不得包含原始 IMU 帧");
  assert.match(reportText, /quaternion-attitude-demo\/tuning-report/);
  await (await reportPage.$("#tuning-report-file")).uploadFile(reportPath);
  await reportPage.waitForFunction(() => /只读报告已载入/.test(document.querySelector("#tuning-status")?.textContent ?? ""));
  const afterReport = await reportPage.evaluate(() => ({
    config: window.attitudeDemo.experiment.config(10).estimators.mahony.params,
    view: document.querySelector("#tuning-report-view")?.textContent ?? "",
  }));
  assert.deepEqual(afterReport.config, beforeReport, "导入报告不得应用参数");
  assert.equal(await canApply(reportPage), false, "导入报告不得解锁应用");
  assert.match(afterReport.view, /只读调参报告/);
  await reportPage.$eval("#tuning-report-view", element => element.scrollIntoView({ block: "center" }));
  await reportPage.screenshot({ path: `${shotDir}/report-readonly.png`, fullPage: false });
  console.log(`[PASS] 报告下载 ${reportPath.split(/[\\/]/).at(-1)} · 无原始帧 · 只读导入不改配置`);
  console.log(`[shot] ${shotDir}/report-readonly.png`);
  console.log(`[PASS] 冷启动 0 个调参请求；打开后加载 ${opened.tuningRequests} 个调参资源；状态：${opened.status}`);
} finally {
  try { await browser?.close(); } finally {
    cleanupArtifactDir(profile);
    cleanupArtifactDir(reportDir);
  }
  if (errors.length) console.error(errors.join("\n"));
}
assert.equal(errors.length, 0, "页面有 console error 或 pageerror");
