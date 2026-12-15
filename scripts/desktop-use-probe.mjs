// 仅验证已打包的 Windows 便携版：node scripts/desktop-use-probe.mjs [--exe="D:/.../Quaternion-Attitude-...-portable.exe"]
// D3：同种子、同日志改名、成功/取消/失败/重启/损坏；每次启动使用本探针独立 --user-data-dir。
// 不构建、不启动系统浏览器。仅失败场景在复用 Worker 收到留出任务时模拟 error，报告单列。
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from "node:fs";
import { join, resolve, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import puppeteer from "puppeteer-core";
import { register } from "tsx/esm/api";
import { desktopBuild, hashExecutable, verifyDesktopRun } from "./desktop-probe-identity.mjs";
import { testArtifactTempDir } from "./test-artifacts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
assert.equal(process.platform, "win32", "D3 便携版探针仅面向 Windows");
process.env.QUAT_TEST_ARTIFACT_MAX_AGE_MS = "0";
const evidence = testArtifactTempDir("screenshots", "desktop-use-");
const profile = join(evidence, "profile");
const corruptProfile = join(evidence, "corrupt-profile");
const temp = join(evidence, "temp");
const fixtures = join(evidence, "fixtures");
for (const dir of [profile, corruptProfile, temp, fixtures]) mkdirSync(dir);
const ledgerPath = join(profile, "tuning-data-use.json");
const corruptLedgerPath = join(corruptProfile, "tuning-data-use.json");
const report = {
  schema: 1,
  kind: "packaged-desktop-tuning-data-use",
  startedAt: new Date().toISOString(),
  evidence,
  profiles: { normal: profile, corrupt: corruptProfile },
  ledger: { normal: ledgerPath, corrupt: corruptLedgerPath },
  outcome: "incomplete",
  checks: [],
  errors: [],
  warnings: [],
  screenshots: [],
  console: [],
  runs: [],
  interactions: [],
  cancellations: [],
  automationBridge: {
    workerFailure: "仅失败用例在登记后拦截复用 Worker 的留出 start，派发模拟 error，不运行该次留出数值计算。",
    injections: [],
    fixtureSetup: "真实鼠标、键盘与文件选择器。仿真用默认悬停和互补滤波，CSV 为合成静止 IMU 和已知姿态参考。attitudeDemo 仅读取状态。",
  },
  criteria: {
    success: "真实留出通过，选参与留出 ID 均登记。",
    cancel: "留出运行中且已落盘才点击取消，已登记 ID 不退还。",
    failure: "留出已登记后模拟 Worker 故障，未产生验收结果且 ID 不退还。",
    restart: "自然退出再开，成功、取消、失败三组数据均明确提示已使用且不可验证，新数据能通过。",
    renamedLog: "相同日志内容换文件名后，IMU 两种指纹不变并拒绝再次独立验证",
    corruption: "坏 tuning-data-use.json 使独立性判定停止，并显示指定错误提示",
  },
};
let child = null, browser = null, page = null, reservation = null, run = null;
let closing = false, interrupted = false, phase = "startup";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const redact = value => String(value).replace(/(?:api[_-]?key|token|password)\s*[:=]\s*[^,\s}]+/ig, "$1:[redacted]");
const fail = (source, error) => report.errors.push({ phase, source, message: redact(error?.stack ?? error) });
const pass = (name, details = {}) => { report.checks.push({ name, ...details }); console.log(`[PASS] ${name}`); };
const listen = server => new Promise((resolvePort, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolvePort(server.address().port); });
});
const closeServer = server => new Promise((done, reject) => {
  if (!server?.listening) return done();
  server.close(error => error ? reject(error) : done());
  server.closeAllConnections?.();
});
const listening = port => new Promise((done, reject) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", error => error.code === "ECONNREFUSED" ? done(false) : reject(error));
  socket.setTimeout(1000, () => { socket.destroy(); reject(new Error(`端口 ${port} 探测超时`)); });
});
async function until(test, label, timeout = 60000, interval = 100) {
  const end = Date.now() + timeout;
  do {
    if (!closing) assert.ok(!interrupted, "探针被中断");
    const value = await test();
    if (value) return value;
    await delay(interval);
  } while (Date.now() < end);
  assert.fail(`${label} 超时 (${timeout} ms)`);
}
async function released(port) { await until(async () => !await listening(port), `端口 ${port} 释放`, 15000); }
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const textOf = selector => page.$eval(selector, el => el.textContent ?? "");
const visible = selector => page.evaluate(s => {
  const el = document.querySelector(s);
  return Boolean(el && el.checkVisibility());
}, selector);
async function geometry(selector) {
  return page.evaluate(s => {
    const el = document.querySelector(s);
    if (!el) return { selector: s, missing: true };
    const r = el.getBoundingClientRect();
    const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }, scroll = [];
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), boxRect = parent.getBoundingClientRect();
      const box = { left: boxRect.left + parent.clientLeft, top: boxRect.top + parent.clientTop,
        right: boxRect.left + parent.clientLeft + parent.clientWidth,
        bottom: boxRect.top + parent.clientTop + parent.clientHeight };
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { clip.left = Math.max(clip.left, box.left); clip.right = Math.min(clip.right, box.right); }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { clip.top = Math.max(clip.top, box.top); clip.bottom = Math.min(clip.bottom, box.bottom); }
      if (/(auto|scroll)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight + 1) scroll.push(box);
    }
    const d = Math.min(3, r.width / 4, r.height / 4);
    const points = [[r.x + r.width / 2, r.y + r.height / 2], [r.left + d, r.top + d], [r.right - d, r.top + d],
      [r.left + d, r.bottom - d], [r.right - d, r.bottom - d]];
    const samples = points.map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return { x, y, hit: hit?.id || hit?.tagName, matches: Boolean(hit && el.contains(hit)) };
    });
    return { selector: s, rect: r.toJSON(), clip, scroll, samples, viewport: { width: innerWidth, height: innerHeight },
      fullRect: r.width > 0 && r.height > 0 && r.left >= clip.left - 0.5 && r.right <= clip.right + 0.5 &&
        r.top >= clip.top - 0.5 && r.bottom <= clip.bottom + 0.5,
      hits: samples.every(sample => sample.matches) };
  }, selector);
}
async function reach(selector, interactive = false) {
  await until(async () => page.evaluate(([s, active]) => {
    const el = document.querySelector(s);
    return Boolean(el && el.checkVisibility() && (!active || !el.matches(":disabled")));
  }, [selector, interactive]), `${selector} 可${interactive ? "交互" : "见"}`);
  for (let i = 0; i < 30; i++) {
    const g = await geometry(selector);
    if (g.fullRect && g.hits) return g;
    const box = g.scroll?.find(item => item.bottom > 0 && item.top < g.viewport.height);
    assert.ok(box, `${selector} 被裁剪或遮挡：${JSON.stringify(g)}`);
    const y = (Math.max(0, box.top) + Math.min(g.viewport.height, box.bottom)) / 2;
    await page.mouse.move(Math.min(g.viewport.width - 20, box.right - 24), y);
    await page.mouse.wheel({ deltaY: Math.max(-650, Math.min(650, g.rect.y + g.rect.height / 2 - y)) });
    await delay(100);
  }
  assert.fail(`${selector} 滚动后仍不能五点命中`);
}
async function click(selector) {
  const g = await reach(selector, true);
  report.interactions.push({ phase, ...g });
  await page.mouse.click(g.rect.x + g.rect.width / 2, g.rect.y + g.rect.height / 2);
}
async function select(selector, value) {
  const values = await page.$eval(selector, el => [...el.options].filter(option => !option.disabled).map(option => option.value));
  assert.ok(values.includes(value), `${selector} 缺少 ${value}`);
  await click(selector);
  await page.keyboard.press("Home");
  for (let i = 0; i < values.indexOf(value); i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await until(() => page.$eval(selector, (el, expected) => el.value === expected, value), `${selector} 选择 ${value}`);
}
async function shot(label, selectors = ["#tuning-status"]) {
  const geometries = [];
  for (const selector of selectors) {
    const g = await geometry(selector);
    assert.ok(!g.missing && g.fullRect && g.hits, `${label}: ${JSON.stringify(g)}`);
    geometries.push(g);
  }
  const path = join(evidence, `${String(report.screenshots.length + 1).padStart(2, "0")}-${label}.png`);
  await page.screenshot({ path, fullPage: false });
  report.screenshots.push({ phase, label, path, sha256: sha(readFileSync(path)), viewport: page.viewport(), geometries, visualReview: "pending coordinator per-image Read" });
  console.log(`[shot] ${path}`);
}
function splitmixSeeds(baseSeed, count = 5) {
  const out = [];
  let x = baseSeed >>> 0;
  for (let i = 0; i < count; i++) {
    x = (x + 0x9e3779b9) >>> 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
    out.push((z ^ (z >>> 15)) >>> 0);
  }
  return { search: out.slice(0, 3).map(seed => `seed:${seed}`), holdout: out.slice(3).map(seed => `seed:${seed}`) };
}
function readLedger(path = ledgerPath) {
  assert.ok(existsSync(path), `用途记录不存在：${path}`);
  const raw = readFileSync(path, "utf8");
  const value = JSON.parse(raw);
  assert.equal(Object.keys(value).sort().join(","), "ids,version", "用途记录顶层字段必须固定");
  assert.equal(value.version, 1, "用途记录 version 必须为 1");
  assert.ok(Array.isArray(value.ids), "用途记录 ids 必须是数组");
  assert.ok(value.ids.every(id => typeof id === "string" && /^(seed:[0-9]+|imu(?:-us)?:[0-9a-f]{64})$/.test(id)), "用途记录含非法 ID");
  assert.equal(new Set(value.ids).size, value.ids.length, "用途记录不得重复登记");
  return { ...value, raw, sha256: sha(raw) };
}
function assertLedgerHas(expected, label, path = ledgerPath) {
  const ledger = readLedger(path);
  for (const id of expected) assert.ok(ledger.ids.includes(id), `${label} 缺少 ${id}`);
  return ledger;
}
function assertLedgerLacks(expected, label, path = ledgerPath) {
  const ledger = readLedger(path);
  for (const id of expected) assert.ok(!ledger.ids.includes(id), `${label} 不应登记 ${id}`);
  return ledger;
}
async function prepareSimulation(seed) {
  if (await page.$eval("#tuning-workbench", el => el.open)) await click("#btn-tuning-close");
  if (await page.evaluate(() => window.attitudeDemo.experiment.site().playing)) await click("#btn-pause");
  const field = "#experiment-seed";
  if (await page.$eval(field, el => el.valueAsNumber) !== seed) {
    if (!await visible(field)) await click("#sec-algo .panel-toggle");
    await click(field);
    await page.keyboard.down("Control"); await page.keyboard.press("KeyA"); await page.keyboard.up("Control");
    await page.keyboard.type(String(seed)); await page.keyboard.press("Tab");
  }
  const config = await page.evaluate(() => window.attitudeDemo.experiment.config(10));
  assert.equal(config.seed, seed); assert.equal(config.scenario, "hover");
  assert.equal(config.estimators.comp.params.alpha, 1);
  await click("#btn-tuning-open");
  await until(() => page.$eval("#tuning-workbench", el => el.open), "调参工作台打开");
  if (await page.$eval("#tuning-estimator", el => el.value) !== "comp") await select("#tuning-estimator", "comp");
  assert.equal(await page.$eval("#tuning-source", el => el.value), "simulation");
}
async function upload(role, path) {
  const button = role === "search" ? "#btn-tuning-search-log" : "#btn-tuning-holdout-log";
  const [chooser] = await Promise.all([page.waitForFileChooser(), click(button)]);
  await chooser.accept([path]);
  const prefix = role === "search" ? "选参日志已载入" : "留出日志已载入";
  await until(async () => {
    const status = await textOf("#tuning-status");
    assert.doesNotMatch(status, /日志导入失败/);
    return status.startsWith(prefix) && status.includes("含姿态参考");
  }, `${role} 日志载入`);
}
async function configureRecorded(search, holdout) {
  if (await page.$eval("#tuning-source", el => el.value) !== "recorded-imu") {
    await select("#tuning-source", "recorded-imu");
    await upload("search", search.path);
    await click("#tuning-truth-confirm");
    assert.equal(await page.$eval("#tuning-evaluation", el => el.value), "physical");
  }
  await upload("holdout", holdout);
  assert.equal(await page.$eval("#tuning-holdout-independent", el => el.checked), false);
  await click("#tuning-holdout-independent");
  assert.equal(await page.$eval("#tuning-holdout-independent", el => el.checked), true);
  assert.doesNotMatch(await textOf("#tuning-log-status"), /与选参输入相同|拒收/);
}
async function waitJobDone(previous, label, timeout = 600000) {
  return until(async () => {
    const state = await current();
    return state.jobId > previous && !state.running ? state : false;
  }, label, timeout);
}
async function runGrid() {
  const before = await current();
  await click("#btn-tuning-run");
  const state = await waitJobDone(before.jobId, "本地对照完成");
  assert.equal(state.jobId, before.jobId + 1);
  assert.match(state.status, /^对照完成/);
  assert.ok(state.result?.locked, `本地对照应锁定候选：${state.status}`);
  assert.equal(state.result.buildId, run.build.buildId);
  assert.equal(state.result.evaluation, "physical");
  assert.equal(state.holdoutUsed, false);
  assert.equal(state.accepted, false);
  assert.deepEqual(state.result.holdout, []);
  assert.equal(state.result.acceptance, null);
  return state;
}
async function verifyCurrent(outcome, ids) {
  const before = await current(), jobId = before.jobId + 1;
  assertLedgerLacks(ids, "留出开始前");
  assert.ok(await visible("#btn-tuning-verify"), `独立留出入口不可见：${await textOf("#tuning-verdict")}`);
  // 网格已完成，面板会复用其 Worker。仅拦截本次留出 postMessage，登记、取消及成功均走生产路径。
  const injection = outcome === "failure" ? await page.evaluateHandle(expected => {
    const proto = Worker.prototype, original = proto.postMessage;
    const probe = { hit: null, restore: () => { proto.postMessage = original; } };
    proto.postMessage = function (message, ...rest) {
      if (message?.type !== "start" || message.jobId !== expected || !message.verifyCandidate) {
        return original.call(this, message, ...rest);
      }
      probe.restore();
      const state = window.attitudeDemo.tuning.state();
      probe.hit = { jobId: message.jobId, source: message.task.source, running: state.running, holdoutUsed: state.holdoutUsed };
      queueMicrotask(() => this.dispatchEvent(new ErrorEvent("error", { message: "D3 simulated worker failure" })));
    };
    return probe;
  }, jobId) : null;
  try {
    await click("#btn-tuning-verify");
    if (outcome === "cancel") {
      const started = await until(async () => {
        const s = await page.evaluate(() => {
          const { jobId, running, holdoutUsed, status } = window.attitudeDemo.tuning.state();
          return { jobId, running, holdoutUsed, status };
        });
        assert.ok(s.jobId < jobId || s.running, `取消前已结束：${s.status}`);
        return s.jobId === jobId && s.holdoutUsed && s;
      }, "留出已登记且仍在运行", 30000, 10);
      const disk = assertLedgerHas(ids, "点击取消前");
      await click("#btn-tuning-cancel");
      report.cancellations.push({ phase, ...started, ids, ledgerSha256: disk.sha256 });
    }
    const state = await waitJobDone(before.jobId, "留出终态");
    assert.equal(state.jobId, jobId);
    assert.equal(state.holdoutUsed, true, state.status);
    assert.deepEqual(state.result?.locked, before.result.locked);
    assert.equal(await visible("#btn-tuning-verify"), false);
    if (injection) {
      const hit = await injection.evaluate(probe => probe.hit);
      report.automationBridge.injections.push({ phase, ...hit });
      assert.deepEqual(hit, { jobId, source: await page.$eval("#tuning-source", el => el.value), running: true, holdoutUsed: true });
    }
    if (outcome === "success") {
      assert.match(state.status, /^验证完成/);
      assert.equal(state.result.acceptance?.kind, "locked", state.status);
      assert.equal(state.accepted, true);
      assert.equal(state.result.holdout.length, ids[0].startsWith("seed:") ? 4 : 2);
      assert.ok(state.result.holdout.every(r => r.run.termination.reason === "completed"));
      if (ids[0].startsWith("seed:")) assert.deepEqual(state.result.holdout.map(r => `seed:${r.seed}`), ids.flatMap(id => [id, id]));
    } else {
      assert.match(state.status, outcome === "cancel" ? /^已取消/ : /^调参失败：Worker 执行失败/);
      assert.match(state.status, /留出已登记使用/);
      assert.equal(state.accepted, false);
      assert.equal(await visible("#btn-tuning-apply"), false);
      assert.equal(state.result.acceptance, null);
      assert.deepEqual(state.result.holdout, []);
    }
    const disk = assertLedgerHas(ids, `${phase} 留出结束后`);
    pass(phase, { jobId, outcome, status: state.status, holdoutIds: ids, ledgerSha256: disk.sha256,
      accepted: state.accepted, holdoutUsed: state.holdoutUsed, acceptance: state.result.acceptance });
    await shot(phase, ["#tuning-status", "#tuning-verdict"]);
  } finally {
    if (injection) { await injection.evaluate(probe => probe.restore()); await injection.dispose(); }
  }
}
function makeLog(marker, bias, parseImuCsv) {
  const path = join(fixtures, `${marker}.csv`);
  const lines = ["# imu=raw", `# fixture=desktop-use-${marker}`, "t_s,gyro_x_dps,gyro_y_dps,gyro_z_dps,accel_x_ms2,accel_y_ms2,accel_z_ms2,mag_x_ut,mag_y_ut,mag_z_ut,truth_qw,truth_qx,truth_qy,truth_qz"];
  // 取消用较长的真实留出，给 UI 足够的操作时间。选参仅 251 帧。
  const count = marker === "cancel" ? 2001 : 251;
  for (let i = 0; i < count; i++) lines.push(`${(i * 0.02).toFixed(6)},${bias},0,0,0,0,9.80665,32.803,0,37.735,1,0,0,0`);
  const text = `${lines.join("\n")}\n`;
  writeFileSync(path, text, { flag: "wx" });
  const { frames, hasTruth } = parseImuCsv(text);
  assert.equal(frames.length, count); assert.equal(hasTruth, true);
  // 夹具时间轴单调且从 0 开始，分别比对微秒和旧毫秒指纹。
  const fingerprint = time => sha(JSON.stringify(frames.map(f => [time(f.tMs), f.gyroDps, f.accelMs2, f.magUt, f.hasMag, f.gyroValid, f.accelValid])));
  const ids = [`imu-us:${fingerprint(ms => Math.round(ms * 1000))}`, `imu:${fingerprint(ms => ms)}`];
  const renamed = join(fixtures, `renamed-${marker}.csv`);
  copyFileSync(path, renamed);
  const sha256 = sha(readFileSync(path)), renamedSha256 = sha(readFileSync(renamed));
  assert.equal(sha256, renamedSha256);
  return { path, renamed, sha256, renamedSha256, count, bias, ids };
}
async function startApp(label, userDataDir) {
  assert.ok(!child && !interrupted && !report.errors.length, "上次运行未正常结束，停止重启");
  phase = `start:${label}`;
  const ports = {};
  reservation = createServer();
  ports.cdp = await listen(reservation);
  await closeServer(reservation); reservation = null;
  const env = { ...process.env, TEMP: temp, TMP: temp, APPDATA: userDataDir, LOCALAPPDATA: userDataDir };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|TUNING_AI_.*|OPENAI_.*)$/i.test(key)) delete env[key];
  const exe = report.executable.path;
  child = spawn(exe, [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${ports.cdp}`, "--remote-debugging-address=127.0.0.1", "--disable-background-networking"],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  run = { label, profile: userDataDir, pid: child.pid, ports, stdout: "", stderr: "" };
  report.runs.push(run);
  let spawnError = null;
  const own = run;
  child.once("error", error => { spawnError = error; own.spawnError = error.message; });
  child.once("exit", (code, signal) => { own.exit = { code, signal }; });
  child.once("close", () => { own.closed = true; });
  for (const stream of ["stdout", "stderr"]) child[stream].on("data", bytes => { own[stream] = (own[stream] + bytes.toString()).slice(-65536); });
  const version = await until(async () => {
    if (spawnError) throw spawnError;
    if (run.exit) assert.fail(`便携版提前退出：${JSON.stringify(run.exit)}`);
    try {
      const response = await fetch(`http://127.0.0.1:${ports.cdp}/json/version`, { signal: AbortSignal.timeout(1000) });
      return response.ok ? response.json() : false;
    } catch { return false; }
  }, "Electron CDP", 90000);
  const endpoint = new URL((await version).webSocketDebuggerUrl);
  assert.equal(Number(endpoint.port), ports.cdp);
  assert.ok(["127.0.0.1", "localhost"].includes(endpoint.hostname));
  browser = await puppeteer.connect({ browserWSEndpoint: endpoint.href, defaultViewport: null, protocolTimeout: 60000 });
  const cdp = await browser.target().createCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  await cdp.detach();
  const browserPid = processInfo.find(item => item.type === "browser")?.id;
  assert.ok(Number.isSafeInteger(browserPid) && browserPid > 0, "CDP 未报告浏览器进程");
  run.browserPid = browserPid;
  if (browserPid !== child.pid) {
    const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${browserPid}').ParentProcessId`], { windowsHide: true, timeout: 15000 });
    assert.equal(Number(stdout.trim()), child.pid, "CDP 进程不属于本探针启动的便携版");
  }
  const target = await browser.waitForTarget(item => item.type() === "page" && /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(item.url()), { timeout: 60000 });
  page = await target.page();
  assert.ok(page);
  page.setDefaultTimeout(60000);
  await until(() => page.evaluate(() => document.readyState === "complete" && !!window.attitudeDemo?.build().buildId), "桌面首屏就绪");
  await page.setViewport({ width: 1440, height: 960 });
  run.build = await page.evaluate(() => window.attitudeDemo.build());
  await verifyDesktopRun(root, report.build, new URL(page.url()).origin, run.build);
  page.on("console", message => {
    const entry = { phase, type: message.type(), text: redact(message.text()), location: message.location() };
    report.console.push(entry);
    if (message.type() === "error") fail("console", message.text());
    if (["warn", "warning"].includes(message.type())) report.warnings.push(entry);
  });
  page.on("pageerror", error => fail("pageerror", error));
  page.on("error", error => fail("renderer", error));
  await page.setRequestInterception(true);
  const origin = await until(() => page.url().startsWith("http") ? new URL(page.url()).origin : false, "桌面页面 origin");
  run.origin = origin; ports.app = Number(new URL(origin).port);
  page.on("request", request => {
    const url = new URL(request.url());
    const allowed = ["data:", "blob:"].includes(url.protocol) || url.origin === origin;
    if (!allowed) fail("external-request", request.url());
    void (allowed ? request.continue() : request.abort()).catch(error => { if (!closing) fail("request-interception", error); });
  });
  page.on("response", response => { if (response.status() >= 400 && !closing) fail("http", `${response.status()} ${response.url()}`); });
  await until(() => page.evaluate(() => document.readyState === "complete" && !!window.attitudeDemo?.build().buildId), "桌面首屏就绪");
  pass(`${label}：独立进程、CDP 与网页就绪`, { pid: child.pid, browserPid, origin });
}
async function stopApp() {
  if (!child) return;
  closing = true;
  run.closing = true;
  try {
    if (page && !page.isClosed() && browser?.connected) await page.close({ runBeforeUnload: true });
    await until(() => run.exit && run.closed, "便携版自然退出", 30000);
    assert.deepEqual(run.exit, { code: 0, signal: null });
  } catch (error) {
    fail("natural-close", error);
    if (child.pid && !run.exit && !run.spawnError) {
      run.forcedTermination = true;
      try { await promisify(execFile)("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 15000 }); } catch (killError) { fail("own-process-tree", killError); }
      await until(() => run.exit, "本探针进程树退出", 30000).catch(killError => fail("own-process-tree-wait", killError));
    }
  }
  try { await browser?.disconnect(); } catch (error) { fail("cdp-disconnect", error); }
  for (const port of Object.values(run.ports)) await released(port).catch(error => fail(`port-${port}`, error));
  run.naturalExit = Boolean(run.closed && run.exit?.code === 0 && !run.forcedTermination);
  child = null; browser = null; page = null; run = null; closing = false;
}
function expectedErrorText() {
  return /数据用途记录损坏或无法读写，已停止独立性判定。请检查 tuning-data-use\.json 后重启桌面版。/;
}
async function assertBlocked(pattern, ids) {
  const state = await current(), verdict = await textOf("#tuning-verdict");
  assert.match(verdict, pattern);
  assert.ok(state.result?.locked && !state.running && !state.accepted && !state.holdoutUsed);
  assert.equal(state.result.acceptance, null);
  assert.deepEqual(state.result.holdout, []);
  assert.equal(await visible("#btn-tuning-verify"), false);
  assert.equal(await visible("#btn-tuning-apply"), false);
  assert.equal(await visible("#tuning-data-error"), !ids);
  const message = await textOf("#tuning-data-error");
  if (ids) assertLedgerHas(ids, phase);
  else {
    assert.match(message, expectedErrorText());
    assert.doesNotMatch(verdict, /已使用/);
  }
  await shot(phase, ["#tuning-verdict", ids ? "#tuning-status" : "#tuning-data-error"]);
  pass(phase, { jobId: state.jobId, ids, verdict, message, verifyVisible: false, applyVisible: false });
}
function parseArgs() {
  const args = process.argv.slice(2);
  assert.ok(args.length <= 1 && args.every(arg => arg.startsWith("--exe=") && arg.length > 6), "仅接受 --exe=便携版路径");
  if (args[0]) return resolve(args[0].slice(6));
  const dirs = [join(root, "release-desktop"), join(root, "dist")] .filter(existsSync);
  const candidates = dirs.flatMap(dir => readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && /portable\.exe$/i.test(entry.name)).map(entry => join(dir, entry.name)));
  assert.equal(candidates.length, 1, `请用 --exe= 指定唯一便携版 EXE；自动发现 ${candidates.length} 个`);
  return resolve(candidates[0]);
}
function setupCorruptFixture() {
  assert.ok(!existsSync(corruptLedgerPath));
  writeFileSync(corruptLedgerPath, "{\n", { encoding: "utf8", flag: "wx" });
  assert.equal(readFileSync(corruptLedgerPath, "utf8"), "{\n");
}
const interrupt = () => { interrupted = true; fail("signal", "SIGINT/SIGTERM：保留 evidence 现场"); };
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
try {
  const exe = parseArgs();
  assert.ok(existsSync(exe), `找不到便携版 EXE：${exe}`);
  assert.match(basename(exe), /portable\.exe$/i, "目标必须是 Windows portable EXE");
  report.build = desktopBuild(root);
  report.executable = { path: exe, sha256: await hashExecutable(exe) };

  const outcomes = ["success", "cancel", "failure", "fresh"];
  const unregister = register();
  try {
    const { tuningSeedGroups } = await import("../src/core/tuning-spec.ts");
    const { parseImuCsv } = await import("../src/core/replay.ts");
    report.fixtures = { search: makeLog("search", 1.3, parseImuCsv), cases: outcomes.map((outcome, i) => {
      const seed = 24301 + i, ids = splitmixSeeds(seed);
      const { searchSeeds, holdoutSeeds } = tuningSeedGroups(seed, "comp");
      assert.deepEqual(ids, { search: searchSeeds.map(s => `seed:${s}`), holdout: holdoutSeeds.map(s => `seed:${s}`) },
        `splitmixSeeds 必须等于生产 tuningSeedGroups(${seed}, comp)`);
      return { outcome, seed, ids, log: makeLog(outcome, [1.5, 1.7, 1.9, 2.1][i], parseImuCsv) };
    }) };
  } finally { unregister(); }
  const { search, cases } = report.fixtures;
  const used = cases.slice(0, 3), fresh = cases[3];
  const expected = rows => [...search.ids, ...rows.flatMap(c => [...c.ids.search, ...c.ids.holdout, ...c.log.ids])].sort();
  const checkpoint = rows => {
    const disk = readLedger();
    assert.deepEqual([...disk.ids].sort(), expected(rows), "仅允许本批次的种子和日志指纹，不能包含文件名或采样数据");
    return { ids: disk.ids, sha256: disk.sha256 };
  };
  pass("探针分组与生产 tuningSeedGroups 一致", { seeds: cases.map(c => c.seed) });
  assert.ok(!existsSync(ledgerPath));
  await startApp("register", profile);
  for (const { outcome, seed, ids } of used) {
    phase = `seed-${outcome}`;
    await prepareSimulation(seed);
    const state = await runGrid();
    assert.deepEqual(state.result.baseline.map(r => `seed:${r.seed}`), ids.search);
    assertLedgerHas(ids.search, phase);
    await verifyCurrent(outcome, ids.holdout);
  }
  for (const { outcome, log } of used) {
    phase = `log-${outcome}`;
    await configureRecorded(search, log.path);
    await runGrid(); assertLedgerHas(search.ids, phase);
    await verifyCurrent(outcome, log.ids);
  }
  await stopApp();
  report.ledger.afterExit = checkpoint(used);

  await startApp("restart", profile);
  report.ledger.afterRestart = checkpoint(used);
  for (const { outcome, seed, ids } of cases) {
    phase = `restart-seed-${outcome}`;
    await prepareSimulation(seed);
    const state = await runGrid();
    assert.deepEqual(state.result.baseline.map(r => `seed:${r.seed}`), ids.search);
    assertLedgerHas(ids.search, phase);
    if (outcome === "fresh") await verifyCurrent("success", ids.holdout);
    else await assertBlocked(/验证种子已使用/, ids.holdout);
  }
  phase = "stale-after-validation";
  const validated = await current();
  assert.ok(validated.accepted);
  await prepareSimulation(fresh.seed + 1);
  const stale = await current();
  assert.equal(stale.jobId, validated.jobId);
  assert.equal(stale.accepted, false);
  assert.equal(await visible("#btn-tuning-apply"), false);
  assert.match(stale.status, /配置已变化/);
  assert.deepEqual(stale.result.acceptance, validated.result.acceptance);
  const verdict = await textOf("#tuning-verdict");
  assert.match(verdict, /历史.*过期/);
  assert.doesNotMatch(await textOf("#tuning-result"), /留出通过|可应用/);
  await shot(phase);
  pass(phase, { status: stale.status, verdict, seed: fresh.seed + 1 });
  for (const { outcome, log } of cases) {
    phase = `restart-log-${outcome}`;
    await configureRecorded(search, outcome === "fresh" ? log.path : log.renamed);
    // 同一已锁定候选依次更换留出日志，每次都须重新勾选独立性。
    if (outcome === "success") await runGrid();
    if (outcome === "fresh") await verifyCurrent("success", log.ids);
    else await assertBlocked(/验证数据已使用/, log.ids);
  }
  await stopApp();
  report.ledger.afterFresh = checkpoint(cases);

  setupCorruptFixture();
  await startApp("corrupt-ledger", corruptProfile);
  phase = "corrupt-seed";
  await prepareSimulation(fresh.seed);
  await runGrid(); await assertBlocked(/只能探索/);
  phase = "corrupt-log";
  await configureRecorded(search, fresh.log.path);
  await runGrid(); await assertBlocked(/只能探索/);
  await stopApp();
  assert.equal(readFileSync(corruptLedgerPath, "utf8"), "{\n", "坏用途记录不得被覆写");
  assert.deepEqual(checkpoint(cases), report.ledger.afterFresh);
  pass("损坏夹具保留，正常目录记录未改变");
  assert.deepEqual(desktopBuild(root), report.build, "验收结束时桌面构建发生变化");
  assert.equal(await hashExecutable(exe), report.executable.sha256, "验收期间便携版 EXE 发生变化");
} catch (error) {
  fail("probe", error);
  console.error(`[FAIL] ${phase}: ${redact(error?.stack ?? error)}`);
} finally {
  if (child) await stopApp();
  report.outcome = report.errors.length ? "fail" : "pass";
  report.finishedAt = new Date().toISOString();
  const summary = join(evidence, "desktop-use-probe.json");
  writeFileSync(summary, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ outcome: report.outcome, summary, evidence, checks: report.checks.length,
    errors: report.errors.length, screenshots: report.screenshots.length, runs: report.runs.length }));
  if (report.errors.length) process.exitCode = 1;
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
