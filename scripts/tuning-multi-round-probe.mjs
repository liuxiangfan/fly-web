// 统一调参流程：Mahony 多轮与 Madgwick β 独立验收（回环假上游，不访问公网）。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { createTuningAiServer } from "./tuning-ai-server.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const dist = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const shotDir = "D:/test-artifacts/quaternion-attitude/visual/tuning-stage3";
mkdirSync(shotDir, { recursive: true });
const searchCsv = `${shotDir}/search-truth.csv`;
const holdoutCsv = `${shotDir}/holdout-truth.csv`;
const shiftedHoldoutCsv = `${shotDir}/search-shifted-holdout.csv`;
const partialTruthCsv = `${shotDir}/search-partial-truth.csv`;
const header = "t_ms,gyro_x_dps,gyro_y_dps,gyro_z_dps,accel_x_ms2,accel_y_ms2,accel_z_ms2,mag_x_ut,mag_y_ut,mag_z_ut,truth_qw,truth_qx,truth_qy,truth_qz";
// 两批合成静止日志：真值为单位四元数，给不同的陀螺零偏，便于产生优于基线的候选。
const truthLog = (bias, frames) => ["# imu=raw", header,
  ...Array.from({ length: frames }, (_, i) => `${i * 10},0,${bias},0,0,0,9.80665,30,0,40,1,0,0,0`),
].join("\n");
const searchText = truthLog(2, 801);
writeFileSync(searchCsv, searchText, "utf8");
writeFileSync(holdoutCsv, truthLog(2.2, 901), "utf8");
writeFileSync(shiftedHoldoutCsv, searchText.replace(/^\d+(?=,)/gm, t => String(Number(t) + 1_700_000_000_000)), "utf8");
const partialTruthRows = searchText.split("\n");
const missingTruthRow = Math.floor(partialTruthRows.length / 2);
partialTruthRows[missingTruthRow] = partialTruthRows[missingTruthRow].split(",").fill("", -4).join(",");
writeFileSync(partialTruthCsv, partialTruthRows.join("\n"), "utf8");
const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const port = probe.address().port;
    probe.close(error => error ? reject(error) : resolve(port));
  });
});
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(() => resolve()));

const firstCandidates = [{ kp: 0.2, ki: 0.5 }, { kp: 0.3, ki: 0.5 }, { kp: 0.25, ki: 0.45 }, { kp: 0.35, ki: 0.5 }];
const nextNew = [firstCandidates[3], { kp: 0.45, ki: 0.5 }]; // 含上轮故意未勾选的一项，未跑过就仍可复算。
const summaries = [];
const roundMarker = index => `第 ${index} 轮：选参集候选需本地复算确认。`;
const madgMarker = "Madgwick β 候选需本地复算确认。";
let madgAdvice;
const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const payload = JSON.parse(body);
    const user = payload.messages.find(message => message.role === "user")?.content ?? "";
    const summaryText = user.slice(user.indexOf("\n") + 1);
    const summary = JSON.parse(summaryText);
    const call = summaries.push(summary);
    const madg = summary.estimator === "madg";
    const gridDuplicate = summaries[0]?.search?.[0]?.candidate;
    const beta = madg ? [0.23, 0.17, 0.4, 0.6, 0.8].find(value =>
      !summary.search.some(item => item.candidate.beta === value)) : undefined;
    if (madg) madgAdvice = { summaryText, beta, prompt: payload.messages.find(message => message.role === "system")?.content ?? "" };
    const candidates = madg ? (beta === undefined ? [] : [{ beta }]) : call === 1 ? firstCandidates : [
      ...(gridDuplicate ? [{ kp: gridDuplicate.kp, ki: gridDuplicate.ki }] : []),
      { kp: 0.201, ki: 0.5 }, // 按 0.05 步距量化后与上一轮的 0.20 / 0.50 相同。
      ...nextNew,
    ];
    const content = JSON.stringify({
      observations: [madg ? madgMarker : roundMarker(call)],
      hypotheses: [madg ? "增大 β 可能减小当前零偏引入的漂移" : "更小的 Kp 可能在当前工况降低稳态误差"],
      searchSpace: madg ? { beta: [0.01, 1] } : { kp: [0.05, 5], ki: [0, 0.5] },
      candidates,
      validation: ["只在选参集排序，最后统一留出"],
      risks: ["AI 建议不是实测结论"],
    });
    const text = JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 120 } });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  });
});
const upstreamPort = await listen(upstream);
const port = await freePort();
const proxy = createTuningAiServer({ dist, port, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, model: "fake-multi", apiKey: "stage3-secret" });
await listen(proxy.server, port);

const candidates = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].filter(path => path && existsSync(path));
const profile = testArtifactTempDir("smoke", "tuning-multi-");
const errors = [];
let browser;
let page;
let evidenceDir = shotDir;

const observeErrors = page => {
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", error => errors.push(String(error)));
};
const openWorkbench = async () => {
  await page.click("#btn-tuning-open");
  await page.waitForFunction(() => document.querySelector("#tuning-workbench")?.open === true);
};
const state = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const params = () => page.evaluate(() => window.attitudeDemo.experiment.config(10).estimators.mahony.params);
const status = () => page.$eval("#tuning-status", el => el.textContent ?? "");
const shot = async name => {
  const path = `${evidenceDir}/${name}.png`;
  await page.screenshot({ path, fullPage: false });
  console.log(`[shot] ${path}`);
};
const waitStatus = pattern => page.waitForFunction(
  source => new RegExp(source).test(document.querySelector("#tuning-status")?.textContent ?? ""), {}, pattern.source);
const runJob = async (action = () => page.click("#btn-tuning-run")) => {
  const before = (await state()).jobId;
  await action();
  await page.waitForFunction(id => window.attitudeDemo.tuning.state().jobId > id, { timeout: 10000, polling: 100 }, before);
  await page.waitForFunction(id => {
    const current = window.attitudeDemo.tuning.state();
    return current.jobId > id && !current.running;
  }, { timeout: 180000, polling: 250 }, before);
  const current = await state();
  assert.ok(current.result, current.status);
  return current;
};
const assertExploration = async current => {
  assert.equal(current.result.mode, "exploratory", current.status);
  assert.equal(current.result.holdout.length, 0, "选参阶段不得读取留出");
  assert.equal(current.accepted, false);
  assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility() && !el.disabled), false, "仅探索不得开放应用");
};
const verifyVisible = () => page.evaluate(() => Boolean(document.querySelector("#btn-tuning-verify")?.checkVisibility()));
const verifyReady = () => page.waitForSelector("#btn-tuning-verify:enabled", { visible: true });
const tableRows = () => page.$$eval("#tuning-table tbody tr", rows => rows.length);
const keyOf = value => `${value.kp}/${value.ki}`;
const summaryKeys = search => search.map(item => keyOf(item.candidate)).sort();
const resultKeys = (current, origin) => current.result.search
  .filter(item => !origin || item.candidate.origin === origin)
  .map(item => keyOf(item.candidate.effective)).sort();
const checkSelector = "#ai-result .tuning-candidate-list input[type=checkbox]";
const recompute = () => runJob(async () => {
  assert.equal(await page.$$eval("#ai-result button", buttons => {
    const button = buttons.find(el => /复算.*候选/.test(el.textContent ?? ""));
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }), true, "选中候选后必须有可用复算入口");
});
const requestRound = async (index, marker = roundMarker(index)) => {
  await page.click("#btn-ai-request");
  await page.waitForSelector("#btn-ai-send:enabled", { visible: true, timeout: 15000 });
  assert.equal(summaries.length, index - 1, "预览不能调用上游");
  await page.click("#btn-ai-send");
  await page.waitForFunction(marker => document.querySelector("#ai-result")?.textContent?.includes(marker),
    { timeout: 15000 }, marker);
  await page.waitForSelector(checkSelector, { visible: true, timeout: 15000 });
  assert.equal(summaries.length, index, "每轮只调用一次假上游");
  return summaries[index - 1];
};

async function probeMadgwick(mahonySeeds) {
  evidenceDir = testArtifactTempDir("visual", "tuning-madg-");
  const context = await browser.createBrowserContext({ downloadBehavior: { policy: "allow", downloadPath: evidenceDir } });
  page = await context.newPage();
  observeErrors(page);
  const aiRequests = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/ai/")) aiRequests.push(request);
  });
  const url = `http://127.0.0.1:${port}`;
  await page.goto(`${url}/`, { waitUntil: "networkidle0", timeout: 30000 });
  // 离线 runner 实测：hover / 10 s / 2°/s 零偏下，β .01 → .23 在两个留出种子各改善约 11°。
  const seed = 0x4d414447, baseline = { beta: 0.01 };
  const imported = await page.evaluate((seed, baseline) => {
    const { experiment } = window.attitudeDemo;
    const archive = experiment.archive();
    Object.assign(archive.config, { seed, scenario: "hover" });
    Object.assign(archive.config.imu, { gyroBiasDps: 2, gyroNoiseDps: 0.05 });
    archive.config.estimators.madg.params = baseline;
    return experiment.importArchive(archive);
  }, seed, baseline);
  assert.equal(imported.ok, true, JSON.stringify(imported));
  await page.waitForFunction(() => window.attitudeDemo.experiment.site().simTime >= 0.25);
  await page.click("#btn-pause");
  const live = () => page.evaluate(() => {
    const { experiment, plumbing, state } = window.attitudeDemo;
    const { toasts, chartSizes, ...site } = experiment.site();
    // 暂停后图表仍会尝试重绘；只忽略渲染计数，保留样本数量、曲线摘要与全部解算现场。
    site.chartSizes = chartSizes.map(({ count, cap }) => ({ count, cap }));
    const { sourceKind, simResets } = plumbing();
    const controls = Object.fromEntries(["mahony-kp", "mahony-ki", "madg-beta"].map(id => [id, [
      document.getElementById(id).valueAsNumber, document.querySelector(`[data-num="${id}"]`).valueAsNumber,
    ]]));
    return { config: experiment.config(10), site, controls, sourceKind, simResets, displaySource: state.source };
  });
  const before = await live();
  assert.equal(before.config.seed, seed);
  assert.equal(before.site.paused && !before.site.playing, true);
  assert.equal(before.sourceKind, "simulation");
  assert.deepEqual(before.config.estimators.madg.params, baseline);
  assert.deepEqual(before.controls["madg-beta"], [baseline.beta, baseline.beta]);

  console.log("[Madgwick] 仿真现场准备完成，开始浏览器验收");
  await openWorkbench();
  assert.deepEqual(await page.select("#tuning-estimator", "madg"), ["madg"]);
  assert.equal(await page.$eval("#tuning-source", el => el.value), "simulation");
  const grid = await runJob();
  await assertExploration(grid);
  assert.ok(grid.best?.beta > baseline.beta, grid.status);
  assert.deepEqual(Object.keys(grid.best), ["beta"]);
  const seeds = grid.result.baseline.map(run => run.seed);
  assert.equal(new Set(seeds).size, 3);
  assert.ok(seeds.every(seed => !mahonySeeds.includes(seed)), "Madgwick 必须使用新一批选参种子");
  assert.deepEqual(aiRequests, [], "Madgwick 本地网格不得请求 AI");
  assert.deepEqual(await live(), before, "Madgwick 选参不得改现场");
  await shot("01-madg-grid");

  const summary = await requestRound(summaries.length + 1, madgMarker);
  assert.deepEqual(aiRequests.map(request => request.url()), [`${url}/api/ai/session`, `${url}/api/ai/advise`]);
  const { summaryText } = JSON.parse(await aiRequests[1].fetchPostData());
  assert.equal(summaryText, madgAdvice?.summaryText, "假上游应收到已确认的原样摘要");
  assert.match(madgAdvice.prompt, /Madgwick.*\bbeta\b/);
  assert.doesNotMatch(madgAdvice.prompt, /\b(?:kp|ki)\b/i, "代理不能给 Madgwick 发送 Mahony 指令");
  assert.equal(summary.estimator, "madg");
  assert.equal(summary.source, "simulation");
  assert.equal(summary.round?.index, 1, "Madgwick 不得继承 Mahony 的 AI 轮次");
  assert.deepEqual(Object.keys(summary.parameters), ["beta"]);
  assert.deepEqual(Object.keys(summary.baseline).sort(), ["beta", "runs"]);
  assert.equal(summary.baseline.beta, baseline.beta);
  assert.deepEqual(summary.data.searchSeeds, seeds);
  assert.doesNotMatch(summaryText, /"(?:kp|ki|mahony|comp|kalman|baseConfig|frames|finalQuats|holdout|holdoutSeeds)"\s*:/);
  const rmse = record => record.run.metrics.find(metric => metric.id === "madg").steadyRmse;
  const compact = runs => runs.map(run => [run.case, run.seed, run.metrics.steadyRmse]);
  const measured = runs => runs.map(run => [run.scenario, run.seed, rmse(run)]);
  assert.deepEqual(compact(summary.baseline.runs), measured(grid.result.baseline));
  assert.deepEqual(summary.search.map(item => [item.candidate, compact(item.runs)]), grid.result.search.map(item => [
    { beta: item.candidate.effective.beta, origin: item.candidate.origin }, measured(item.runs),
  ]), "只发送 Madgwick β 和对应的选参指标");
  assert.equal(await page.$$eval(checkSelector, boxes => boxes.length), 1);
  assert.match(await page.$eval("#ai-result", el => el.textContent), /β/);
  await shot("02-madg-ai");
  const refined = await runJob(() => page.click("#ai-result button"));
  await assertExploration(refined);
  assert.equal(refined.aiCandidatesUsed, 1);
  assert.deepEqual(refined.result.search.filter(item => item.candidate.origin === "ai").map(item => item.candidate.effective),
    [{ beta: madgAdvice.beta }]);
  assert.deepEqual(await live(), before, "AI β 建议及本地复算不得改现场");

  await verifyReady();
  const verified = await runJob(() => page.click("#btn-tuning-verify"));
  const { locked, holdout, acceptance } = verified.result;
  assert.deepEqual(locked, refined.result.locked, "留出只验收选参锁定的 β");
  assert.equal(verified.result.mode, "validated", verified.status);
  assert.equal(verified.holdoutUsed && verified.accepted, true, verified.status);
  assert.equal(acceptance?.kind, "locked");
  assert.equal(holdout.length, 4);
  const holdoutSeeds = [...new Set(holdout.map(run => run.seed))];
  assert.equal(holdoutSeeds.length, 2);
  assert.ok(holdoutSeeds.every(seed => !seeds.includes(seed) && !mahonySeeds.includes(seed)), "须使用互斥的留出种子");
  const improvements = holdoutSeeds.map(seed => {
    const pair = holdout.filter(run => run.seed === seed);
    assert.deepEqual(pair.map(run => run.values), [baseline, locked]);
    const improvement = rmse(pair[0]) - rmse(pair[1]);
    assert.ok(improvement > 1, `seed ${seed} 的 Madgwick 稳态 RMSE 仅改善 ${improvement}°`);
    return improvement;
  });
  assert.ok(Math.abs(acceptance.deltaMeanDeg + (improvements[0] + improvements[1]) / 2) < 1e-9, "留出结论必须按 Madgwick 评分");
  assert.deepEqual(await live(), before, "显式留出不得自动应用 β 或改现场");
  await shot("03-madg-holdout");

  await page.click("#btn-tuning-export");
  await waitStatus(/报告已导出/);
  let filename;
  for (let i = 0; i < 100 && !filename; i++) {
    filename = readdirSync(evidenceDir).find(name => /^tuning-report-\d+\.json$/.test(name));
    if (!filename) await delay(100);
  }
  assert.ok(filename, "应真实下载 Madgwick JSON 报告");
  const reportPath = `${evidenceDir}/${filename}`;
  const reportText = readFileSync(reportPath, "utf8"), report = JSON.parse(reportText);
  assert.equal(report.restore, "read-only");
  assert.equal(report.task.estimator, "madg");
  assert.deepEqual(Object.keys(report.task.parameters), ["beta"]);
  assert.equal(report.mode, "validated");
  assert.deepEqual(report.locked, locked);
  assert.equal(report.holdout.length, holdout.length);
  assert.equal(report.aiSearch?.requestsUsed, 1);
  assert.equal(report.aiSearch?.candidatesUsed, 1);
  assert.doesNotMatch(reportText, /"(?:frames|finalQuats)"\s*:/);

  await page.click("#btn-tuning-apply");
  await waitStatus(/参数已应用.*已核对读回/);
  const expected = structuredClone(before);
  expected.config.estimators.madg.params = locked;
  expected.controls["madg-beta"] = [locked.beta, locked.beta];
  assert.deepEqual(await live(), expected, "只能写入有效 β；Mahony、其他配置及暂停现场必须原样保留");
  assert.equal((await state()).accepted, false, "成功读回后不得重复应用");
  await shot("04-madg-applied");

  const [chooser] = await Promise.all([page.waitForFileChooser(), page.click("#btn-tuning-import")]);
  await chooser.accept([reportPath]);
  await waitStatus(/只读报告已载入/);
  assert.match(await page.$eval("#tuning-report-view", el => el.textContent), /Madgwick.*请求\s*1\s*\/\s*2/);
  assert.equal((await state()).jobId, verified.jobId, "报告再导入不能启动复算");
  assert.deepEqual(await live(), expected, "只读报告不能把已应用 β 改回导出时的基线");
  await shot("05-madg-report");

  assert.deepEqual(await page.select("#tuning-estimator", "mahony"), ["mahony"]);
  const switched = await state();
  assert.equal(switched.result, null, "切算法必须丢弃旧结果");
  assert.equal(switched.aiRequestsUsed, 0);
  assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility()), false);
  const sameSeed = await runJob();
  await assertExploration(sameSeed);
  assert.ok(sameSeed.best, "必须有 Mahony 候选，才能证明留出复用是因为种子已用而被拒");
  assert.deepEqual(sameSeed.result.baseline.map(run => run.seed), seeds);
  assert.equal(await verifyVisible(), false, "换算法也不能复用已用留出种子");
  assert.match(await page.$eval("#tuning-verdict", el => el.textContent), /验证种子已使用/);
  assert.deepEqual(await live(), expected, "切算法并重新对照不得影响现场");
  assert.equal(aiRequests.length, 2, "只有显式 AI 请求可以访问 AI");
  await shot("06-cross-estimator-holdout-blocked");
  console.log(`[PASS] Madgwick β ${baseline.beta} → ${locked.beta}；留出改善 ${improvements.map(value => value.toFixed(3)).join(" / ")}°；仅 β 读回；AI 仅选参摘要；跨算法禁止复用留出；只读报告往返 ${reportPath}`);
}

try {
  browser = await puppeteer.launch({ executablePath: candidates[0], userDataDir: profile, headless: true,
    defaultViewport: { width: 1440, height: 900 }, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] });
  page = await browser.newPage();
  observeErrors(page);
  const requests = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/ai/")) requests.push(path);
  });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle0", timeout: 30000 });
  await page.click("#btn-pause");
  await openWorkbench();
  assert.equal(await verifyVisible(), false, "没有最佳候选时不展示最终验收入口");
  const imported = await page.evaluate(() => {
    const { experiment } = window.attitudeDemo;
    const archive = experiment.archive();
    archive.config.imu.gyroBiasDps = 2;
    archive.config.imu.gyroNoiseDps = 0.05;
    archive.config.estimators.mahony.params = { kp: 1, ki: 0 };
    return experiment.importArchive(archive);
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));

  const grid = await runJob();
  await assertExploration(grid);
  assert.equal(Object.hasOwn(grid, "multiRound"), false, "统一状态不再暴露模式开关");
  assert.ok(grid.best, "网格没有累计最佳");
  assert.equal(grid.holdoutUsed, false);
  assert.deepEqual(requests, [], "打开和运行网格均不得访问 AI");
  const gridRows = await tableRows();
  assert.equal(gridRows, grid.result.search.length);
  assert.ok(gridRows > 0);
  assert.ok(await page.$eval("#tuning-table", el => el.closest("details")?.open === false), "累计结果默认收起");
  await verifyReady();
  await shot("01-grid-search");

  // 第一张卡只选前三个；复算完成后，即使曾有一个未选也不得重用此卡。
  const round1 = await requestRound(1);
  const sessionPath = "/api/ai/session", advisePath = "/api/ai/advise";
  assert.deepEqual(requests, [sessionPath, advisePath]);
  assert.equal(round1.round?.index, 1);
  assert.deepEqual(summaryKeys(round1.search), resultKeys(grid));
  const checkCount = await page.$$eval(checkSelector, boxes => {
    boxes.forEach((box, index) => { if (box.checked !== (index < 3)) box.click(); });
    return boxes.length;
  });
  assert.equal(checkCount, firstCandidates.length);
  const afterRound1 = await recompute();
  await assertExploration(afterRound1);
  assert.equal(afterRound1.aiRequestsUsed, 1);
  assert.equal(afterRound1.aiCandidatesUsed, 3);
  assert.equal(afterRound1.holdoutUsed, false);
  assert.deepEqual(resultKeys(afterRound1, "ai"), firstCandidates.slice(0, 3).map(keyOf).sort());
  assert.equal(await tableRows(), gridRows + 3);
  await page.evaluate(selector => {
    const boxes = [...document.querySelectorAll(selector)];
    boxes.forEach((box, index) => { if (box.checked !== (index === boxes.length - 1)) box.click(); });
    [...document.querySelectorAll("#ai-result button")].find(el => /复算.*候选/.test(el.textContent ?? ""))?.click();
  }, checkSelector);
  const retry = await state();
  assert.equal(retry.jobId, afterRound1.jobId, "同一卡提交一次后不得再次启动 Worker");
  assert.equal(retry.aiCandidatesUsed, 3, "重用卡片不得消耗候选预算");
  assert.deepEqual(requests, [sessionPath, advisePath], "候选复算和重复点击都不请求上游");
  await shot("02-round1");

  // 第二张卡含一个网格重复及一个量化后与上一轮重复的候选，只复算两个新值。
  const round2 = await requestRound(2);
  assert.deepEqual(requests, [sessionPath, advisePath, sessionPath, advisePath], "第二轮读取当前会话，仍只发送一次");
  assert.equal(round2.round?.index, 2);
  assert.equal(round2.round?.requestsUsed, 1);
  assert.equal(round2.round?.candidatesUsed, 3);
  assert.deepEqual(summaryKeys(round2.search), resultKeys(afterRound1), "第 2 轮摘要应覆盖所有已复算候选");
  assert.doesNotMatch(JSON.stringify(round2), /"holdout"|"holdoutSeeds"|"frames"|"finalQuats"/);
  const selectedSecond = await page.$$eval(checkSelector, boxes => {
    for (const box of boxes) if (!box.disabled && !box.checked) box.click();
    return boxes.filter(box => box.checked && !box.disabled).length;
  });
  assert.ok(selectedSecond >= 2, "第二轮两个新候选必须可选");
  const afterRound2 = await recompute();
  await assertExploration(afterRound2);
  assert.equal(afterRound2.aiRequestsUsed, 2);
  assert.equal(afterRound2.aiCandidatesUsed, 5, "跨轮重复不能复算或占用候选额度");
  assert.equal(afterRound2.holdoutUsed, false);
  assert.deepEqual(resultKeys(afterRound2, "ai"), [...resultKeys(afterRound1, "ai"), ...nextNew.map(keyOf)].sort());
  assert.equal(await tableRows(), gridRows + 5, "累计表只追加实际复算的新候选");
  assert.equal(await page.$eval("#btn-ai-request", el => el.checkVisibility() && !el.disabled), false, "请求达上限后不得再请求");
  await page.$eval("#tuning-table", el => {
    const details = el.closest("details");
    if (!details.open) details.querySelector("summary").click();
    details.scrollIntoView({ block: "nearest" });
  });
  await shot("03-round2");

  // 显式验收累计最佳，验证留出运行数和左侧参数未自动应用。
  const beforeVerify = await params();
  await verifyReady();
  const verified = await runJob(() => page.click("#btn-tuning-verify"));
  assert.equal(verified.holdoutUsed, true);
  assert.equal(verified.result.mode, "validated", verified.status);
  assert.equal(verified.result.holdout.length, 4, "2 个留出种子 × 基线与候选");
  assert.deepEqual(verified.result.locked, afterRound2.result.locked, "验证不得更换累计锁定候选");
  assert.deepEqual(resultKeys(verified), resultKeys(afterRound2), "验证不得覆盖累计搜索");
  assert.ok(verified.result.acceptance);
  assert.equal(await verifyVisible(), false, "已经验收的数据不再展示验收入口");
  assert.equal(await page.$eval("#btn-ai-request", el => el.checkVisibility() && !el.disabled), false);
  assert.deepEqual(await params(), beforeVerify, "留出验收不得自动应用参数");
  await shot("04-verified");

  await page.evaluate(() => {
    const native = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      globalThis.__multiReportBlob = blob;
      return native.call(this, blob);
    };
  });
  await page.click("#btn-tuning-export");
  await waitStatus(/报告已导出/);
  await page.waitForFunction(() => globalThis.__multiReportBlob instanceof Blob);
  const reportText = await page.evaluate(() => globalThis.__multiReportBlob.text());
  const report = JSON.parse(reportText);
  assert.equal(report.aiSearch?.requestsUsed, 2);
  assert.equal(report.aiSearch?.requestLimit, 2);
  assert.equal(report.aiSearch?.candidatesUsed, 5);
  assert.equal(report.aiSearch?.candidateLimit, 8);
  assert.deepEqual(report.aiSearch?.rounds.map(round => [round.index, round.candidateCount]), [[1, 3], [2, 2]]);
  assert.equal(report.search.length, gridRows + 5, "报告须保留全量累计候选");
  assert.doesNotMatch(reportText, /"frames"\s*:/, "报告不得包含原始 IMU 帧");
  const reportPath = `${shotDir}/multi-round-report.json`;
  writeFileSync(reportPath, reportText, "utf8");
  await (await page.$("#tuning-report-file")).uploadFile(reportPath);
  await waitStatus(/只读报告已载入/);
  await page.$eval("#tuning-report-view", el => {
    el.scrollIntoView({ block: "center" });
  });
  assert.match(await page.$eval("#tuning-report-view", el => el.textContent ?? ""), /请求\s*2\s*\/\s*2/);
  assert.deepEqual(await params(), beforeVerify);
  await shot("05-report");

  // 不改仿真种子再跑网格，必须仍能探索，但不能再次验收同一份留出。
  const repeated = await runJob();
  await assertExploration(repeated);
  assert.ok(repeated.best, "要由留出已用拦截验收，而非没有最佳候选");
  assert.deepEqual(repeated.result.baseline.map(run => run.seed), grid.result.baseline.map(run => run.seed));
  assert.equal(await verifyVisible(), false, "同种子网格重跑不得重新开放留出验收");
  await page.evaluate(() => document.querySelector("#btn-tuning-verify")?.click());
  assert.equal((await state()).jobId, repeated.jobId, "同种子不得启动第二次留出任务");
  await shot("06-same-seed-exploration");

  // 物理日志真值和留出独立批次是两项不同的显式确认。
  await page.select("#tuning-source", "recorded-imu");
  await (await page.$("#tuning-search-file")).uploadFile(searchCsv);
  await waitStatus(/选参日志已载入/);
  assert.equal(await page.$eval("#tuning-truth-confirm", el => el.checked), false);
  assert.equal(await page.$eval('#tuning-evaluation option[value="physical"]', el => el.disabled), true);
  await page.click("#tuning-truth-confirm");
  assert.equal(await page.$eval("#tuning-evaluation", el => el.value), "physical");
  const unconfirmed = await runJob();
  await assertExploration(unconfirmed);
  assert.equal(unconfirmed.result.evaluation, "physical");
  assert.ok(unconfirmed.best, "留出测试必须先有最佳候选");
  assert.equal(unconfirmed.holdoutUsed, false);

  // 选参已完成；同批传感数据只改绝对时刻，勾选也不得作为独立留出。
  await (await page.$("#tuning-holdout-file")).uploadFile(shiftedHoldoutCsv);
  await waitStatus(/留出日志已载入：801 帧；含姿态参考/);
  await page.click("#tuning-holdout-independent");
  assert.equal(await page.$eval("#tuning-holdout-independent", el => el.checked), true);
  assert.match(await page.$eval("#tuning-log-status", el => el.textContent ?? ""), /与选参输入相同/);
  assert.equal(await verifyVisible(), false, "选参数据仅平移 t_ms 后，勾选独立也不得开放验证");
  await page.evaluate(() => document.querySelector("#btn-tuning-verify")?.click());
  const rejected = await state();
  assert.equal(rejected.jobId, unconfirmed.jobId, "平移时标的同批数据不得启动验证任务");
  assert.equal(rejected.holdoutUsed, false, "拒绝同批数据不得消耗留出机会");
  assert.deepEqual(rejected.best, unconfirmed.best, "拒绝留出不得丢失已选候选");
  await shot("07-log-shifted-holdout-blocked");

  await (await page.$("#tuning-holdout-file")).uploadFile(holdoutCsv);
  await waitStatus(/留出日志已载入：901 帧；含姿态参考/);
  assert.equal(await page.$eval("#tuning-holdout-independent", el => el.checked), false, "换留出必须清除原确认");
  assert.equal(await verifyVisible(), false, "仅上传留出日志、未确认独立批次时不展示最终验收");
  await shot("07-log-unconfirmed-holdout");

  await page.click("#tuning-holdout-independent");
  await verifyReady();
  assert.equal((await state()).jobId, unconfirmed.jobId, "确认独立批次不得隐式重跑");
  const confirmed = await runJob(() => page.click("#btn-tuning-verify"));
  assert.equal(confirmed.result.mode, "validated", confirmed.status);
  assert.equal(confirmed.holdoutUsed, true);
  assert.equal(confirmed.result.holdout.length, 2, "单批实录留出仅复算基线和锁定候选各一次");
  assert.deepEqual(confirmed.result.locked, unconfirmed.result.locked);
  const [logBase, logCandidate] = confirmed.result.holdout;
  assert.deepEqual(logBase.values, beforeVerify);
  assert.deepEqual(logCandidate.values, unconfirmed.result.locked, "实录验收必须用原来锁定的候选");
  assert.deepEqual([logCandidate.scenario, logCandidate.seed], [logBase.scenario, logBase.seed]);
  assert.deepEqual(resultKeys(confirmed), resultKeys(unconfirmed));
  assert.equal(confirmed.accepted, true, "真留出必须通过，而非仅完成验收任务");
  assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility() && !el.disabled), true);
  assert.deepEqual(await params(), beforeVerify, "实录验收前后不能自动应用");
  await shot("08-log-independent-holdout");

  // 撤销后即使重新确认，也不得恢复旧验收的应用资格。
  for (const [checked, label, screenshot] of [
    [false, "撤销独立确认", "09-log-independence-revoked"],
    [true, "重新勾选独立确认", "10-log-independence-rechecked"],
  ]) {
    await page.click("#tuning-holdout-independent");
    assert.equal(await page.$eval("#tuning-holdout-independent", el => el.checked), checked);
    assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility()), false, `${label}后必须隐藏应用`);
    assert.equal(await page.$eval("#tuning-main-title", el => el.textContent), "验证已过期", `${label}后旧验收必须保持过期`);
    await page.evaluate(() => document.querySelector("#btn-tuning-apply")?.click());
    assert.deepEqual(await params(), beforeVerify, `${label}后不得修改左侧参数`);
    await shot(screenshot);
  }

  // 真值只缺一帧也不能做物理验收，但仍应完成行为诊断。
  await (await page.$("#tuning-search-file")).uploadFile(partialTruthCsv);
  await waitStatus(/选参日志已载入：801 帧；无真值/);
  assert.equal(await page.$eval("#tuning-evaluation", el => el.value), "diagnostic");
  assert.equal(await page.$eval('#tuning-evaluation option[value="physical"]', el => el.disabled), true);
  const diagnostic = await runJob();
  await assertExploration(diagnostic);
  assert.equal(diagnostic.result.evaluation, "diagnostic");
  assert.equal(diagnostic.result.selection.kind, "diagnostic");
  assert.equal(diagnostic.result.locked, null, "部分真值日志的行为诊断不得锁定参数");
  assert.equal(await page.$eval("#tuning-main-title", el => el.textContent), "行为诊断完成");
  assert.equal(await verifyVisible(), false);
  assert.deepEqual(await params(), beforeVerify, "行为诊断不得修改左侧参数");
  await shot("11-log-partial-truth-diagnostic");
  assert.deepEqual(requests, [sessionPath, advisePath, sessionPath, advisePath]);
  assert.equal(summaries.length, 2);
  assert.deepEqual(errors, []);
  console.log(`[PASS] 两轮累计 ${gridRows + 5} 个候选：同一卡限一次、跨轮去重、同种子不得二次验收、时移同批拒绝、撤销确认不复活、部分真值仅诊断、报告只读`);
  await probeMadgwick([...grid.result.baseline, ...verified.result.holdout].map(run => run.seed));
  assert.deepEqual(errors, []);
} catch (error) {
  if (page) {
    try { await shot("99-failure"); } catch { /* 页面未就绪或已关闭 */ }
    try { console.error("[FAIL] 状态:", await status()); } catch { /* closed */ }
    try {
      const { result, ...rest } = await state();
      console.error("[FAIL] state:", JSON.stringify({ ...rest, mode: result?.mode, candidates: result?.search.length, holdout: result?.holdout.length }));
    } catch { /* closed */ }
  }
  if (errors.length) console.error("[FAIL] 控制台:", errors.join("\n"));
  throw error;
} finally {
  try { await browser?.close(); } finally { cleanupArtifactDir(profile); }
  await close(proxy.server);
  await close(upstream);
}
