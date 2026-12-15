// 只验已打包 exe，不构建：node scripts/desktop-smoke.mjs [--exe="D:/.../portable.exe"]
// 基线/交互取自 tuning-kalman-ai-probe 与 tuning-settings-probe；截图须主代理逐图 Read。
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import puppeteer from "puppeteer-core";
import { testArtifactTempDir } from "./test-artifacts.mjs";
import { sourceDigest } from "./source-digest.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const expectedBuild = JSON.parse(readFileSync(join(root, "dist-desktop/build-provenance.json"), "utf8"));
assert.equal(expectedBuild.target, "desktop");
assert.equal(expectedBuild.sourceDigest, sourceDigest(root).digest, "桌面构建必须对应当前源码");
// 此探针不顺带清理其他任务；只管理本次 mkdtemp 和自己 spawn 的进程树。
process.env.QUAT_TEST_ARTIFACT_MAX_AGE_MS = "0";
const evidence = testArtifactTempDir("visual", "desktop-smoke-");
const profile = join(evidence, "profile"), downloads = join(evidence, "downloads"), temp = join(evidence, "temp");
for (const dir of [profile, downloads, temp]) mkdirSync(dir);
const KEY = "desktop-smoke-fake-key", MODEL = "desktop-smoke-fixture";
const BASE = { gyroNoiseDps: 1.99, obsNoise: 0.005 };
const candidates = [0.02, 0.025, 0.035, 0.045].map(obsNoise => ({ gyroNoiseDps: 0.01, obsNoise }));
const report = { schema: 1, kind: "packaged-desktop-smoke", startedAt: new Date().toISOString(), evidence,
  outcome: "incomplete", checks: [], errors: [], warnings: [], screenshots: [], console: [], upstream: [], requests: [],
  build: null, fakeUpstreamOnly: true, expectedUpstreamErrors: [], intentionalHttpErrors: [], visualReview: "pending coordinator per-image Read", viewportMethod: "CDP emulation" };
let rejectNextTest = false;
let child, browser, page, cdp, upstream, reservation, appPort, debugPort, upstreamPort, origin, spawnError, exit;
let phase = "startup", interrupted = false, closing = false;
const fail = (source, error) => report.errors.push({ phase, source, message: String(error?.stack ?? error) });
const pass = (name, details = {}) => { report.checks.push({ name, ...details }); console.log(`[PASS] ${name}`); };
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const hashFile = async path => { const hash = createHash("sha256"); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest("hex"); };
const listen = server => new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(server.address().port); }); });
const close = server => new Promise((done, reject) => { if (!server?.listening) return done(); server.close(error => error ? reject(error) : done()); server.closeAllConnections(); });
const listening = port => new Promise((done, reject) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", error => error.code === "ECONNREFUSED" ? done(false) : reject(error));
  socket.setTimeout(1000, () => { socket.destroy(); reject(new Error(`端口 ${port} 探测超时`)); });
});
async function until(test, label, timeout = 60000) {
  const end = Date.now() + timeout;
  do { assert.ok(closing || !interrupted, "测试被中断"); const value = await test(); if (value) return value; await delay(100); } while (Date.now() < end);
  assert.fail(`${label} 超时 (${timeout} ms)`);
}
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const config = () => page.evaluate(() => window.attitudeDemo.experiment.config(20));
// Electron 未收到渲染帧时，Puppeteer 的默认 rAF 等待可能看不到已更新的 DOM。
const waitPage = (label, check, ...args) => until(() => page.evaluate(check, ...args), label);
const waitText = (selector, pattern) => waitPage(`${selector} 出现 ${pattern}`,
  (s, p) => new RegExp(p).test(document.querySelector(s)?.textContent ?? ""), selector, pattern.source);
const waitControl = (selector, interactive = false) => waitPage(`${selector} 可${interactive ? "交互" : "见"}`,
  (s, active) => { const el = document.querySelector(s); return el?.checkVisibility() && (!active || !el.matches(":disabled")); },
  selector, interactive);
async function geometry(selector) {
  return page.evaluate(selector => {
    const el = document.querySelector(selector); if (!el) return { selector, missing: true };
    const r = el.getBoundingClientRect(), clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }, scroll = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p), b = p.getBoundingClientRect();
      const box = { left: b.left + p.clientLeft, top: b.top + p.clientTop, right: b.left + p.clientLeft + p.clientWidth, bottom: b.top + p.clientTop + p.clientHeight };
      if (/(auto|scroll|hidden|clip)/.test(s.overflowX)) { clip.left = Math.max(clip.left, box.left); clip.right = Math.min(clip.right, box.right); }
      if (/(auto|scroll|hidden|clip)/.test(s.overflowY)) { clip.top = Math.max(clip.top, box.top); clip.bottom = Math.min(clip.bottom, box.bottom); }
      if (/(auto|scroll)/.test(s.overflowY) && p.scrollHeight > p.clientHeight + 1) scroll.push(box);
    }
    const d = Math.min(3, r.width / 4, r.height / 4);
    const points = [[r.x + r.width / 2, r.y + r.height / 2], [r.left + d, r.top + d], [r.right - d, r.top + d], [r.left + d, r.bottom - d], [r.right - d, r.bottom - d]];
    const samples = points.map(([x, y]) => { const hit = document.elementFromPoint(x, y); return { x, y, hit: hit?.id || hit?.tagName, matches: !!hit && el.contains(hit) }; });
    return { selector, rect: r.toJSON(), clip, scroll, samples, viewport: { width: innerWidth, height: innerHeight },
      fullRect: r.width > 0 && r.height > 0 && r.left >= clip.left - 0.5 && r.right <= clip.right + 0.5 && r.top >= clip.top - 0.5 && r.bottom <= clip.bottom + 0.5,
      hits: samples.every(p => p.matches) };
  }, selector);
}
async function reach(selector, interactive = false) {
  await waitControl(selector, interactive);
  for (let i = 0; i < 30; i++) {
    const g = await geometry(selector); if (g.fullRect && g.hits) return g;
    const box = g.scroll?.find(b => b.bottom > 0 && b.top < g.viewport.height);
    assert.ok(box, `${selector} 被裁剪或遮挡：${JSON.stringify(g)}`);
    const y = (Math.max(0, box.top) + Math.min(g.viewport.height, box.bottom)) / 2;
    await page.mouse.move(Math.min(g.viewport.width - 20, box.right - 24), y);
    await page.mouse.wheel({ deltaY: Math.max(-650, Math.min(650, g.rect.y + g.rect.height / 2 - y)) }); await delay(100);
  }
  assert.fail(`${selector} 滚动后仍不能五点命中`);
}
async function click(selector) { const g = await reach(selector, true); await page.mouse.click(g.rect.x + g.rect.width / 2, g.rect.y + g.rect.height / 2); }
async function fill(selector, value) {
  await click(selector); await page.keyboard.down("Control"); await page.keyboard.press("KeyA"); await page.keyboard.up("Control"); await page.keyboard.type(value);
  assert.equal(await page.$eval(selector, el => el.value), value);
}
async function shot(label, selectors) {
  assert.equal(await page.evaluate(() => document.querySelector("#ai-api-key")?.value ?? ""), "", "截图前 Key 输入必须为空");
  await reach(selectors[0]); const geometries = [];
  for (const selector of selectors) { const g = await geometry(selector); assert.ok(g.fullRect && g.hits, `${label}: ${JSON.stringify(g)}`); geometries.push(g); }
  const path = join(evidence, `${String(report.screenshots.length + 1).padStart(2, "0")}-${label}.png`);
  await page.screenshot({ path, fullPage: false });
  report.screenshots.push({ label, path, sha256: sha(readFileSync(path)), viewport: page.viewport(), geometries, visualReview: "pending" }); console.log(`[shot] ${path}`);
}
async function job(selector, name) {
  phase = name; const before = await current(), calls = report.upstream.length;
  await click(selector);
  await until(async () => { const state = await current(); return state.jobId > before.jobId && !state.running; }, `${name} 完成`, 600000);
  const s = await current(); assert.equal(s.jobId, before.jobId + 1); assert.ok(s.result, s.status); assert.doesNotMatch(s.status, /失败|无效|已过期/);
  assert.equal(s.result.buildId, report.build.served.buildId); assert.equal(report.upstream.length, calls, "本地复算不得请求上游");
  for (const entry of [...s.result.baseline, ...s.result.search.flatMap(c => c.runs), ...s.result.holdout]) {
    const m = entry.run.metrics.find(m => m.id === "kalman"); assert.equal(entry.run.termination.reason, "completed");
    assert.ok(m?.n > 0 && Number.isFinite(m.steadyRmse)); assert.equal(m.numericalHealthChecked, true); assert.equal(m.numericalFaults, 0); assert.equal(m.covarianceResets, 0);
  }
  pass(name, { jobId: s.jobId, candidates: s.result.search.length, holdoutRuns: s.result.holdout.length }); return s;
}
async function identity() {
  const response = await fetch(`${origin}/build-provenance.json`, { signal: AbortSignal.timeout(10000) }); assert.equal(response.status, 200);
  const served = await response.json();
  const outside = await fetch(`${origin}/api/ai/session`, { signal: AbortSignal.timeout(10000) });
  assert.equal(outside.status, 403, "应用窗口外的会话读取必须被拒绝");
  const denied = await outside.json();
  assert.equal(denied.error, "desktop_auth"); assert.equal(denied.forwarded, false);
  assert.ok(!Object.hasOwn(denied, "token") && !Object.hasOwn(denied, "profiles"));
  const runtime = await page.evaluate(async () => {
    const api = window.attitudeDemo, gl = api.renderer.getContext();
    return { page: api.build(), require: typeof window.require, process: typeof window.process,
      serviceWorkers: (await navigator.serviceWorker.getRegistrations()).map(r => r.scope), controlled: !!navigator.serviceWorker.controller,
      webgl: { lost: gl.isContextLost(), width: gl.drawingBufferWidth, height: gl.drawingBufferHeight, version: gl.getParameter(gl.VERSION), quality: api.renderQuality() } };
  });
  assert.equal(served.target, "desktop"); assert.ok(served.buildId && served.sourceDigest && served.distHash);
  for (const key of ["buildId", "sourceDigest", "distHash"]) {
    assert.equal(served[key], expectedBuild[key], `打包程序 ${key} 必须等于当前桌面构建`);
    assert.equal(runtime.page[key], served[key]);
  }
  assert.equal(runtime.require, "undefined"); assert.equal(runtime.process, "undefined"); assert.deepEqual(runtime.serviceWorkers, []); assert.equal(runtime.controlled, false);
  assert.equal(runtime.webgl.lost, false); assert.ok(runtime.webgl.width > 0 && runtime.webgl.height > 0);
  return { served, ...runtime };
}
const interrupt = () => { interrupted = true; fail("signal", "SIGINT/SIGTERM：保留现场并清理本任务"); void browser?.disconnect(); };
process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
try {
  const args = process.argv.slice(2); assert.ok(args.length <= 1 && args.every(a => a.startsWith("--exe=") && a.length > 6), "仅接受 --exe=路径");
  const exe = resolve(args[0]?.slice(6) ?? join(root, "release-desktop/win-unpacked/Quaternion Attitude.exe"));
  assert.equal(process.platform, "win32", "此探针面向 Windows 打包程序"); assert.ok(existsSync(exe), `找不到已打包程序：${exe}`);
  report.executable = { path: exe, sha256: await hashFile(exe) }; report.scriptSha256 = sha(readFileSync(fileURLToPath(import.meta.url)));
  upstream = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) { raw += chunk; assert.ok(raw.length < 262144, "假上游请求过大"); }
      const body = JSON.parse(raw); assert.equal(req.method, "POST"); assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, `Bearer ${KEY}`); assert.equal(body.model, MODEL);
      const advice = body.messages?.some(m => m.role === "user" && m.content.includes("调参实验摘要"));
      if (rejectNextTest) {
        assert.equal(advice, false); rejectNextTest = false;
        report.expectedUpstreamErrors.push({ kind: "test", status: 401 });
        res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "fixture authentication failure" } })); return;
      }
      report.upstream.push({ kind: advice ? "advice" : "test", path: req.url, model: body.model, authorized: true });
      assert.deepEqual(report.upstream.map(r => r.kind), advice ? ["test", "advice"] : ["test"], "只允许一次连接测试和一次建议，无自动重试");
      const content = advice ? { observations: ["受控假上游，仅验证桌面流程。"], hypotheses: ["两项噪声 σ 必须本地复算"], candidates,
        searchSpace: { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] }, validation: ["独立八种子复核"], risks: ["不代表真实 AI 增益"] } : { ok: true };
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }], usage: { total_tokens: 2 } }));
    } catch (error) { fail("fake-upstream", error); if (!res.headersSent) res.writeHead(500); res.end("fixture failure"); }
  });
  upstreamPort = await listen(upstream); reservation = createServer(); debugPort = await listen(reservation); await close(reservation);
  const env = { ...process.env, TEMP: temp, TMP: temp };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|TUNING_AI_.*|OPENAI_.*)$/i.test(key)) delete env[key];
  child = spawn(exe, [`--remote-debugging-port=${debugPort}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "--disable-background-networking"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  report.pid = child.pid; report.processOutput = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"]) child[stream].on("data", data => { report.processOutput[stream] += data.toString(); });
  child.once("error", error => { spawnError = error; }); child.once("exit", (code, signal) => { exit = { code, signal }; });
  const version = await until(async () => {
    if (spawnError) throw spawnError; assert.ok(!exit, `自建进程提前退出：${JSON.stringify(exit)}`);
    try { const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1000) }); return r.ok ? await r.json() : null; } catch { return null; }
  }, "Electron CDP", 90000);
  const endpoint = new URL(version.webSocketDebuggerUrl); assert.equal(Number(endpoint.port), debugPort); assert.ok(["127.0.0.1", "localhost"].includes(endpoint.hostname));
  browser = await puppeteer.connect({ browserWSEndpoint: endpoint.href, defaultViewport: null, protocolTimeout: 60000 }); report.cdpVersion = version;
  const browserCdp = await browser.target().createCDPSession();
  const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo"); await browserCdp.detach();
  const browserPid = processInfo.find(p => p.type === "browser")?.id;
  assert.ok(Number.isSafeInteger(browserPid) && browserPid > 0, "CDP 必须报告浏览器进程");
  if (browserPid !== child.pid) {
    // NSIS portable 启动器另起解包后的 Electron。
    const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${browserPid}').ParentProcessId`], { windowsHide: true, timeout: 15000 });
    assert.equal(Number(stdout.trim()), child.pid, "CDP 必须属于本次启动的 exe 或其 Electron 子进程");
  }
  report.cdpBrowserPid = browserPid;
  const target = await browser.waitForTarget(t => t.type() === "page" && /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(t.url()), { timeout: 60000 });
  page = await target.page(); assert.ok(page); origin = new URL(page.url()).origin; appPort = Number(new URL(origin).port); report.origin = origin;
  await waitPage("桌面首屏就绪", () => document.readyState === "complete" && !!window.attitudeDemo?.build().buildId);
  page.setDefaultTimeout(60000); page.on("console", m => {
    const entry = { phase, type: m.type(), text: m.text(), location: m.location() }; report.console.push(entry);
    const intentional = phase === "AI auth failure" && m.location().url === `${origin}/api/ai/test` && /status of 502\b/.test(m.text());
    if (m.type() === "error" && !intentional) fail("console", m.text());
    if (["warn", "warning"].includes(m.type())) report.warnings.push(entry);
  });
  page.on("pageerror", error => fail("pageerror", error)); page.on("error", error => fail("renderer", error));
  await page.setRequestInterception(true);
  page.on("request", req => {
    const u = new URL(req.url()), allowed = ["data:", "blob:"].includes(u.protocol) || u.origin === origin;
    if (u.pathname.startsWith("/api/ai/")) report.requests.push({ phase, method: req.method(), path: u.pathname });
    if (!allowed) fail("external-request-blocked", req.url());
    void (allowed ? req.continue() : req.abort()).catch(error => { if (!closing) fail("request-interception", error); });
  });
  page.on("requestfailed", req => {
    if (closing) return;
    const response = req.response(), entry = { phase, method: req.method(), url: req.url(), error: req.failure()?.errorText,
      status: response?.status(), proxyHeader: response?.headers()["x-tuning-ai"] };
    // HEAD 仅消费响应头；Chromium 可在已收到 200 后上报 body 流中止。
    if (entry.method === "HEAD" && entry.url === `${origin}/` && entry.error === "net::ERR_ABORTED" && entry.status === 200 && entry.proxyHeader === "1") {
      (report.completedHeadProbes ??= []).push(entry);
    } else fail("requestfailed", JSON.stringify(entry));
  });
  page.on("response", res => {
    if (res.status() < 400) return;
    if (phase === "AI auth failure" && res.status() === 502 && res.url() === `${origin}/api/ai/test`) {
      report.intentionalHttpErrors.push({ phase, status: res.status(), url: res.url() });
    } else fail("http", `${res.status()} ${res.url()}`);
  });
  cdp = await page.createCDPSession(); await cdp.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await page.setViewport({ width: 1440, height: 960 }); await page.reload({ waitUntil: "networkidle0" }); report.monitoredReload = true;
  await waitPage("监测刷新后的构建就绪", () => !!window.attitudeDemo?.build().buildId); report.build = await identity();
  pass("桌面构建身份、渲染器隔离、无 SW 注册与 WebGL"); await shot("initial-1440", ["#btn-tuning-open"]);

  phase = "fixture";
  const imported = await page.evaluate(base => {
    const api = window.attitudeDemo.experiment, archive = api.archive(); delete archive.run; const c = archive.config;
    Object.assign(c, { seed: 23122, scenario: "manual", durationSec: 20, steadyFromSec: 6, solveRateHz: 50, autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
    Object.assign(c.imu, { gyroBiasDps: 0.5, gyroWalkDps: 0.01, gyroNoiseDps: 0.2, accelNoise: 0.1, magNoise: 0.1, linAccel: 0, vibration: 0 });
    Object.assign(c.estimators.kalman, { enabled: true, magEnabled: true, kalmanGate: "angle", kalmanResetCov: true }); Object.assign(c.estimators.kalman.params, base);
    return api.importArchive(archive);
  }, BASE); // 唯一业务写入 evaluate；之后一律真实 DOM 输入与只读检查。
  assert.equal(imported.ok, true, JSON.stringify(imported));
  if (!await page.evaluate(() => window.attitudeDemo.experiment.site().playing)) await click("#btn-pause");
  await waitPage("仿真数据已推进", () => window.attitudeDemo.experiment.site().simTime >= 0.25);
  if (await page.evaluate(() => window.attitudeDemo.experiment.site().playing)) await click("#btn-pause");
  await waitPage("仿真已暂停", () => !window.attitudeDemo.experiment.site().playing);
  const before = await config(); assert.deepEqual(before.estimators.kalman.params, BASE); assert.deepEqual(report.requests, []);
  await click("#btn-tuning-open");
  await waitPage("调参工作台已打开", () => document.querySelector("#tuning-workbench")?.open);
  await waitControl("#tuning-estimator", true);
  const options = await page.$eval("#tuning-estimator", el => [...el.options].filter(o => !o.disabled).map(o => o.value)); assert.ok(options.includes("kalman"));
  await click("#tuning-estimator"); await page.keyboard.press("Home"); for (let i = 0; i < options.indexOf("kalman"); i++) await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter");
  assert.equal(await page.$eval("#tuning-estimator", el => el.value), "kalman"); await shot("workbench-1440", ["#btn-tuning-run"]);
  const grid = await job("#btn-tuning-run", "ESKF 网格"); assert.equal(grid.result.search.length, 12); assert.equal(grid.result.baseline.length, 3);
  assert.ok(grid.result.search.every(c => c.candidate.origin === "grid" && c.runs.length === 3)); assert.deepEqual(grid.result.holdout, []); assert.equal(grid.accepted, false);
  assert.deepEqual(await config(), before); assert.deepEqual(report.upstream, []); await shot("grid-1440", ["#btn-tuning-verify"]);

  phase = "AI settings"; await click("#tuning-ai-settings summary");
  await waitText("#ai-connection-status", /尚未配置/); await waitControl("#ai-profile-name", true);
  assert.equal(await page.$eval("#ai-base-url", el => el.value), ""); assert.equal(await page.$eval("#ai-api-key", el => el.value), "");
  await fill("#ai-profile-name", "桌面调参测试");
  await fill("#ai-base-url", `http://127.0.0.1:${upstreamPort}/v1`); await fill("#ai-api-key", KEY); await fill("#ai-model", MODEL);
  await click("#btn-ai-config-save"); await waitText("#ai-connection-status", /已配置，未测试/); assert.equal(report.upstream.length, 0);
  phase = "AI auth failure"; rejectNextTest = true;
  const [failureResponse] = await Promise.all([
    page.waitForResponse(res => res.url() === `${origin}/api/ai/test`), click("#btn-ai-test"),
  ]);
  await waitText("#ai-connection-status", /鉴权失败（401）/);
  const failureBody = await failureResponse.json();
  assert.equal(failureResponse.status(), 502); assert.equal(failureBody.error, "upstream_auth"); assert.equal(failureBody.status, 401);
  assert.deepEqual(report.expectedUpstreamErrors, [{ kind: "test", status: 401 }]); assert.equal(report.intentionalHttpErrors.length, 1);
  assert.deepEqual((await current()).result, grid.result); await shot("AI-auth-failure-1440", ["#btn-ai-test"]);
  phase = "AI recovery";
  await click("#btn-ai-test"); await waitText("#ai-connection-status", /测试通过/); assert.deepEqual(report.upstream.map(r => r.kind), ["test"]);
  assert.deepEqual((await current()).result, grid.result); pass("模拟 401 正确分类并恢复，不改变本地网格结果");
  await shot("AI-settings-1440", ["#btn-ai-test"]); await click("#tuning-ai-settings summary");
  await click("#btn-ai-request"); await waitControl("#btn-ai-send", true); assert.equal(report.upstream.length, 1);
  await click("#btn-ai-send"); const recompute = "#ai-result .tuning-ai-card button"; await waitControl(recompute, true);
  assert.deepEqual(report.upstream.map(r => r.kind), ["test", "advice"]); assert.deepEqual((await current()).result, grid.result);
  await shot("AI-candidates-1440", [recompute]); await page.setViewport({ width: 760, height: 900 }); await shot("AI-candidates-760", [recompute]);
  await page.setViewport({ width: 1440, height: 960 }); const computed = await job(recompute, "AI 四候选本地复算");
  assert.equal(computed.aiRequestsUsed, 1); assert.equal(computed.aiCandidatesUsed, 4); assert.equal(computed.result.search.length, 16);
  assert.deepEqual(computed.result.search.filter(c => c.candidate.origin === "ai").map(c => c.candidate.effective), candidates);
  assert.deepEqual(computed.result.holdout, []); assert.equal(computed.accepted, false); assert.deepEqual(await config(), before);
  const card = "#ai-result .tuning-ai-card[data-computed]";
  assert.equal(await page.$$eval(`${card} input:disabled:checked`, boxes => boxes.length), candidates.length);
  await shot("AI-recomputed-1440", [`${card} .tuning-candidate-list`]);
  const verified = await job("#btn-tuning-verify", "独立八种子留出"); const held = verified.result.holdout, locked = verified.result.locked;
  assert.equal(held.length, 16); const seeds = [...new Set(held.map(r => r.seed))]; assert.equal(seeds.length, 8);
  assert.ok(seeds.every(seed => !grid.result.baseline.some(r => r.seed === seed)));
  for (const seed of seeds) assert.deepEqual(held.filter(r => r.seed === seed).map(r => r.values), [BASE, locked]);
  assert.equal(verified.holdoutUsed, true); assert.equal(verified.result.mode, "validated"); assert.deepEqual(locked, computed.result.locked);
  assert.deepEqual(verified.result.search, computed.result.search); assert.equal(verified.accepted, true, verified.result.acceptance?.reason); assert.deepEqual(await config(), before);
  await shot("validated-1440", ["#btn-tuning-apply"]); await click("#btn-tuning-apply"); await waitText("#tuning-status", /参数已应用.*已核对读回/);
  const expected = structuredClone(before); Object.assign(expected.estimators.kalman.params, locked); assert.deepEqual(await config(), expected);
  for (const [key, id] of [["gyroNoiseDps", "kalman-proc"], ["obsNoise", "kalman-obs"]]) {
    assert.deepEqual(await page.evaluate(id => [document.getElementById(id).valueAsNumber, document.querySelector(`[data-num="${id}"]`).valueAsNumber], id), [locked[key], locked[key]]);
  }
  pass("仅应用锁定 ESKF 两参并核对滑杆/数字读回", { locked, holdoutSeeds: seeds });

  phase = "report"; await click("#btn-tuning-export"); await waitText("#tuning-status", /报告已导出/);
  const filename = await until(() => { const files = readdirSync(downloads); return !files.some(f => f.endsWith(".crdownload")) && files.find(f => /^tuning-report-\d+\.json$/.test(f)); }, "真实报告下载");
  const path = join(downloads, filename), bytes = readFileSync(path), saved = JSON.parse(bytes.toString("utf8"));
  assert.equal(saved.restore, "read-only"); assert.equal(saved.buildId, report.build.served.buildId); assert.equal(saved.task.estimator, "kalman");
  assert.equal(saved.holdout.length, 16); assert.deepEqual(saved.locked, locked); assert.equal(saved.acceptance.kind, "locked"); assert.ok(Number.isFinite(Date.parse(saved.review.appliedAtIso))); assert.ok(!bytes.includes(Buffer.from(KEY)));
  assert.deepEqual(saved.task.baseConfig, before); assert.equal(saved.search.length, 16); assert.equal(saved.aiSearch.requestsUsed, 1); assert.equal(saved.aiSearch.candidatesUsed, 4);
  report.download = { path, sha256: sha(bytes), bytes: bytes.length, buildId: saved.buildId };
  const prior = await current(), requestCount = report.requests.length; const input = await page.$("#tuning-report-file"); assert.ok(input);
  try { assert.equal(await input.evaluate(el => el.type), "file"); await input.uploadFile(path); } finally { await input.dispose(); }
  await waitText("#tuning-status", /只读报告已载入/); assert.deepEqual(await config(), expected);
  const { status: oldStatus, ...oldState } = prior, { status: newStatus, ...newState } = await current(); assert.deepEqual(newState, oldState);
  assert.equal(report.requests.length, requestCount); assert.equal(report.upstream.length, 2);
  assert.match(await page.$eval("#tuning-report-view", el => el.textContent), /只读调参报告.*ESKF Q\/R/);
  await shot("report-1440", ["#tuning-history-close"]); await page.setViewport({ width: 760, height: 900 }); await shot("report-760", ["#tuning-history-close"]);
  pass("真实下载与 input.uploadFile 只读导入，不改现场或任务资格");
  const storage = await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage)); assert.ok(!storage.includes(KEY));
  report.finalBuild = await identity(); assert.deepEqual(report.finalBuild.served, report.build.served); assert.equal(await hashFile(exe), report.executable.sha256);
  assert.deepEqual(report.errors, []); pass("首尾构建/可执行文件身份不变，监测刷新起无非预期 console error 或 pageerror");
} catch (error) {
  fail("smoke", error); console.error(`[FAIL] ${phase}: ${error.stack ?? error}`);
  if (page && !page.isClosed()) {
    try {
      report.failureState = await page.evaluate(() => ({
        visibility: document.visibilityState, focused: document.hasFocus(),
        workbenchOpen: document.querySelector("#tuning-workbench")?.open,
        settingsOpen: document.querySelector("#tuning-ai-settings")?.open,
        connectionStatus: document.querySelector("#ai-connection-status")?.textContent,
        controls: ["tuning-estimator", "ai-profile-name", "ai-base-url", "btn-ai-config-save", "btn-ai-test"].map(id => {
          const el = document.getElementById(id); return { id, visible: el?.checkVisibility(), disabled: el?.matches(":disabled") };
        }),
      }));
      console.error(`[state] ${JSON.stringify(report.failureState)}`);
      if (await page.evaluate(() => !document.querySelector("#ai-api-key")?.value)) {
        const path = join(evidence, "failure.png"); await page.screenshot({ path }); report.screenshots.push({ label: "failure", path, visualReview: "pending" });
      } else report.warnings.push({ phase, message: "Key 输入尚未清空，跳过失败截图" });
    } catch (error) { fail("failure-screenshot", error); }
  }
} finally {
  phase = "cleanup"; closing = true;
  const cleanup = async (name, action) => { try { await action(); } catch (error) { fail(name, error); } };
  // Page.close 是该页面的标准 CDP 关闭，触发 window-all-closed；绝不发送 Browser.close。
  let closeRequested = false;
  await cleanup("page-quit", async () => {
    if (page && !page.isClosed() && browser?.connected) {
      await page.close({ runBeforeUnload: true }); closeRequested = true;
    } else if (!report.errors.length) assert.fail("便携程序在探针关闭窗口之前已经离开");
  });
  await cleanup("natural-exit", async () => {
    if (child?.pid && !spawnError) {
      await until(() => exit, "窗口关闭后进程退出", 15000); assert.equal(exit.code, 0);
      if (closeRequested) pass("关闭页面触发自建桌面进程正常退出", exit);
    }
  });
  if (child?.pid && !exit && !spawnError) await cleanup("own-process-tree", async () => {
    report.forcedTermination = true; await promisify(execFile)("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 15000 });
    await until(() => exit, "自建进程树清理", 15000);
  });
  await cleanup("cdp-disconnect", async () => { await browser?.disconnect(); });
  await cleanup("fake-upstream-close", () => close(upstream)); await cleanup("reservation-close", () => close(reservation));
  report.ports = {};
  for (const [name, port] of Object.entries({ app: appPort, cdp: debugPort, fakeUpstream: upstreamPort })) if (port) await cleanup(`${name}-port`, async () => {
    report.ports[name] = { port, listening: null };
    await until(async () => { report.ports[name].listening = await listening(port); return !report.ports[name].listening; }, `${name} 端口 ${port} 释放`, 10000);
  });
  if (!report.errors.length) await cleanup("temporary-files", async () => { for (const dir of [profile, temp]) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); });
  report.outcome = report.errors.length ? "fail" : "pass"; report.exit = exit; report.finishedAt = new Date().toISOString();
  writeFileSync(join(evidence, "summary.json"), JSON.stringify(report, null, 2).split(KEY).join("[redacted-fake-key]") + "\n");
  console.log(JSON.stringify({ outcome: report.outcome, evidence, checks: report.checks.length, errors: report.errors.length, warnings: report.warnings.length, screenshots: report.screenshots.length }));
  process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt); if (report.outcome !== "pass") process.exitCode = 1;
}
