// ESKF v2 浏览器有限 AI 闭环。先 npm run build:desktop，再运行本脚本；本脚本不构建、不读取 Key。
// 默认：独立同源代理 + 回环假上游，严格两轮 / 八候选；LIVE=1：复用 8787，仅确认一次。
// importArchive 仅用于正式测试前准备；正式测试只用原生 Puppeteer 交互，evaluate 只读。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { readProvenance } from "./build-provenance.mjs";
import { fetchServedProvenance, identityProblems } from "./served-build.mjs";
import { createTuningAiServer } from "./tuning-ai-server.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const live = process.env.TUNING_KALMAN_AI_LIVE === "1";
const distDir = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const evidence = testArtifactTempDir("visual", "tuning-kalman-ai-");
const profile = testArtifactTempDir("smoke", "tuning-kalman-ai-");
// 实际下载放在新的空目录；脚本和截图不放在下载目录中。
const downloadDir = join(evidence, "download");
mkdirSync(downloadDir);
const JOB_TIMEOUT = 600000, UI_TIMEOUT = 60000;
const KEY = "kalman-ai-probe-fake-secret";
const MODEL = "fake-kalman-ai-v2";
const BASE = { gyroNoiseDps: 1.99, obsNoise: 0.005 };
const proposals = [0.01, 0.02].map(gyroNoiseDps =>
  [0.02, 0.025, 0.035, 0.045].map(obsNoise => ({ gyroNoiseDps, obsNoise })));
const controlIds = ["mahony-kp", "mahony-ki", "madg-beta", "comp-alpha", "kalman-proc", "kalman-obs"];
const sizes = [{ width: 1440, height: 900 }, { width: 1024, height: 760 }, { width: 760, height: 900 }];
const checkSelector = "#ai-result .tuning-candidate-list input[type=checkbox]";
const errors = [], consoleMessages = [], apiRequests = [], proxyRequests = [], upstreamCalls = [], upstreamErrors = [];
const observations = [], jobs = [];
let browser, page, proxy, upstream, url, startedBuild, step = "准备", reportPath;
const marker = round => `ESKF 第 ${round} 轮：仅为待验证假设，必须本地复算。`;
const keyOf = value => `${value.gyroNoiseDps}/${value.obsNoise}`;
const exactKeys = (value, keys, message) => assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), message);
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
});
const close = async server => {
  if (!server?.listening) return;
  server.closeIdleConnections?.();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
};
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const site = () => page.evaluate(ids => {
  const api = window.attitudeDemo;
  const { toasts, chartSizes, ...frozen } = api.experiment.site();
  const { sourceKind, simResets } = api.plumbing();
  return {
    config: api.experiment.config(20), site: frozen,
    // 只忽略提示次数与绘制计数；保留曲线内容、样本量和所有解算现场。
    chartSizes: chartSizes.map(({ count, cap }) => ({ count, cap })),
    controls: ids.map(id => ({ id, value: document.getElementById(id).valueAsNumber,
      number: document.querySelector(`[data-num="${id}"]`).valueAsNumber,
      step: document.getElementById(id).step })),
    sourceKind, simResets, displaySource: api.state.source,
  };
}, controlIds);
// 每次交互先从实际 DOM 确认唯一、可见、可操作的元素，不注入 click 或事件。
const elements = selector => page.evaluate(selector => [...document.querySelectorAll(selector)].map(el => ({
  tag: el.tagName, type: el.getAttribute("type"), text: el.textContent?.trim() ?? "",
  visible: el.checkVisibility(), disabled: el.matches(":disabled"),
  checked: el instanceof HTMLInputElement ? el.checked : null,
  value: "value" in el ? el.value : null,
  options: el instanceof HTMLSelectElement ? [...el.options].map(o => ({ value: o.value, disabled: o.disabled })) : [],
})), selector);
const operable = async selector => {
  const found = await elements(selector);
  assert.equal(found.length, 1, `${selector} 必须来自实际 DOM 且唯一`);
  assert.equal(found[0].visible, true, `${selector} 必须可见`);
  assert.equal(found[0].disabled, false, `${selector} 必须可操作`);
  return found[0];
};
const click = async selector => { await operable(selector); await page.locator(selector).click(); };
const select = async (selector, value) => {
  const element = await operable(selector);
  assert.equal(element.tag, "SELECT");
  const options = element.options.filter(option => !option.disabled);
  const index = options.findIndex(option => option.value === value);
  assert.ok(index >= 0);
  await page.locator(selector).click();
  await page.keyboard.press("Home");
  for (let i = 0; i < index; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal((await elements(selector))[0].value, value);
};
const usable = async selector => (await elements(selector)).some(el => el.visible && !el.disabled);
const waitStatus = pattern => page.waitForFunction(source =>
  new RegExp(source).test(document.querySelector("#tuning-status")?.textContent ?? ""),
{ timeout: UI_TIMEOUT }, pattern.source);
const apiPaths = () => apiRequests.map(request => new URL(request.url()).pathname);
const assertApi = paths => {
  assert.deepEqual(apiPaths(), paths, "只有显式预览 / 确认允许访问 AI API");
  if (!live) assert.deepEqual(proxyRequests.map(request => request.path), paths, "服务端请求账本应与浏览器一致");
  assert.deepEqual(upstreamErrors, []);
};
const aiUnavailable = async () => {
  assert.equal(await usable("#btn-ai-request"), false, "AI 应锁住，不能再准备请求");
  assert.equal(await usable("#btn-ai-send"), false, "AI 应锁住，不能再发送摘要");
};

async function capture(name, anchor = "#tuning-main-title") {
  step = name;
  for (const viewport of sizes) {
    await page.setViewport(viewport);
    // 原生滚动只用于展示当前证据，不改变应用状态。
    const target = await page.$(anchor);
    assert.ok(target, `截图锚点必须存在：${anchor}`);
    await target.scrollIntoView();
    await target.dispose();
    const dom = await page.evaluate(anchor => {
      const dialog = document.querySelector("#tuning-workbench");
      const rect = dialog.getBoundingClientRect();
      const target = document.querySelector(anchor), bounds = target.getBoundingClientRect();
      return {
        open: dialog.open, width: innerWidth, height: innerHeight,
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        pageWidth: document.documentElement.scrollWidth,
        containers: [...dialog.querySelectorAll(".tuning-shell, .tuning-body, .tuning-main, .tuning-actionbar")]
          .map(el => ({ name: el.className, scroll: el.scrollWidth, client: el.clientWidth })),
        anchorVisible: target.checkVisibility() && bounds.bottom > 0 && bounds.top < innerHeight && bounds.right > 0 && bounds.left < innerWidth,
        title: document.querySelector("#tuning-main-title").textContent,
        status: document.querySelector("#tuning-status").textContent,
        estimator: document.querySelector("#tuning-estimator").value,
        source: document.querySelector("#tuning-source").value,
        sourceDisabled: document.querySelector("#tuning-source").disabled,
        note: document.querySelector("#tuning-kalman-note").textContent,
        aiStatus: document.querySelector("#ai-status").textContent,
        confirm: document.querySelector("#ai-confirm").checkVisibility(),
        confirmText: document.querySelector("#ai-confirm-text").textContent,
        cards: [...document.querySelectorAll("#ai-result .tuning-ai-card")].map(el => el.textContent),
        explanation: document.querySelector("#tuning-explanation")?.textContent ?? "",
        readings: document.querySelector("#tuning-kalman-readings")?.textContent ?? "",
        table: [...document.querySelectorAll("#tuning-table tbody tr")].map(row => [...row.cells].map(cell => cell.textContent)),
        tableScroll: (() => {
          const wrapper = document.querySelector("#tuning-table")?.closest(".tscroll");
          return wrapper ? { left: wrapper.scrollLeft, client: wrapper.clientWidth, width: wrapper.scrollWidth } : null;
        })(),
        holdoutRows: document.querySelectorAll("#tuning-holdout-table tbody tr").length,
        report: document.querySelector("#tuning-report-view")?.textContent ?? "",
        buttons: [...dialog.querySelectorAll("button")].map(el => ({ id: el.id, text: el.textContent,
          visible: el.checkVisibility(), disabled: el.disabled })),
      };
    }, anchor);
    assert.equal(dom.open, true);
    assert.equal(dom.estimator, "kalman");
    assert.equal(dom.source, "simulation");
    assert.equal(dom.sourceDisabled, false);
    assert.match(dom.note, /σ.*°\/s.*σ.*无量纲/);
    assert.ok(dom.rect.left >= -1 && dom.rect.right <= viewport.width + 1 && dom.rect.top >= -1 && dom.rect.bottom <= viewport.height + 1,
      `弹窗不得超出 ${viewport.width} 视口`);
    assert.ok(dom.pageWidth <= viewport.width + 1, "页面不得横向溢出");
    for (const container of dom.containers) assert.ok(container.scroll <= container.client + 1,
      `${viewport.width} 下 ${container.name} 不得横向溢出（表格可在自己的滚动容器内滚动）`);
    assert.equal(dom.anchorVisible, true, "截图必须实际展示目标证据");
    assert.deepEqual(errors, [], "每个关键状态控制台必须零错误");
    const filename = `${name}-${viewport.width}.png`;
    await page.screenshot({ path: join(evidence, filename), fullPage: false });
    observations.push({ name, viewport, screenshot: filename, dom });
    console.log(`[shot] ${join(evidence, filename)}`);
  }
  await page.setViewport(sizes[0]);
}

async function runJob(action, expectedTotal, label) {
  step = label;
  const before = (await current()).jobId;
  await action();
  const deadline = Date.now() + JOB_TIMEOUT, progress = [];
  let finished = false;
  while (Date.now() < deadline) {
    const reading = await page.evaluate(() => {
      const s = window.attitudeDemo.tuning.state();
      return { jobId: s.jobId, running: s.running, status: document.querySelector("#tuning-status").textContent };
    });
    if (reading.jobId > before) {
      assert.equal(reading.jobId, before + 1, "一次原生操作只能启动一个任务");
      assert.doesNotMatch(reading.status, /失败|任务无效|已过期/);
      const match = reading.status.match(/复算中\s+(\d+)\s*\/\s*(\d+)/);
      if (match) {
        const entry = { done: Number(match[1]), total: Number(match[2]) };
        assert.equal(entry.total, expectedTotal, `${label} 的真实 DOM 进度预算`);
        assert.ok(entry.done >= 0 && entry.done <= entry.total);
        if (progress.at(-1)?.done !== entry.done) progress.push(entry);
      }
      if (!reading.running) { finished = true; break; }
    }
    await delay(25);
  }
  assert.equal(finished, true, `${label} 超过 ${JOB_TIMEOUT} ms`);
  assert.ok(progress.some(entry => entry.done > 0), `${label} 必须观察到实际 DOM 复算进度，不能仅凭最终数组推断运行数`);
  const state = await current();
  jobs.push({ label, jobId: state.jobId, expectedTotal, progress });
  assert.ok(state.result, state.status);
  assert.equal(state.result.buildId, startedBuild.buildId);
  assert.deepEqual(errors, []);
  return state;
}

function assertRuns(records) {
  for (const record of records) {
    const run = record.run ?? record;
    assert.equal(run.termination.reason, "completed");
    assert.equal(run.window.startSec, 0);
    assert.ok(Math.abs(run.window.endSec - 20) < 1e-6);
    assert.ok(Math.abs(run.termination.endSec - 20) < 1e-6);
    const m = run.metrics.find(metric => metric.id === "kalman");
    assert.ok(m && m.n > 0 && Number.isFinite(m.steadyRmse));
    assert.equal(m.numericalHealthChecked, true);
    assert.equal(m.numericalFaults, 0);
    assert.equal(m.covarianceResets, 0);
    for (const prefix of ["steadyNisAccel", "steadyNisMag", "steadyNeesAtt", "steadyNeesBias"]) {
      assert.ok(Number.isSafeInteger(m[`${prefix}Count`]) && m[`${prefix}Count`] > 0, `${prefix} 必须保留实际有效样本数`);
      assert.ok(Number.isFinite(m[`${prefix}Mean`]), `${prefix} 必须保留实际诊断值`);
    }
  }
}
async function assertExploration(state, aiCount, before) {
  assert.equal(state.result.mode, "exploratory");
  assert.deepEqual(state.result.holdout, [], "AI 及网格阶段均不得使用留出");
  assert.equal(state.result.acceptance, null);
  assert.equal(state.holdoutUsed, false);
  assert.equal(state.accepted, false);
  assert.equal(state.aiCandidatesUsed, aiCount);
  assert.equal(state.result.search.length, 12 + aiCount);
  assert.equal(new Set(state.result.search.map(item => keyOf(item.candidate.effective))).size, 12 + aiCount, "累计有效值必须去重");
  assert.equal(await usable("#btn-tuning-apply"), false);
  assert.deepEqual(await site(), before, "隔离复算不得修改现场配置、曲线、解算状态或开关");
  assertRuns([...state.result.baseline, ...state.result.search.flatMap(item => item.runs)]);
  const dom = await page.evaluate(() => ({
    rows: document.querySelectorAll("#tuning-table tbody tr").length,
    sources: [...document.querySelectorAll("#tuning-table tbody tr")].map(row => row.cells[1].textContent),
    diagnosticNote: document.querySelector("#tuning-kalman-diagnostic-note")?.textContent ?? "",
  }));
  assert.equal(dom.rows, state.result.search.length);
  assert.equal(dom.sources.filter(source => source === "本地网格").length, 12);
  assert.equal(dom.sources.filter(source => source === "AI · 已复算").length, aiCount);
  assert.match(dom.diagnosticNote, /仅诊断.*不参与/);
}
function assertUniqueLock(state, requireAi) {
  const locked = state.result.locked;
  assert.ok(locked, state.result.selection.reason);
  exactKeys(locked, ["gyroNoiseDps", "obsNoise"]);
  assert.deepEqual(state.best, locked);
  assert.deepEqual(state.result.selection.candidate, locked);
  const matches = state.result.search.filter(item => keyOf(item.candidate.effective) === keyOf(locked));
  assert.equal(matches.length, 1, "只能锁定累计证据中的唯一一组有效值");
  if (requireAi) assert.equal(matches[0].candidate.origin, "ai", "固定样例应由非网格 AI 候选获胜");
  return locked;
}
// 与浏览器实际选参证据逐项对照；精确键集合同时守住原始数据 / 留出 / Key 白名单。
function compactRun(record) {
  const m = record.run.metrics.find(metric => metric.id === "kalman");
  const scalar = value => Number.isFinite(value) ? value : null;
  const diagnostic = (mean, n, steadyMean, steadyN, rejected) => ({
    mean: scalar(m[mean]), n: scalar(m[n]), steadyMean: scalar(m[steadyMean]), steadyN: scalar(m[steadyN]),
    ...(rejected ? { rejected: scalar(m[rejected]) } : {}),
  });
  return { case: record.scenario, seed: record.seed, termination: record.run.termination.reason,
    metrics: {
      ...Object.fromEntries(["n", "mean", "rmse", "max", "p50", "p95", "steadyRmse", "tiltSo3Rmse", "yawSo3Rmse",
        "convergedAt", "steadyFromSec"].map(key => [key, scalar(m[key])])),
      diagnostics: {
        interpretation: "diagnostic-only; no chi-square acceptance",
        neesAtt: diagnostic("neesThetaMean", "neesAttCount", "steadyNeesAttMean", "steadyNeesAttCount"),
        neesBias: diagnostic("neesBiasMean", "neesBiasCount", "steadyNeesBiasMean", "steadyNeesBiasCount"),
        nisAccel: diagnostic("nisAccelMean", "nisAccelCount", "steadyNisAccelMean", "steadyNisAccelCount", "nisAccelRejectedCount"),
        nisMag: diagnostic("nisMagMean", "nisMagCount", "steadyNisMagMean", "steadyNisMagCount", "nisMagRejectedCount"),
        health: { checked: m.numericalHealthChecked === true, numericalFaults: scalar(m.numericalFaults), covarianceResets: scalar(m.covarianceResets) },
      },
    }, behavior: null };
}
async function checkSummary(round, selected, byteCount) {
  const request = apiRequests.filter(item => new URL(item.url()).pathname === "/api/ai/advise")[round - 1];
  assert.ok(request);
  assert.equal(request.method(), "POST");
  const payload = JSON.parse(request.postData() ?? await request.fetchPostData());
  exactKeys(payload, ["summaryText", "summarySha256"]);
  const text = payload.summaryText, summary = JSON.parse(text);
  assert.equal(Buffer.byteLength(text, "utf8"), byteCount, "确认界面的字节数应等于实际出站摘要");
  assert.equal(payload.summarySha256, createHash("sha256").update(text, "utf8").digest("hex"));
  exactKeys(summary, ["schema", "estimator", "source", "evaluation", "objective", "parameters", "baseline", "data", "search", "round", "restrictions", "parameterMeaning"]);
  assert.equal(summary.schema, 1);
  assert.equal(summary.estimator, "kalman");
  assert.equal(summary.source, "simulation");
  assert.equal(summary.evaluation, "physical");
  assert.deepEqual(summary.objective, { minImprovementDeg: 0.02, maxErrorDeg: null });
  assert.deepEqual(summary.parameters, {
    gyroNoiseDps: { control: { min: 0.01, max: 2, step: 0.01 }, search: { min: 0.01, max: 2 } },
    obsNoise: { control: { min: 0.005, max: 1, step: 0.005 }, search: { min: 0.005, max: 1 } },
  });
  assert.deepEqual(summary.baseline, { ...BASE, runs: selected.result.baseline.map(compactRun) });
  assert.deepEqual(summary.data, { source: "simulation", scenarios: ["manual"],
    searchSeeds: selected.result.baseline.map(record => record.seed), captureCompleteness: "not-applicable",
    durationSec: 20, steadyFromSec: 6, magEnabled: true, gateMode: "angle", covarianceResetEnabled: true });
  assert.deepEqual(summary.search, selected.result.search.map(item => ({
    candidate: { ...item.candidate.effective, origin: item.candidate.origin }, runs: item.runs.map(compactRun),
  })), "摘要必须保留全量累计选参证据、来源和对应 ESKF 实测值");
  assert.deepEqual(summary.round, { index: round, total: 2, requestsUsed: round - 1, requestLimit: 2,
    candidatesUsed: selected.aiCandidatesUsed, candidateLimit: 8 });
  exactKeys(summary.parameterMeaning, ["gyroNoiseDps", "obsNoise"]);
  assert.match(summary.parameterMeaning.gyroNoiseDps, /σ²·dt/);
  assert.match(summary.parameterMeaning.obsNoise, /无量纲/);
  assert.ok(Array.isArray(summary.restrictions) && summary.restrictions.every(item => typeof item === "string"));
  assert.match(summary.restrictions.join(" "), /不是严格卡方/);
  assert.doesNotMatch(text, /"(?:frames|raw|rawImu|finalQuats|baseConfig|config|holdout|holdoutSeeds|apiKey|key|token)"\s*:/i);
  assert.ok(!text.includes(KEY));
  if (!live) {
    const upstreamCall = upstreamCalls[round - 1];
    assert.ok(upstreamCall);
    assert.equal(upstreamCall.path, "/v1/chat/completions");
    assert.equal(upstreamCall.authorized, true, "假 Key 仅在代理到回环上游的请求头中");
    const user = upstreamCall.payload.messages.find(message => message.role === "user")?.content ?? "";
    assert.deepEqual(Buffer.from(user.slice(user.indexOf("\n") + 1), "utf8"), Buffer.from(text, "utf8"), "代理必须逐字节原样转发已确认摘要");
    const prompt = upstreamCall.payload.messages.find(message => message.role === "system")?.content ?? "";
    assert.match(prompt, /ESKF.*gyroNoiseDps.*obsNoise/);
    assert.doesNotMatch(prompt, /\b(?:kp|ki|beta)\b/i);
    assert.ok(upstreamCall.payload.messages.every(message => !message.content.includes(KEY)));
  }
  return { round, text, sha256: payload.summarySha256, bytes: byteCount };
}

async function cardValues() {
  // 值取自可见候选标签；真实模式不猜模型会给出哪些参数。
  return page.evaluate(selector => [...document.querySelectorAll(selector)].filter(el => el.checkVisibility() && !el.disabled).map(el => ({
    text: el.closest("label").textContent, checked: el.checked,
  })), checkSelector);
}
function parseCardValues(boxes) {
  return boxes.map(box => {
    const match = box.text.match(/Q\s*σ\s*([\d.e+-]+)°\/s\s*\/\s*R\s*σ\s*([\d.e+-]+)/i);
    assert.ok(match, `候选必须在实际 DOM 中显示两项 σ：${box.text}`);
    const values = { gyroNoiseDps: Number(match[1]), obsNoise: Number(match[2]) };
    assert.ok(values.gyroNoiseDps >= 0.01 && values.gyroNoiseDps <= 2 && values.obsNoise >= 0.005 && values.obsNoise <= 1);
    return values;
  });
}
async function recomputeClick() {
  const buttons = await page.$$("#ai-result button"), ready = [];
  try {
    for (const button of buttons) {
      const reading = await button.evaluate(el => ({ text: el.textContent, visible: el.checkVisibility(), disabled: el.disabled }));
      if (reading.visible && !reading.disabled && /复算.*候选/.test(reading.text)) ready.push(button);
    }
    assert.equal(ready.length, 1, "实际 AI 卡必须只有一个可操作复算按钮");
    await ready[0].click();
  } finally { await Promise.all(buttons.map(button => button.dispose())); }
}
async function assertCardRetained(values, round) {
  const reading = await page.evaluate(() => ({
    cards: [...document.querySelectorAll("#ai-result .tuning-ai-card")].map(el => el.textContent),
    canReplay: [...document.querySelectorAll("#ai-result button")].some(el => el.checkVisibility() && !el.disabled && /复算.*候选/.test(el.textContent)),
    canReselect: [...document.querySelectorAll("#ai-result input[type=checkbox]")].some(el => el.checkVisibility() && !el.disabled),
  }));
  assert.ok(reading.cards.length > 0, "本地复算后 AI 卡必须保留，不得清空证据");
  if (!live) assert.ok(reading.cards.some(text => text.includes(marker(round))), "已复算的当前轮 AI 卡必须保留观察文字");
  for (const value of values) assert.ok(reading.cards.some(text => text.includes(`Q σ ${value.gyroNoiseDps}°/s / R σ ${value.obsNoise}`)), "已复算候选仍须可读");
  assert.equal(reading.canReplay, false, "已提交的 AI 卡不得再次复算或重复计费");
  assert.equal(reading.canReselect, false, "已提交卡片不能重新选择并绕过累计预算");
}

try {
  if (live) url = "http://127.0.0.1:8787/";
  else {
    upstream = createServer((req, res) => {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        try {
          const payload = JSON.parse(body), round = upstreamCalls.length + 1;
          upstreamCalls.push({ path: req.url, authorized: req.headers.authorization === `Bearer ${KEY}`, payload });
          assert.ok(round <= 2, "假上游只允许两次确认请求，无自动重试");
          const content = JSON.stringify({ observations: [marker(round)],
            hypotheses: ["两项噪声 σ 的建议只作为本地选参候选"],
            searchSpace: { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] }, candidates: proposals[round - 1],
            validation: ["最终只验证一组锁定值，使用八个独立种子"], risks: ["NIS/NEES 仅诊断，未经复算不声称改善"] });
          const reply = JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { total_tokens: 120 } });
          res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(reply) });
          res.end(reply);
        } catch (error) {
          upstreamErrors.push(String(error)); res.writeHead(500, { "content-type": "application/json" }); res.end("{}");
        }
      });
    });
    const upstreamPort = await listen(upstream);
    const reservation = createServer(), port = await listen(reservation);
    await close(reservation);
    proxy = createTuningAiServer({ dist: distDir, port, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, model: MODEL, apiKey: KEY });
    proxy.server.on("request", req => {
      const path = new URL(req.url, `http://127.0.0.1:${port}`).pathname;
      if (path.startsWith("/api/ai/")) proxyRequests.push({ path, method: req.method });
    });
    await listen(proxy.server, port);
    url = `http://127.0.0.1:${port}/`;
  }
  startedBuild = readProvenance(distDir);
  const served = await fetchServedProvenance(url, UI_TIMEOUT);
  assert.deepEqual(identityProblems({ localProvenance: startedBuild, served, distDir }), []);
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"]
    .find(path => path && existsSync(path));
  assert.ok(executablePath, "找不到 Chrome / Edge，可设置 CHROME_PATH");
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, timeout: 90000,
    defaultViewport: sizes[0], args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--disable-gpu-watchdog"] });
  const context = await browser.createBrowserContext({ downloadBehavior: { policy: "allow", downloadPath: downloadDir } });
  page = await context.newPage();
  page.setDefaultTimeout(UI_TIMEOUT);
  page.setDefaultNavigationTimeout(90000);
  page.on("console", message => {
    const entry = { step, type: message.type(), text: message.text(), location: message.location() };
    consoleMessages.push(entry);
    if (message.type() === "error") errors.push(entry);
  });
  page.on("pageerror", error => { const entry = { step, type: "pageerror", text: String(error) }; consoleMessages.push(entry); errors.push(entry); });
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/ai/")) apiRequests.push(request);
  });
  await page.goto(url, { waitUntil: "networkidle0" });
  await page.waitForFunction(() => Boolean(window.attitudeDemo?.experiment) && Boolean(window.attitudeDemo.build().buildId));
  assert.deepEqual(identityProblems({ localProvenance: startedBuild, served, distDir,
    pageBuild: await page.evaluate(() => window.attitudeDemo.build()) }), []);

  // 唯一允许的写入 evaluate：正式测试之前按契约准备现场，不打开调参面板、不运行调参。
  const imported = await page.evaluate(base => {
    const { experiment } = window.attitudeDemo, archive = experiment.archive();
    delete archive.run;
    const c = archive.config;
    Object.assign(c, { seed: 23122, scenario: "manual", durationSec: 20, steadyFromSec: 6,
      solveRateHz: 50, autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
    Object.assign(c.imu, { gyroBiasDps: 0.5, gyroWalkDps: 0.01, gyroNoiseDps: 0.2, accelNoise: 0.1,
      magNoise: 0.1, linAccel: 0, vibration: 0 });
    Object.assign(c.estimators.kalman, { enabled: true, magEnabled: true, kalmanGate: "angle", kalmanResetCov: true });
    Object.assign(c.estimators.kalman.params, base);
    return experiment.importArchive(archive);
  }, BASE);
  assert.equal(imported.ok, true, JSON.stringify(imported));
  if (!(await site()).site.playing) await click("#btn-pause");
  await page.waitForFunction(() => window.attitudeDemo.experiment.site().simTime >= 0.25);
  await click("#btn-pause");
  const before = await site();
  assert.equal(before.site.paused, true);
  assert.equal(before.site.playing, false);
  assert.equal(before.sourceKind, "simulation");
  assert.equal(before.config.seed, 23122);
  assert.equal(before.config.scenario, "manual");
  assert.equal(before.config.solveRateHz, 50);
  assert.equal(before.config.steadyFromSec, 6);
  assert.equal(before.config.autoCoarseAlign, false);
  assert.deepEqual(before.config.initialAttitude, { kind: "level" });
  assert.deepEqual(before.config.manualTargetDeg, [0, 0, 0]);
  for (const [key, value] of Object.entries({ gyroBiasDps: 0.5, gyroWalkDps: 0.01, gyroNoiseDps: 0.2,
    accelNoise: 0.1, magNoise: 0.1, linAccel: 0, vibration: 0 })) assert.equal(before.config.imu[key], value);
  assert.deepEqual(before.config.estimators.kalman.params, BASE);
  for (const [key, value] of Object.entries({ enabled: true, magEnabled: true, kalmanGate: "angle", kalmanResetCov: true }))
    assert.equal(before.config.estimators.kalman[key], value);
  assert.equal(await current(), null, "准备阶段不得提前装载或运行被测调参流程");
  assertApi([]);
  console.log(`[准备完成，正式测试开始] ${live ? "真实模型（仅一次确认）" : "回环假上游（两轮严格验收）"} · ${url} · 构建 ${startedBuild.buildId}`);

  await click("#btn-tuning-open");
  await page.waitForSelector("#tuning-workbench[open]");
  await select("#tuning-estimator", "kalman");
  assert.equal((await current()).result, null);
  assertApi([]);
  await capture("01-initial");
  const grid = await runJob(() => click("#btn-tuning-run"), 39, "网格");
  await assertExploration(grid, 0, before);
  assert.equal(grid.aiRequestsUsed, 0);
  assert.equal(grid.result.baseline.length, 3);
  assert.equal(new Set(grid.result.baseline.map(record => record.seed)).size, 3);
  assert.ok(grid.result.search.every(item => item.candidate.origin === "grid" && item.runs.length === 3));
  assert.equal(new Set(grid.result.search.map(item => item.candidate.effective.gyroNoiseDps)).size, 4);
  assert.equal(new Set(grid.result.search.map(item => item.candidate.effective.obsNoise)).size, 3);
  assertApi([]);
  assert.equal(upstreamCalls.length, 0);
  await capture("02-grid");
  const table = await page.$("#tuning-table");
  const summaryHandle = await table.evaluateHandle(el => el.closest("details")?.querySelector("summary"));
  const summary = summaryHandle.asElement();
  assert.ok(summary, "从实际 DOM 确认候选明细展开入口");
  await summary.click();
  const rejectedRow = await page.evaluate(() => [...document.querySelectorAll("#tuning-table tbody tr")]
    .findIndex(row => /未达|超过|不足/.test(row.cells[5]?.textContent ?? "")));
  assert.ok(rejectedRow >= 0, "固定样例必须展示至少一条具体拒绝原因");
  await capture("02-rejection-reasons", `#tuning-table tbody tr:nth-child(${rejectedRow + 1}) td:last-child`);
  await summary.click();
  await summaryHandle.dispose();
  await table.dispose();

  let accumulated = grid;
  const summaries = [];
  for (let round = 1; round <= (live ? 1 : 2); round++) {
    const pathsBefore = [...apiPaths()], upstreamBefore = upstreamCalls.length;
    step = `AI 第 ${round} 轮预览`;
    await click("#btn-ai-request");
    await page.waitForSelector("#btn-ai-send:enabled", { visible: true });
    assertApi([...pathsBefore, "/api/ai/session"]);
    assert.equal(upstreamCalls.length, upstreamBefore, "预览只能取 session，不能访问上游");
    assert.equal((await current()).aiRequestsUsed, round - 1, "预览不消耗请求额度");
    const [confirmation] = await elements("#ai-confirm-text");
    assert.match(confirmation.text, /发送 ESKF Q\/R 选参摘要到/);
    if (!live) assert.ok(confirmation.text.includes(MODEL));
    const byteCount = Number(confirmation.text.match(/(\d+)\s*字节/)?.[1]);
    assert.ok(byteCount > 0, confirmation.text);
    await capture(`03-confirm-round${round}`, "#ai-confirm");
    await click("#btn-ai-send");
    await page.waitForFunction(expectedMarker => {
      const host = document.querySelector("#ai-result"), status = document.querySelector("#ai-status").textContent;
      return /AI 未给出新的有效候选|AI 搜索已停止/.test(status) ||
        (host.querySelector("input[type=checkbox]") && (!expectedMarker || host.textContent.includes(expectedMarker)));
    }, { timeout: live ? 180000 : UI_TIMEOUT }, live ? "" : marker(round));
    assertApi([...pathsBefore, "/api/ai/session", "/api/ai/advise"]);
    if (!live) assert.equal(upstreamCalls.length, round, "一次确认只转发一次，无重试");
    const suggested = await current();
    assert.equal(suggested.jobId, accumulated.jobId, "AI 建议本身不能启动复算");
    assert.equal(suggested.aiRequestsUsed, round);
    assert.equal(suggested.aiCandidatesUsed, accumulated.aiCandidatesUsed);
    assert.deepEqual(suggested.result, accumulated.result, "AI 文本不能替代实测或改变锁定");
    assert.equal(await usable("#btn-tuning-apply"), false);
    assert.equal(await usable("#btn-ai-send"), false, "确认用完必须收起，不能重复发送");
    summaries.push(await checkSummary(round, accumulated, byteCount));
    const aiStatus = (await elements("#ai-status"))[0].text;
    assert.doesNotMatch(aiStatus, /搜索已停止|未连接|失败/);
    const boxes = await cardValues(), values = parseCardValues(boxes);
    assert.ok(values.length <= 4);
    if (!live) assert.deepEqual(values, proposals[round - 1]);
    if (!values.length) {
      assert.equal(live, true, "假上游应有四个新候选");
      assert.match(aiStatus, /AI 未给出新的有效候选/);
      accumulated = suggested;
      await capture("04-live-no-new-candidates", "#ai-status");
      break;
    }
    assert.equal(new Set(values.map(keyOf)).size, values.length);
    assert.ok(values.every(value => !accumulated.result.search.some(item => keyOf(item.candidate.effective) === keyOf(value))), "只允许未跑过的有效值");
    assert.ok(boxes.every(box => box.checked), "当前轮有效候选默认全部勾选");
    await capture(`04-candidates-round${round}`, "#ai-result .tuning-ai-card:last-child");
    // 用真实复选框验证可选；恢复全选后仍只提交当前四组（真实模式为实际数量）。
    const inputs = await page.$$(checkSelector);
    try {
      const active = [];
      for (const input of inputs) if (await input.evaluate(el => el.checkVisibility() && !el.disabled)) active.push(input);
      assert.equal(active.length, values.length);
      await active[0].click();
      assert.equal((await cardValues())[0].checked, false);
      await active[0].click();
      assert.ok((await cardValues()).every(box => box.checked));
    } finally { await Promise.all(inputs.map(input => input.dispose())); }
    const paths = [...apiPaths()], previous = accumulated;
    accumulated = await runJob(recomputeClick, 3 * (1 + values.length), `第 ${round} 轮 AI 本地复算`);
    const aiCount = previous.aiCandidatesUsed + values.length;
    await assertExploration(accumulated, aiCount, before);
    assert.equal(accumulated.aiRequestsUsed, round);
    assert.deepEqual(accumulated.result.baseline, grid.result.baseline, "累计基线证据保持不变");
    assert.deepEqual(accumulated.result.search.slice(0, previous.result.search.length), previous.result.search, "每轮只追加新候选，不覆盖历史结果");
    assert.deepEqual(accumulated.result.search.slice(previous.result.search.length).map(item => ({
      origin: item.candidate.origin, values: item.candidate.effective,
    })), values.map(value => ({ origin: "ai", values: value })));
    for (const item of accumulated.result.search.slice(previous.result.search.length)) for (const record of item.runs) {
      const baseline = grid.result.baseline.find(base => base.seed === record.seed && base.scenario === record.scenario);
      assert.ok(baseline);
      assert.deepEqual(record.run.metrics.filter(m => m.id !== "kalman"), baseline.run.metrics.filter(m => m.id !== "kalman"), "AI 复算不得改变其他算法的实测指标");
    }
    if (!live) assertUniqueLock(accumulated, true);
    await assertCardRetained(values, round);
    assertApi(paths);
    if (!live) assert.equal(upstreamCalls.length, round, "本地复算不再请求上游");
    await capture(`05-recomputed-round${round}`, "#ai-result .tuning-ai-card:last-child");
  }
  if (!live) {
    assert.equal(accumulated.aiRequestsUsed, 2);
    assert.equal(accumulated.aiCandidatesUsed, 8);
    assert.equal(accumulated.result.search.length, 20);
    await aiUnavailable();
  } else assert.equal(accumulated.aiRequestsUsed, 1, "真实模式只允许一次显式确认");
  const frozenPaths = [...apiPaths()], locked = accumulated.result.locked;
  let final = accumulated;
  if (locked) {
    assertUniqueLock(accumulated, !live);
    await operable("#btn-tuning-verify");
    final = await runJob(() => click("#btn-tuning-verify"), 16, "唯一锁定值独立留出");
    assert.equal(final.result.mode, "validated");
    assert.equal(final.holdoutUsed, true);
    assert.deepEqual(final.result.locked, locked);
    assert.deepEqual(final.result.search, accumulated.result.search, "留出阶段不重跑搜索、不改试第二名");
    assert.deepEqual(final.result.baseline, accumulated.result.baseline);
    assert.deepEqual(final.result.selection, accumulated.result.selection);
    assert.equal(final.result.holdout.length, 16, "八个独立种子各运行基线和唯一锁定值");
    const seeds = [...new Set(final.result.holdout.map(record => record.seed))];
    assert.equal(seeds.length, 8);
    assert.ok(seeds.every(seed => !grid.result.baseline.some(record => record.seed === seed)));
    for (const seed of seeds) {
      const pair = final.result.holdout.filter(record => record.seed === seed);
      assert.deepEqual(pair.map(record => record.values), [BASE, locked]);
      assert.ok(pair.every(record => record.origin === "holdout" && record.scenario === "manual"));
      assert.deepEqual(pair[0].run.metrics.filter(m => m.id !== "kalman"), pair[1].run.metrics.filter(m => m.id !== "kalman"));
    }
    assertRuns(final.result.holdout);
    assert.equal(final.accepted, final.result.acceptance?.kind === "locked");
    if (!live) assert.equal(final.accepted, true, final.result.acceptance?.reason ?? final.status);
    assert.equal(await usable("#btn-tuning-verify"), false, "本批留出不能再用一次");
    await aiUnavailable();
    assert.deepEqual(await site(), before, "留出不能自动应用或改现场");
    assert.equal(await page.evaluate(() => document.querySelectorAll("#tuning-holdout-table tbody tr").length), 8);
    await capture("06-independent-validation");
  } else {
    assert.equal(live, true, "固定样例必须锁定非网格候选");
    assert.equal(await usable("#btn-tuning-verify"), false);
    assert.equal(await usable("#btn-tuning-apply"), false);
    assert.deepEqual(await site(), before);
    await capture("06-live-baseline-retained");
  }
  assertApi(frozenPaths);

  // 报告必须经真实浏览器下载，不能拦截 Blob 或注入 URL.createObjectURL。
  await click("#btn-tuning-export");
  await waitStatus(/报告已导出/);
  const downloadDeadline = Date.now() + UI_TIMEOUT;
  let filename;
  while (Date.now() < downloadDeadline && !filename) {
    filename = readdirSync(downloadDir).find(name => /^tuning-report-\d+\.json$/.test(name));
    if (!filename) await delay(100);
  }
  assert.ok(filename, "必须实际下载调参报告");
  reportPath = join(downloadDir, filename);
  const reportText = readFileSync(reportPath, "utf8"), report = JSON.parse(reportText);
  assert.equal(report.restore, "read-only");
  assert.equal(report.buildId, startedBuild.buildId);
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
  assert.deepEqual(report.task.baseConfig, before.config, "报告冻结现场配置，不能偷改其他参数");
  assert.equal(report.task.budget.maxCandidates, 20);
  assert.deepEqual(report.task.simulation.searchSeeds, grid.result.baseline.map(record => record.seed));
  assert.equal(report.task.simulation.holdoutSeeds.length, 8);
  assert.equal(report.mode, final.result.mode);
  assert.deepEqual(report.locked, locked);
  assert.deepEqual(report.selection, final.result.selection);
  assert.deepEqual(report.acceptance, final.result.acceptance);
  const reportRun = record => ({ origin: record.origin, values: record.values, scenario: record.scenario, seed: record.seed,
    metrics: record.run.metrics, window: record.run.window, termination: record.run.termination });
  const jsonCopy = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(report.baseline, jsonCopy(final.result.baseline.map(reportRun)));
  assert.deepEqual(report.search, jsonCopy(final.result.search.map(item => ({ candidate: item.candidate, runs: item.runs.map(reportRun) }))));
  assert.deepEqual(report.holdout, jsonCopy(final.result.holdout.map(reportRun)));
  assert.equal(report.aiSearch.requestsUsed, live ? 1 : 2);
  assert.equal(report.aiSearch.requestLimit, 2);
  assert.equal(report.aiSearch.candidatesUsed, final.aiCandidatesUsed);
  assert.equal(report.aiSearch.candidateLimit, 8);
  assert.deepEqual(report.aiSearch.rounds.map(round => [round.index, round.candidateCount]),
    jobs.filter(job => /轮 AI 本地复算/.test(job.label)).map((job, index) => [index + 1, job.expectedTotal / 3 - 1]));
  assert.doesNotMatch(reportText, /"(?:frames|rawImu|finalQuats|apiKey|token)"\s*:/i);
  assert.ok(!reportText.includes(KEY));

  let expectedSite = structuredClone(before);
  if (final.accepted) {
    await click("#btn-tuning-apply");
    await waitStatus(/参数已应用.*已核对读回/);
    Object.assign(expectedSite.config.estimators.kalman.params, locked);
    for (const [key, id] of [["gyroNoiseDps", "kalman-proc"], ["obsNoise", "kalman-obs"]]) {
      const control = expectedSite.controls.find(control => control.id === id);
      control.value = control.number = locked[key];
    }
    assert.deepEqual(await site(), expectedSite, "应用只写两项 σ，数字输入和滑杆读回一致，其他算法/曲线/开关/现场不变");
    assert.equal((await current()).accepted, false);
    assert.equal(await usable("#btn-tuning-apply"), false, "成功读回后不再重复应用");
    await aiUnavailable();
    await capture("07-applied");
  } else {
    assert.equal(live, true, "假上游固定样例应通过留出并应用");
    assert.equal(await usable("#btn-tuning-apply"), false);
    assert.deepEqual(await site(), expectedSite, "真实模型无改善或留出未通过时保留基线");
    await capture("07-live-no-application");
  }

  const beforeImport = await site(), stateBeforeImport = await current();
  const fileFields = await elements("#tuning-report-file");
  assert.equal(fileFields.length, 1);
  assert.equal(fileFields[0].type, "file", "从实际 DOM 确认文件上传入口");
  await operable("#btn-tuning-import");
  const [chooser] = await Promise.all([page.waitForFileChooser(), click("#btn-tuning-import")]);
  await chooser.accept([reportPath]);
  await waitStatus(/只读报告已载入/);
  const reportView = (await elements("#tuning-report-view"))[0];
  assert.ok(reportView.visible);
  assert.match(reportView.text, /只读调参报告.*ESKF Q\/R/);
  assert.match(reportView.text, /报告内历史结论，不决定当前应用资格/);
  // 计数与轮次在历史报告区的独立说明里，不在同一摘要行；从实际历史区域读取。
  const historyText = (await elements("#tuning-history"))[0];
  assert.ok(historyText.visible);
  assert.match(historyText.text, new RegExp(`AI 请求\\s*${live ? 1 : 2}\\s*\/\\s*2.*候选\\s*${final.aiCandidatesUsed}`));
  assert.ok(report.aiSearch.rounds.every(round => historyText.text.includes(`第 ${round.index} 轮 ${round.model}`)));
  assert.deepEqual(await site(), beforeImport, "文件上传导入前后现场必须完全一致");
  assert.deepEqual(await site(), expectedSite, "已应用时不能恢复导出报告里的旧基线");
  const { status: oldStatus, ...oldState } = stateBeforeImport;
  const { status: newStatus, ...newState } = await current();
  assert.deepEqual(newState, oldState, "只读导入不能启动任务、改结果或重新解锁应用");
  await capture("08-read-only-import", "#tuning-report-view");
  assertApi(frozenPaths);
  assert.equal(apiRequests.filter(request => new URL(request.url()).pathname === "/api/ai/advise").length, live ? 1 : 2);
  if (!live) assert.equal(upstreamCalls.length, 2);
  const secrets = await page.evaluate(() => ({
    text: document.body.textContent, storage: JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
  }));
  assert.ok(!(secrets.text + secrets.storage).includes(KEY), "假 Key 不得回传页面或存储");
  assert.deepEqual(errors, []);
  const finalServed = await fetchServedProvenance(url, UI_TIMEOUT), finalLocal = readProvenance(distDir);
  assert.deepEqual(identityProblems({ localProvenance: finalLocal, served: finalServed, distDir,
    pageBuild: await page.evaluate(() => window.attitudeDemo.build()) }), []);
  assert.deepEqual(finalLocal, startedBuild, "验收期间本地构建身份不得漂移");
  assert.equal(finalServed.provenance.buildId, startedBuild.buildId);
  writeFileSync(join(evidence, "summary-requests.json"), JSON.stringify(summaries, null, 2));
  console.log(`[PASS] ${live ? "真实模型一次确认，按实测决定是否应用" : "两次确认 / 八 AI 候选 / 二十累计候选，非网格唯一锁定"}；摘要白名单${live ? "与浏览器实际 postData 核对（不声明已观察上游）" : "逐字节原样转发"}；AI 卡保留且不可重用；八独立留出仅复核唯一锁定值；两参读回；实际下载 + 原生文件上传只读导入；控制台零错误。构建 ${startedBuild.buildId}；报告 ${reportPath}；证据 ${evidence}。截图仍需逐张视觉复核。`);
} catch (error) {
  if (page) {
    try { await page.screenshot({ path: join(evidence, "99-failure.png"), fullPage: false }); } catch { /* 浏览器可能已关闭 */ }
  }
  console.error(`[FAIL] ${step} · ${error.message} · 证据 ${evidence}`);
  if (errors.length) console.error("[FAIL] 浏览器错误", JSON.stringify(errors));
  throw error;
} finally {
  try { await browser?.close(); }
  finally {
    cleanupArtifactDir(profile);
    try { await close(proxy?.server); }
    finally {
      await close(upstream);
      writeFileSync(join(evidence, "browser-console.json"), JSON.stringify(consoleMessages, null, 2));
      writeFileSync(join(evidence, "probe-evidence.json"), JSON.stringify({ mode: live ? "live" : "loopback-fake",
        url, build: startedBuild, lastStep: step, reportPath, errors, upstreamErrors,
        apiRequests: apiRequests.map(request => ({ path: new URL(request.url()).pathname, method: request.method() })),
        upstreamCount: upstreamCalls.length, jobs, observations }, null, 2));
    }
  }
}
