// ESKF v2 两噪声闭环：默认桌面静态预览 4174；本地对照后 AI 可见但不点击、不请求，不启动代理。
// 静态预览：npm run build:desktop && npm run preview -- --mode desktop --port 4174。
// 固定 4×3 网格、3 选参/8 留出；累计预算 20，AI 零请求账本；实测核对结果解释与候选来源。
// 冻结现场、仅写 Q/R，覆盖留出/应用/只读报告/无改善/三视图；执行后才可据实报告通过。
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
const profile = testArtifactTempDir("smoke", "tuning-kalman-");
const evidence = testArtifactTempDir("visual", "tuning-kalman-");
const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(path => path && existsSync(path));
const errors = [], aiRequests = [];
const controls = ["mahony-kp", "mahony-ki", "madg-beta", "comp-alpha", "kalman-proc", "kalman-obs"];
const diagnostics = ["steadyNisAccel", "steadyNisMag", "steadyNeesAtt", "steadyNeesBias"];
let browser, page;
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const run = async selector => {
  const previous = (await current()).jobId;
  await page.locator(selector).click();
  await page.waitForFunction(id => {
    const s = window.attitudeDemo.tuning.state();
    return s.jobId > id && !s.running;
  }, { timeout: 240000, polling: 250 }, previous);
  const state = await current();
  assert.ok(state.result, state.status);
  assert.doesNotMatch(state.status, /失败|任务无效/);
  return state;
};
const shot = async name => { await page.screenshot({ path: `${evidence}/${name}.png` }); console.log(`[shot] ${evidence}/${name}.png`); };
const site = () => page.evaluate(ids => {
  const api = window.attitudeDemo;
  const { toasts, chartSizes, ...rest } = api.experiment.site();
  return { config: api.experiment.config(10), site: rest, chartSizes: chartSizes.map(({ count, cap }) => ({ count, cap })),
    controls: ids.map(id => [id, document.getElementById(id).valueAsNumber,
      document.querySelector(`[data-num="${id}"]`).valueAsNumber, document.getElementById(id).step]), display: api.state.source };
}, controls);
const assertDiagnostics = records => {
  for (const record of records) {
    const metric = (record.run ?? record).metrics.find(m => m.id === "kalman");
    assert.ok(metric);
    for (const key of diagnostics) {
      assert.ok(Number.isSafeInteger(metric[`${key}Count`]) && metric[`${key}Count`] >= 0, key);
      if (metric[`${key}Count`] > 0) assert.ok(Number.isFinite(metric[`${key}Mean`]), key);
    }
    for (const key of ["nisAccelRejectedCount", "nisMagRejectedCount", "numericalFaults", "covarianceResets"]) {
      assert.ok(Number.isSafeInteger(metric[key]) && metric[key] >= 0, key);
    }
    assert.equal(metric.numericalHealthChecked, true);
    assert.equal(metric.numericalFaults, 0);
    assert.equal(metric.covarianceResets, 0);
  }
};
const assertZeroAi = state => {
  assert.equal(state.aiRequestsUsed, 0, "未点击 AI 时不得消耗请求");
  assert.equal(state.aiCandidatesUsed, 0, "本路径不得产生 AI 候选");
  assert.deepEqual(aiRequests, [], "静态预览不得自动请求 AI 接口");
};
const assertExplanation = async (result, phase) => {
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  const sameValues = (a, b) => a.gyroNoiseDps === b.gyroNoiseDps && a.obsNoise === b.obsNoise;
  const pairReadings = (base, runs) => {
    assert.equal(runs.length, base.length, "解释必须使用完整配对");
    assert.equal(new Set(runs.map(r => `${r.scenario}/${r.seed}`)).size, runs.length);
    return runs.map(record => {
      const baseline = base.find(r => r.scenario === record.scenario && r.seed === record.seed);
      assert.ok(baseline, "解释必须按同工况、同种子配对");
      const metrics = [baseline, record].map(r => {
        assert.equal(r.run.termination.reason, "completed");
        const metric = r.run.metrics.find(m => m.id === "kalman");
        assert.ok(metric && metric.n > 0 && Number.isFinite(metric.steadyRmse) && Number.isFinite(metric.max));
        return metric;
      });
      return { scenario: record.scenario, seed: record.seed, baseline: metrics[0], candidate: metrics[1] };
    });
  };
  const scenarioReadings = pairs => [...new Set(pairs.map(p => p.scenario))].map(scenario => {
    const group = pairs.filter(p => p.scenario === scenario);
    const baseline = mean(group.map(p => p.baseline.steadyRmse));
    return { scenario, baseline, deltaDeg: mean(group.map(p => p.candidate.steadyRmse - p.baseline.steadyRmse)),
      limitDeg: Math.max(0.05, baseline * 0.1) };
  });
  const ranked = result.search.map(item => {
    const pairs = pairReadings(result.baseline, item.runs);
    return { item, pairs, delta: mean(scenarioReadings(pairs).map(s => s.deltaDeg)) };
  }).sort((a, b) => a.delta - b.delta);
  const best = result.locked ? ranked.find(r => sameValues(r.item.candidate.effective, result.locked)) : ranked[0];
  assert.ok(best, "解释必须对应锁定候选或平均误差最低的对照值");
  const base = phase === "独立留出" ? result.holdout.filter(r => !sameValues(r.values, result.locked)) : result.baseline;
  const runs = phase === "独立留出" ? result.holdout.filter(r => sameValues(r.values, result.locked)) : best.item.runs;
  assertDiagnostics([...base, ...runs]);
  const pairs = pairReadings(base, runs), scenarios = scenarioReadings(pairs);
  const improvement = -mean(scenarios.map(s => s.deltaDeg));
  const improvementLimit = Math.max(0.02, mean(scenarios.map(s => s.baseline)) * 0.05);
  const worstScenario = scenarios.reduce((a, b) => b.deltaDeg - b.limitDeg > a.deltaDeg - a.limitDeg ? b : a);
  const worstPeak = pairs.map(p => ({ scenario: p.scenario, seed: p.seed,
    deltaDeg: p.candidate.max - p.baseline.max, limitDeg: Math.max(1, p.baseline.max * 0.2) }))
    .reduce((a, b) => b.deltaDeg - b.limitDeg > a.deltaDeg - a.limitDeg ? b : a);
  const baselineConverged = pairs.filter(p => Number.isFinite(p.baseline.convergedAt)).length;
  const candidateConverged = pairs.filter(p => Number.isFinite(p.candidate.convergedAt)).length;
  const convergenceLost = pairs.filter(p => Number.isFinite(p.baseline.convergedAt) && !Number.isFinite(p.candidate.convergedAt)).length;
  const angle = value => `${value.toFixed(4)}°`, verdict = passed => passed ? "通过" : "未通过";
  const explanation = await page.$eval("#tuning-explanation", e => ({ open: e.open,
    summary: e.querySelector("summary").textContent,
    headers: [...e.querySelectorAll("#tuning-criteria-table th")].map(c => c.textContent),
    rows: [...e.querySelectorAll("#tuning-criteria-table tbody tr")].map(r => [...r.cells].map(c => c.textContent)),
    note: e.querySelector(".hint").textContent,
  }));
  assert.equal(explanation.open, true);
  assert.equal(explanation.summary, `${phase}验收依据`);
  assert.deepEqual(explanation.headers, ["检查", "实测", "要求", "结论"]);
  assert.deepEqual(explanation.rows, [
    ["完整窗口与数值健康", "完整、已检查且零故障", "完整且有有效诊断样本", "通过"],
    ["稳态 RMSE 改善", angle(improvement), `≥ ${angle(improvementLimit)}（max(5%, 0.02°)）`, verdict(improvement >= improvementLimit - 1e-12)],
    ["最接近退化上限的工况", `${worstScenario.scenario}：Δ ${angle(worstScenario.deltaDeg)}`, `≤ ${angle(worstScenario.limitDeg)}`, verdict(worstScenario.deltaDeg <= worstScenario.limitDeg + 1e-12)],
    ["最接近峰值退化上限的试次", `${worstPeak.scenario} · ${worstPeak.seed}：Δ ${angle(worstPeak.deltaDeg)}`, `≤ ${angle(worstPeak.limitDeg)}`, verdict(worstPeak.deltaDeg <= worstPeak.limitDeg + 1e-12)],
    ["入带试次（基线 → 候选）", `${baselineConverged} → ${candidateConverged}；丢失 ${convergenceLost}`, "基线已入带的试次不能丢失", verdict(convergenceLost === 0)],
  ], "验收表必须显示运行实测值及对应阈值");
  assert.match(explanation.note, /Δ = 候选 − 基线.*工况等权.*NIS\/NEES 数值大小不决定.*留出未通过时保留基线/);
  assert.equal(await page.$eval("#tuning-kalman-reason", e => e.textContent), result.acceptance?.reason ?? result.selection.reason);
  const valuesText = v => `Q σ ${Number(v.gyroNoiseDps.toFixed(6))}°/s / R σ ${Number(v.obsNoise.toFixed(6))}（无量纲）`;
  assert.deepEqual(await page.$$eval("#tuning-table thead th", cells => cells.slice(0, 2).map(c => c.textContent)), ["候选", "来源"]);
  assert.deepEqual(await page.$$eval("#tuning-table tbody tr", rows => rows.map(r => [...r.cells].slice(0, 2).map(c => c.textContent))),
    ranked.map(({ item }) => [valuesText(item.candidate.effective), "本地网格"]), "候选来源必须与实际本地网格记录对应");
};
const importFixture = async archive => {
  const imported = await page.evaluate(a => window.attitudeDemo.experiment.importArchive(a), archive);
  assert.equal(imported.ok, true, JSON.stringify(imported));
  if (!(await site()).site.playing) await page.locator("#btn-pause").click();
  await page.waitForFunction(() => window.attitudeDemo.state.simTime > 0.1);
  await page.locator("#btn-pause").click();
  assert.equal((await site()).site.playing, false);
};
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
    Object.assign(c, { seed: 23122, scenario: "manual", durationSec: 10, steadyFromSec: 6,
      solveRateHz: 100, autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
    Object.assign(c.imu, { gyroBiasDps: 0, gyroNoiseDps: 0.2, gyroWalkDps: 0, accelNoise: 1,
      linAccel: 0, vibration: 0, magNoise: 0.8 });
    Object.assign(c.estimators.kalman, { enabled: true, kalmanGate: "angle", kalmanResetCov: true });
    Object.assign(c.estimators.kalman.params, { gyroNoiseDps: 2, obsNoise: 0.005 });
    return archive;
  });
  writeFileSync(`${evidence}/noisy-static.json`, JSON.stringify(fixture, null, 2));
  await importFixture(fixture);
  const before = await site();
  await page.locator("#btn-tuning-open").click();
  await page.waitForSelector("#tuning-workbench[open]");
  await page.select("#tuning-estimator", "kalman");
  assert.equal(await page.$eval("#tuning-source", e => !e.disabled && e.value === "simulation"), true);
  assert.match(await page.$eval("#tuning-kalman-note", e => e.hidden ? "" : e.textContent), /σ.*°\/s.*σ.*无量纲.*耦合/);
  await shot("01-local-grid-1440");
  const exploration = await run("#btn-tuning-run");
  assert.equal(exploration.result.mode, "exploratory");
  assert.equal(exploration.result.baseline.length, 3);
  assert.equal(new Set(exploration.result.baseline.map(r => r.seed)).size, 3);
  assert.equal(exploration.result.search.length, 11, "固定 4×3 网格排除本样例的基线，累计预算 20 不扩展网格");
  assert.equal(new Set(exploration.result.search.map(r => r.candidate.effective.gyroNoiseDps)).size, 4);
  assert.equal(new Set(exploration.result.search.map(r => r.candidate.effective.obsNoise)).size, 3);
  assert.ok(exploration.result.search.every(r => r.candidate.origin === "grid" && r.runs.length === 3));
  assert.equal(exploration.result.holdout.length, 0);
  assert.equal(exploration.result.acceptance, null);
  assert.ok(exploration.best?.gyroNoiseDps !== undefined, exploration.result.selection.reason);
  assert.ok(exploration.result.selection.deltaMeanDeg <= -0.02, exploration.result.selection.reason);
  assert.equal(exploration.accepted, false);
  assert.equal(await page.$eval("#tuning-ai", e => e.checkVisibility()), true, "本地对照后 AI 为可选入口");
  assert.equal(await page.$eval("#btn-ai-request", e => e.checkVisibility() && !e.disabled), true);
  assert.equal(await page.$eval("#ai-confirm", e => e.checkVisibility()), false, "未点击 AI 不得准备发送");
  assertZeroAi(exploration);
  assert.deepEqual(await site(), before, "选参不得改变现场参数、开关、解算率或曲线");
  assertDiagnostics([...exploration.result.baseline, ...exploration.result.search.flatMap(r => r.runs)]);
  await assertExplanation(exploration.result, "选参对照");
  assert.match(await page.$eval("#tuning-kalman-readings", e => e.textContent), /NIS.*NEES.*n=/);
  assert.match(await page.$eval("#tuning-kalman-diagnostic-note", e => e.textContent), /仅诊断.*不参与/);
  await shot("02-comparison-1440");
  const verified = await run("#btn-tuning-verify");
  assert.equal(verified.result.acceptance?.kind, "locked", verified.result.acceptance?.reason ?? verified.status);
  assert.equal(verified.accepted, true);
  assert.equal(verified.result.holdout.length, 16, "8 个留出种子分别复算基线与锁定候选");
  assert.equal(new Set(verified.result.holdout.map(r => r.seed)).size, 8);
  assert.equal(verified.result.mode, "validated");
  assert.deepEqual(verified.result.locked, exploration.result.locked);
  assert.deepEqual(verified.result.search, exploration.result.search, "留出只复核锁定候选，不增加候选或改试第二名");
  assert.equal(verified.result.holdout.some(r => exploration.result.baseline.some(b => b.seed === r.seed)), false, "选参与留出种子不得重叠");
  assertZeroAi(verified);
  assertDiagnostics(verified.result.holdout);
  await assertExplanation(verified.result, "独立留出");
  assert.deepEqual(await site(), before, "留出不得改变现场");
  await shot("03-verified-1440");
  await page.setViewport({ width: 1024, height: 768 });
  await page.waitForFunction(() => {
    const d = document.querySelector("#tuning-workbench"), b = d.querySelector(".tuning-actionbar");
    return d.getBoundingClientRect().right <= innerWidth && b.scrollWidth <= b.clientWidth + 1;
  });
  await shot("03-verified-1024");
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
  assert.equal(report.task.estimator, "kalman");
  assert.equal(report.task.source, "simulation");
  assert.equal(report.task.evaluation, "physical");
  assert.equal(report.task.policy.id, "kalman-two-noise/v2");
  assert.equal(report.task.policy.maxCandidates, 20);
  assert.equal(report.task.policy.durationSec, 20);
  assert.equal(report.task.policy.searchSeedCount, 3);
  assert.equal(report.task.policy.holdoutSeedCount, 8);
  assert.deepEqual(report.task.policy.grid, { gyroNoiseDps: 4, obsNoise: 3 });
  assert.deepEqual(report.task.policy.ai, { requestLimit: 2, candidatesPerRound: 4, candidateLimit: 8 });
  assert.deepEqual(report.task.policy.improvement, { absoluteDeg: 0.02, baselineFraction: 0.05 });
  assert.deepEqual(report.task.policy.scenarioRegression, { absoluteDeg: 0.05, baselineFraction: 0.1 });
  assert.deepEqual(report.task.policy.peakRegression, { absoluteDeg: 1, baselineFraction: 0.2 });
  assert.equal(report.task.policy.consistency, "diagnostic-only");
  assert.equal(report.task.baseConfig.durationSec, 20);
  assert.equal(report.task.baseConfig.steadyFromSec, 6, "保留有效稳态起点");
  const frozen = structuredClone(before.config); frozen.durationSec = 20;
  assert.deepEqual(report.task.baseConfig, frozen, "仅隔离时长可改，其余参数和开关冻结");
  assert.equal(report.task.simulation.searchSeeds.length, 3);
  assert.equal(report.task.simulation.holdoutSeeds.length, 8);
  assert.equal(report.task.budget.maxCandidates, 20);
  assert.equal(report.task.minImprovementDeg, 0.02);
  assert.deepEqual(report.task.parameters.gyroNoiseDps.search, { min: 0.01, max: 2 });
  assert.deepEqual(report.task.parameters.obsNoise.search, { min: 0.005, max: 1 });
  assert.deepEqual(report.aiSearch, { requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8, rounds: [] });
  assert.deepEqual(report.search.map(item => item.candidate), verified.result.search.map(item => item.candidate), "报告保留实际网格候选及来源");
  assertDiagnostics([...report.baseline, ...report.search.flatMap(item => item.runs), ...report.holdout]);
  await page.locator("#btn-tuning-apply").click();
  await page.waitForFunction(() => /参数已应用/.test(document.querySelector("#tuning-status").textContent));
  const expected = structuredClone(before), values = verified.result.locked;
  Object.assign(expected.config.estimators.kalman.params, values);
  for (const [key, id] of [["gyroNoiseDps", "kalman-proc"], ["obsNoise", "kalman-obs"]]) {
    expected.controls.find(row => row[0] === id).splice(1, 2, values[key], values[key]);
  }
  assert.deepEqual(await site(), expected, "应用只允许改 Q/R，其他算法、开关和曲线原样保留");
  await shot("04-applied-1440");
  await (await page.$("#tuning-report-file")).uploadFile(`${evidence}/${filename}`);
  await page.waitForFunction(() => /只读报告已载入/.test(document.querySelector("#tuning-status").textContent));
  assert.match(await page.$eval("#tuning-report-view", e => e.textContent), /ESKF Q\/R.*请求 0\/2，候选 0/);
  assert.deepEqual(await site(), expected, "导入报告只读");

  // 独立反例：静止无噪声、初态正确，任何候选都不可能达到固定改善量。
  await page.locator("#btn-tuning-close").click();
  const noGain = structuredClone(fixture);
  Object.assign(noGain.config, { seed: 11942, steadyFromSec: 25 });
  Object.assign(noGain.config.imu, { gyroNoiseDps: 0, accelNoise: 0, magNoise: 0 });
  for (const id of ["comp", "mahony", "madg", "kalman"]) noGain.config.estimators[id].magEnabled = false;
  writeFileSync(`${evidence}/no-improvement.json`, JSON.stringify(noGain, null, 2));
  await importFixture(noGain);
  const noGainBefore = await site();
  await page.locator("#btn-tuning-open").click();
  const rejected = await run("#btn-tuning-run");
  assert.equal(rejected.best, null, rejected.result.selection.reason);
  assert.notEqual(rejected.result.selection.kind, "locked");
  assert.equal(rejected.accepted, false);
  assertZeroAi(rejected);
  await assertExplanation(rejected.result, "选参对照");
  assert.equal(await page.$eval("#btn-tuning-apply", e => e.hidden), true);
  await page.$eval("#btn-tuning-apply", e => e.click());
  assert.deepEqual(await site(), noGainBefore, "无改善时强行点击也不得应用");
  assert.ok(rejected.result.baseline.every(r => {
    const start = r.run.metrics.find(m => m.id === "kalman").steadyFromSec;
    return start >= 12 && start < 12.01;
  }), "无效稳态起点回退20秒的末40%（首个解算样本产生亚帧偏移）");
  assert.match(await page.$eval("#tuning-kalman-readings", e => e.textContent), /— · n=0/, "磁关闭必须显示零样本，不能伪造零NIS");
  await (await page.$("#tuning-report-file")).uploadFile(`${evidence}/${filename}`);
  await page.waitForFunction(() => /只读报告已载入/.test(document.querySelector("#tuning-status").textContent));
  assert.equal((await current()).accepted, false, "导入通过报告不能解锁失败任务");
  assert.match(await page.$eval("#tuning-report-view", e => e.textContent), /报告内历史结论，不决定当前应用资格/);
  await page.$eval("#btn-tuning-apply", e => e.click());
  assert.deepEqual(await site(), noGainBefore);
  await shot("05-no-improvement-1440");
  await page.select("#tuning-estimator", "madg");
  assert.equal((await current()).result, null);
  assert.equal(await page.$eval("#tuning-source", e => e.disabled), false);
  await page.locator("#btn-tuning-close").click();
  for (const view of ["attitude", "gimbal", "quat"]) {
    const frame = await page.evaluate(() => window.attitudeDemo.renderer.info.render.frame);
    await page.locator(`#view-seg .seg-btn[data-view="${view}"]`).click();
    await page.waitForFunction((expected, previousFrame) => document.body.dataset.view === expected &&
      window.attitudeDemo.renderer.info.render.frame > previousFrame + 1, {}, view, frame);
    const rendering = await page.evaluate(() => {
      const r = window.attitudeDemo.renderer, canvas = r.domElement, rect = canvas.getBoundingClientRect();
      return { width: canvas.width, height: canvas.height, visible: rect.width > 0 && rect.height > 0,
        lost: r.getContext().isContextLost(), calls: r.info.render.calls, triangles: r.info.render.triangles,
        failedPrograms: r.info.programs.filter(p => p.diagnostics?.runnable === false).length };
    });
    assert.ok(rendering.width > 0 && rendering.height > 0 && rendering.visible, `${view} 画布必须可见`);
    assert.equal(rendering.lost, false, `${view} WebGL 上下文不得丢失`);
    assert.ok(rendering.calls > 0 && rendering.triangles > 0, `${view} 必须实际绘制几何体`);
    assert.equal(rendering.failedPrograms, 0, `${view} 不得有着色器编译失败`);
    await shot(`06-render-${view}-1440`);
  }
  assertZeroAi(await current());
  assert.deepEqual(errors, []);
  const finalServed = await fetchServedProvenance(url);
  assert.deepEqual(identityProblems({ localProvenance: readProvenance(distDir), served: finalServed, distDir }), []);
  assert.equal(finalServed.provenance.buildId, served.provenance.buildId, "探针期间构建不得漂移");
  console.log(`[PASS] ESKF v2 ${JSON.stringify(values)}；固定4×3网格（排除基线后${exploration.result.search.length}组）、累计预算20、3选参/8留出、实测验收解释/候选来源、健康诊断计数、仅Q/R读回、只读报告、无改善禁用、三视图渲染、AI可选但零请求/零候选账本、控制台零错误；构建 ${report.buildId}`);
} catch (error) {
  if (page) { try { await shot("99-failure"); console.error((await current())?.status); } catch { /* 页面可能未就绪 */ } }
  throw error;
} finally {
  try { await browser?.close(); } finally { cleanupArtifactDir(profile); }
}
