// 只验已打包程序：node scripts/desktop-lifecycle-probe.mjs [--exe="D:/安装目录/Quaternion Attitude.exe"]
// 默认 win-unpacked；不构建、只连本机假上游、不启动系统浏览器，只清理自己 spawn 的进程树。
// 四次启动复用同一 Electron userData；截图须主代理逐图 Read，不能把几何通过当作人工复核。
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { extractFile } from "@electron/asar";
import puppeteer from "puppeteer-core";
import { testArtifactTempDir } from "./test-artifacts.mjs";
import { sourceDigest } from "./source-digest.mjs";
import { distHashOf, readProvenance } from "./build-provenance.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
assert.equal(process.platform, "win32", "仅面向 Windows 已安装或 win-unpacked 程序");
process.env.QUAT_TEST_ARTIFACT_MAX_AGE_MS = "0"; // 不顺带清理其他任务。
assert.match(resolve(process.env.QUAT_TEST_ARTIFACT_ROOT ?? "D:/test-artifacts/quaternion-attitude"), /^D:[\\/]/i);
const evidence = testArtifactTempDir("contracts", "desktop-lifecycle-");
const profile = join(evidence, "profile"), temp = join(evidence, "temp");
for (const dir of [profile, temp]) mkdirSync(dir);
const fixtures = [
  { label: "A", name: "Lifecycle service A", key: "desktop-lifecycle-only-fake-key-A", path: "/service-a/v1",
    model: "lifecycle-model-a", models: ["lifecycle-model-a", "lifecycle-model-a-common"] },
  { label: "B", name: "Lifecycle service B", key: "desktop-lifecycle-only-fake-key-B", path: "/service-b/openai/v1",
    model: "lifecycle-model-b", models: ["lifecycle-model-b", "lifecycle-model-b-common"] },
];
const secrets = new Set(fixtures.map(item => item.key));
const redact = value => [...secrets].reduce((text, secret) => text.split(secret).join("[redacted]"), String(value));
// 与 desktop/main.mjs 的 createProfileStore(filePath) 一致；不扫描或猜测其他用户目录。
const encryptedFile = join(profile, "ai-profiles.enc");
const report = { schema: 2, kind: "packaged-desktop-lifecycle", evidence, profile, startedAt: new Date().toISOString(),
  outcome: "incomplete", checks: [], errors: [], runs: [], upstream: [], requests: [], expectedConsole: [], console: [], navigation: [],
  screenshots: [], interactions: [], quietWindows: [], sessions: [], storage: [], intentionalPosts: [],
  fakeUpstreamOnly: true, viewportMethod: "CDP emulation", visualReview: "pending coordinator per-image Read" };
let exe, archive, expectedBuild, run, child, browser, page, trap, reservation, explicitTest, mutation;
let interrupted = false, cleaning = false, phase = "preflight";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const hashFile = async path => { const h = createHash("sha256"); for await (const bytes of createReadStream(path)) h.update(bytes); return h.digest("hex"); };
const fail = (source, error) => report.errors.push({ phase, source, message: redact(error?.stack ?? error) });
const pass = (name, details = {}) => { report.checks.push({ name, ...details }); console.log(`[PASS] ${name}`); };
const listen = server => new Promise((done, reject) => {
  server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(server.address().port); });
});
const close = server => new Promise((done, reject) => {
  if (!server?.listening) return done();
  server.close(error => error ? reject(error) : done()); server.closeAllConnections();
});
const listening = port => new Promise((done, reject) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", error => error.code === "ECONNREFUSED" ? done(false) : reject(error));
  socket.setTimeout(1000, () => { socket.destroy(); reject(new Error(`端口 ${port} 探测超时`)); });
});
async function until(test, label, timeout = 15000) {
  const end = Date.now() + timeout;
  do { assert.ok(cleaning || !interrupted, "测试被中断"); const value = await test(); if (value) return value; await delay(100); } while (Date.now() < end);
  assert.fail(`${label} 超时 (${timeout} ms)`);
}
async function released(port) { await until(async () => !await listening(port), `端口 ${port} 释放`); }
const ready = () => page.waitForFunction(() => document.readyState === "complete" && !!window.attitudeDemo?.build().buildId);
const enabled = selector => page.waitForFunction(s => { const el = document.querySelector(s); return el?.checkVisibility() && !el.matches(":disabled"); }, {}, selector);
// 与 desktop-smoke 相同：检查完整矩形、祖先裁剪，以及中心/四角实际命中；仅用真实滚轮调整。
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
      hits: samples.every(point => point.matches) };
  }, selector);
}
async function reach(selector) {
  await page.waitForSelector(selector, { visible: true });
  for (let i = 0; i < 30; i++) {
    const g = await geometry(selector);
    if (g.fullRect && g.hits) { report.interactions.push({ phase, ...g }); return g; }
    const box = g.scroll?.find(b => b.bottom > 0 && b.top < g.viewport.height);
    assert.ok(box, `${selector} 被裁剪或遮挡：${JSON.stringify(g)}`);
    const y = (Math.max(0, box.top) + Math.min(g.viewport.height, box.bottom)) / 2;
    await page.mouse.move(Math.min(g.viewport.width - 20, box.right - 24), y);
    await page.mouse.wheel({ deltaY: Math.max(-650, Math.min(650, g.rect.y + g.rect.height / 2 - y)) }); await delay(100);
  }
  assert.fail(`${selector} 滚动后仍不能五点命中`);
}
async function click(selector) { await enabled(selector); const g = await reach(selector); await page.mouse.click(g.rect.x + g.rect.width / 2, g.rect.y + g.rect.height / 2); }
async function fill(selector, text) {
  await click(selector); await page.keyboard.down("Control"); await page.keyboard.press("KeyA"); await page.keyboard.up("Control"); await page.keyboard.type(text);
  assert.ok(await page.$eval(selector, (el, value) => el.value === value, text), `${selector} 输入读回不一致`);
}
async function select(selector, value) {
  const values = await page.$eval(selector, el => [...el.options].filter(option => !option.disabled).map(option => option.value));
  assert.ok(values.includes(value), `${selector} 缺少目标选项`);
  await click(selector); await page.keyboard.press("Home");
  for (let i = 0; i < values.indexOf(value); i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForFunction((s, value) => { const el = document.querySelector(s); return !el.disabled && el.value === value; }, {}, selector, value);
}
async function shot(label, selectors) {
  assert.equal(await page.$eval("#ai-api-key", el => el.value), "", "截图前 Key 输入必须为空");
  await reach(selectors.at(-1)); await reach(selectors[0]);
  const geometries = [];
  for (const selector of selectors) { const g = await geometry(selector); assert.ok(g.fullRect && g.hits, `${label}: ${JSON.stringify(g)}`); geometries.push(g); }
  const path = join(evidence, `${String(report.screenshots.length + 1).padStart(2, "0")}-${label}.png`);
  await page.screenshot({ path, fullPage: false });
  report.screenshots.push({ label, path, sha256: sha(readFileSync(path)), viewport: page.viewport(), geometries, visualReview: "pending" });
  console.log(`[shot] ${path}`);
}
function noKeys(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok(fixtures.every(item => !text.includes(item.key)), `${label} 泄露了夹具 Key`);
  assert.ok(!/"(?:desktopApiToken|x-quat-desktop-auth)"/i.test(text), `${label} 回传了桌面认证信息`);
}
async function sessionState() {
  const value = await page.evaluate(async () => { const r = await fetch("/api/ai/session", { cache: "no-store" }); if (!r.ok) throw new Error(`session HTTP ${r.status}`); return r.json(); });
  if (value.token) secrets.add(value.token);
  noKeys(value, "session"); return value;
}
async function checkDesktopAuthorization(item) {
  const before = await sessionState(); // 页面沿用 fetch，由 Electron 主进程的请求钩子认证。
  assert.equal(before.activeProfileId, item.id);
  const encryptedBefore = readFileSync(encryptedFile);
  const requests = [
    ["/api/ai/session", { method: "GET" }],
    ["/api/ai/config", {
      method: "POST", headers: { "content-type": "application/json", "x-tuning-session": before.token },
      body: JSON.stringify({ profileId: item.id, baseUrl: item.baseUrl, model: "never-save-lifecycle-fixture" }),
    }],
  ];
  for (const [path, init] of requests) for (const auth of [{}, { "x-quat-desktop-auth": "0".repeat(64) }]) {
    const response = await fetch(`${run.origin}${path}`, {
      ...init, headers: { origin: run.origin, ...init.headers, ...auth }, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 403, `${path} 必须拒绝没有有效桌面认证的 Node 直连`);
    let denied;
    try { denied = await response.json(); } catch { assert.fail(`${path} 拒绝响应不是有效 JSON`); }
    assert.ok(denied?.error === "desktop_auth" && denied.forwarded === false && typeof denied.message === "string" &&
      Object.keys(denied).length === 3, `${path} 只能返回 desktop_auth 拒绝信息`);
    assert.ok(!/[0-9a-f]{64}/i.test(denied.message) && before.profiles.every(profile =>
      [profile.id, profile.name, profile.baseUrl, profile.model].every(value => !denied.message.includes(value))),
    `${path} 拒绝响应不得透露令牌或配置`);
    noKeys(denied, path);
  }
  assert.deepEqual(await sessionState(), before, "Node 直连不得改变窗口的令牌、配置或测试状态");
  assert.ok(readFileSync(encryptedFile).equals(encryptedBefore), "Node 直连不得改写配置密文");
}
async function settings() {
  if (!await page.$eval("#btn-tuning-close", el => el.checkVisibility())) await click("#btn-tuning-open");
  if (!await page.$eval("#tuning-ai-settings", el => el.open)) await click("#tuning-ai-settings summary");
  await page.waitForFunction(() => !document.querySelector("#ai-base-url")?.disabled && /尚未配置|已配置|测试通过/.test(document.querySelector("#ai-connection-status")?.textContent ?? ""));
}
const publicProfile = item => ({ id: item.id, name: item.name, baseUrl: item.baseUrl, model: item.model, models: [...item.models], hasKey: true });
async function expectProfiles(items, active, tested = false) {
  await enabled("#ai-base-url");
  const state = await sessionState();
  assert.equal(state.persistence, "encrypted", "真实 Electron 必须可用加密持久化，不能降级 session/unavailable");
  assert.equal(state.storageError, undefined); assert.equal(state.capabilities?.profiles, true);
  assert.deepEqual(state.profiles, items.map(publicProfile));
  assert.equal(state.activeProfileId, active?.id ?? null);
  for (const [key, value] of Object.entries({ configured: !!active, hasKey: !!active, model: active?.model ?? null,
    baseUrl: active?.baseUrl ?? "", upstreamHost: active ? new URL(active.baseUrl).host : null, tested })) assert.equal(state[key], value, key);
  assert.equal(typeof state.token, "string"); assert.ok(state.token.length > 0);
  assert.ok(Number.isSafeInteger(state.revision) && state.revision >= 0);
  const ui = await page.evaluate(() => {
    const field = id => document.getElementById(id), options = id => [...field(id).options].map(option => ({ value: option.value, text: option.textContent }));
    return { selected: field("ai-profile").value, profiles: options("ai-profile").filter(option => option.value),
      name: field("ai-profile-name").value, baseUrl: field("ai-base-url").value, model: field("ai-model").value,
      models: field("ai-models").value, modelChoice: field("ai-model-select").value, modelOptions: options("ai-model-select").map(option => option.value),
      key: field("ai-api-key").value, clearKey: field("ai-clear-key").checked,
      status: field("ai-connection-status").textContent, storage: field("ai-storage-status").textContent,
      testDisabled: field("btn-ai-test").disabled, deleteDisabled: field("btn-ai-profile-delete").disabled,
      browserStorage: JSON.stringify(localStorage) + JSON.stringify(sessionStorage) };
  });
  noKeys(ui, "UI/browser storage"); assert.equal(ui.key, ""); assert.equal(ui.clearKey, false);
  assert.equal(ui.selected, active?.id ?? "");
  assert.deepEqual(ui.profiles, items.map(item => ({ value: item.id, text: item.name })));
  assert.equal(ui.name, active?.name ?? ""); assert.equal(ui.baseUrl, active?.baseUrl ?? ""); assert.equal(ui.model, active?.model ?? "");
  assert.equal(ui.models, active?.models.join("\n") ?? "");
  assert.deepEqual(ui.modelOptions, ["", ...(active?.models ?? [])]);
  assert.equal(ui.modelChoice, active?.models.includes(active.model) ? active.model : "");
  assert.match(ui.status, !active ? /尚未配置/ : tested ? /测试通过/ : /已配置，未测试/);
  assert.match(ui.storage, /加密保存/); assert.equal(ui.testDisabled, !active); assert.equal(ui.deleteDisabled, !active);
  const { token, ...safeState } = state;
  report.sessions.push({ phase, ...safeState, tokenSha256: sha(token) }); return state;
}
async function emptyConfig() {
  const state = await expectProfiles([], null); assert.equal(state.revision, 0); return state;
}
async function quiet(label, action) {
  phase = label; assert.ok(!explicitTest && !mutation);
  const before = { upstream: report.upstream.length, tests: report.requests.filter(r => ["/api/ai/test", "/api/ai/advise"].includes(r.path)).length };
  const value = await action(); await delay(350);
  const after = { upstream: report.upstream.length, tests: report.requests.filter(r => ["/api/ai/test", "/api/ai/advise"].includes(r.path)).length };
  assert.deepEqual(after, before, `${label} 不得隐式调用模型`);
  report.quietWindows.push({ label, before, after, settleMs: 350 }); return value;
}
async function mutate(path, payload, action) {
  assert.ok(!mutation && !explicitTest);
  mutation = { path, requests: 0 }; report.intentionalPosts.push(path);
  try {
    const [response] = await Promise.all([page.waitForResponse(r => r.url() === `${run.origin}${path}` && r.request().method() === "POST"), action()]);
    assert.equal(response.status(), 200, path);
    assert.deepEqual(JSON.parse(response.request().postData()), payload, "真实 UI 必须发送精确配置操作");
    const value = await response.json(); if (value.token) secrets.add(value.token); noKeys(value, "配置响应");
    await enabled("#ai-base-url"); assert.equal(mutation.requests, 1); return value;
  } finally { mutation = null; }
}
async function saveProfile(item, create = false) {
  const payload = { profileId: create ? null : item.id, name: item.name, baseUrl: item.baseUrl, model: item.model, models: item.models,
    ...(create ? { apiKey: item.key } : {}) };
  const saved = await mutate("/api/ai/config", payload, () => click("#btn-ai-config-save"));
  if (create) { assert.equal(typeof saved.activeProfileId, "string"); assert.ok(saved.activeProfileId); item.id = saved.activeProfileId; }
  assert.equal(saved.activeProfileId, item.id); assert.equal(saved.tested, false);
}
async function createProfile(item) {
  await click("#btn-ai-profile-new");
  assert.deepEqual(await page.evaluate(() => ["ai-profile-name", "ai-base-url", "ai-api-key", "ai-model", "ai-models"].map(id => document.getElementById(id).value)), Array(5).fill(""));
  await fill("#ai-profile-name", item.name); await fill("#ai-base-url", item.baseUrl); await fill("#ai-api-key", item.key);
  await fill("#ai-models", item.models.join("\n")); await fill("#ai-model", item.model); await saveProfile(item, true);
}
async function switchProfile(item) {
  await mutate("/api/ai/profiles", { action: "select", id: item.id }, () => select("#ai-profile", item.id));
}
async function deleteProfile(item) {
  let confirmations = 0;
  const confirm = async dialog => {
    try { assert.equal(dialog.type(), "confirm"); assert.ok(dialog.message().includes(item.name)); confirmations++; await dialog.accept(); }
    catch (error) { fail("delete-confirmation", error); await dialog.dismiss().catch(() => {}); }
  };
  page.on("dialog", confirm);
  try { await mutate("/api/ai/profiles", { action: "delete", id: item.id }, () => click("#btn-ai-profile-delete")); assert.equal(confirmations, 1); }
  finally { page.off("dialog", confirm); }
}
function diskCheckpoint(label) {
  const bytes = readFileSync(encryptedFile); assert.ok(bytes.length > 0, "保存后必须存在非空密文文件");
  for (const item of fixtures) for (const encoding of ["utf8", "utf16le"]) assert.ok(!bytes.includes(Buffer.from(item.key, encoding)), `密文文件含 ${item.label} 明文 Key (${encoding})`);
  report.storage.push({ label, path: encryptedFile, bytes: bytes.length, sha256: sha(bytes), plaintextKeys: false,
    pathSource: "desktop/main.mjs:createProfileStore + app.getPath(userData)" });
}
async function testProfile(item, items) {
  phase = `explicit-test:${item.label}:${item.model}`;
  await enabled("#btn-ai-test"); await reach("#btn-ai-test");
  const gate = { item: { ...item }, requests: 0, calls: 0 }; assert.ok(!explicitTest && !mutation); explicitTest = gate;
  report.intentionalPosts.push("/api/ai/test");
  try {
    const [response] = await Promise.all([page.waitForResponse(r => r.url() === `${run.origin}/api/ai/test` && r.request().method() === "POST"), click("#btn-ai-test")]);
    assert.equal(response.status(), 200); assert.deepEqual(JSON.parse(response.request().postData()), {});
    const result = await response.json(); noKeys(result, "连接测试响应"); assert.equal(result.ok, true); assert.equal(result.model, item.model);
    assert.equal(result.upstreamHost, new URL(item.baseUrl).host); assert.equal(result.forwarded, true);
    await page.waitForFunction(() => /测试通过/.test(document.querySelector("#ai-connection-status")?.textContent ?? ""));
    await expectProfiles(items, item, true); await delay(350);
    assert.equal(gate.requests, 1); assert.equal(gate.calls, 1);
    pass(`显式连接 ${item.label}/${item.model}：恰好一次假上游，路径/Key/model 对应`);
  } finally { explicitTest = null; phase = "after-explicit-test"; }
}
async function identity() {
  assert.deepEqual(readProvenance(join(root, "dist-desktop")), expectedBuild, "本地产物溯源不得漂移");
  assert.equal(sourceDigest(root).digest, expectedBuild.sourceDigest, "当前 sourceDigest 必须匹配桌面构建");
  assert.equal(distHashOf(join(root, "dist-desktop")), expectedBuild.distHash);
  const response = await fetch(`${run.origin}/build-provenance.json`, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), expectedBuild, "实际 exe 服务的完整 provenance");
  const runtime = await page.evaluate(() => window.attitudeDemo.build());
  for (const key of ["buildId", "sourceDigest", "distHash"]) assert.equal(runtime[key], expectedBuild[key], `renderer ${key}`);
  run.build = runtime;
}
async function start(label) {
  phase = label; run = { label, profile, stdout: "", stderr: "", ports: {} }; report.runs.push(run);
  reservation = createServer(); run.ports.cdp = await listen(reservation); await close(reservation);
  const env = { ...process.env, TEMP: temp, TMP: temp };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|TUNING_AI_.*|OPENAI_.*)$/i.test(key)) delete env[key];
  child = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${run.ports.cdp}`, "--remote-debugging-address=127.0.0.1", "--disable-background-networking"],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const own = run; own.pid = child.pid;
  for (const stream of ["stdout", "stderr"]) child[stream].on("data", bytes => { own[stream] = (own[stream] + bytes.toString()).slice(-65536); });
  child.once("error", error => { own.spawnError = error.message; });
  child.once("exit", (code, signal) => { own.exit = { code, signal }; });
  child.once("close", () => { own.closed = true; });
  const version = await until(async () => {
    assert.ok(!own.spawnError, own.spawnError);
    if (own.exit) {
      own.possibleSingleInstanceConflict = own.exit.code === 0;
      assert.fail(`自建进程提前退出 ${JSON.stringify(own.exit)}；若单实例锁冲突，请等待其他测试结束后重试，不强停其他实例`);
    }
    try { const r = await fetch(`http://127.0.0.1:${own.ports.cdp}/json/version`, { signal: AbortSignal.timeout(1000) }); return r.ok && await r.json(); } catch { return false; }
  }, "自建 Electron CDP", 90000);
  const endpoint = new URL(version.webSocketDebuggerUrl);
  assert.equal(Number(endpoint.port), own.ports.cdp); assert.ok(["127.0.0.1", "localhost"].includes(endpoint.hostname));
  browser = await puppeteer.connect({ browserWSEndpoint: endpoint.href, defaultViewport: null, protocolTimeout: 30000 });
  const cdp = await browser.target().createCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo"); await cdp.detach();
  assert.ok(processInfo.some(p => p.type === "browser" && p.id === own.pid), "CDP 必须属于自己 spawn 的 exe");
  const target = await browser.waitForTarget(t => t.type() === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url()), { timeout: 60000 });
  page = await target.page(); assert.ok(page); page.setDefaultTimeout(30000);
  // loadURL 尚未完成时不 resize/reload/navigation，避免打断 Electron main 的 startup。
  await ready(); own.origin = new URL(page.url()).origin; own.ports.app = Number(new URL(own.origin).port);
  page.on("pageerror", error => fail("pageerror", error)); page.on("error", error => fail("renderer", error));
  page.on("console", message => {
    const entry = { phase, type: message.type(), text: redact(message.text()) }; report.console.push(entry);
    if (message.type() !== "error") return;
    if (phase === "navigation" && /Not allowed to load local resource|Not allowed to navigate top frame to data URL/.test(message.text())) report.expectedConsole.push(entry);
    else fail("console", message.text());
  });
  browser.on("targetcreated", target => { if (target.type() === "page") fail("unexpected-renderer", target.url()); });
  await page.setRequestInterception(true);
  page.on("request", request => {
    const url = new URL(request.url()), path = url.pathname, method = request.method();
    const api = path.startsWith("/api/ai/");
    if (api) report.requests.push({ phase, method, path });
    let allowedApi = path === "/api/ai/session" && method === "GET";
    if (url.origin === own.origin && method === "POST") {
      if (path === "/api/ai/test" && phase.startsWith("explicit-test:") && explicitTest && explicitTest.requests === 0) {
        explicitTest.requests++; allowedApi = true;
      } else if (mutation?.path === path && mutation.requests === 0) { mutation.requests++; allowedApi = true; }
    }
    const forbidden = api && !allowedApi || (!["data:", "blob:"].includes(url.protocol) && url.origin !== own.origin);
    if (forbidden) fail("unexpected-request-blocked", request.url()); // 兜底拦截也必须 FAIL，不能冒充产品导航拒绝。
    void (forbidden ? request.abort() : request.continue()).catch(error => { if (!cleaning && !own.closing) fail("request", error); });
  });
  page.on("response", response => { if (response.status() >= 400) fail("http", `${response.status()} ${response.url()}`); });
  await page.setViewport({ width: 1440, height: 960 });
  await identity(); pass(`${label}：当前源码 / 本地产物 / exe 服务 / renderer 构建身份一致`, { pid: own.pid });
}
async function naturalClose() {
  run.closing = true;
  await page.close({ runBeforeUnload: true }); // Page.close 走真实窗口关闭与 window-all-closed，不调用 Browser.close。
  await until(() => run.exit && run.closed, "窗口关闭后自然退出"); assert.equal(run.exit.code, 0); assert.equal(run.exit.signal, null);
  for (const port of Object.values(run.ports)) await released(port);
  run.portsReleased = true; await browser.disconnect(); browser = null; page = null;
  pass(`${run.label}：自然退出且 app/CDP 端口释放`, { exit: run.exit, ports: run.ports });
}
async function isolation() {
  const result = await page.evaluate(async () => {
    const names = ["require", "process", "Buffer", "module", "__filename", "__dirname"];
    const main = names.map(name => typeof globalThis[name]);
    const url = URL.createObjectURL(new Blob([`postMessage(${JSON.stringify(names)}.map(name => typeof globalThis[name]))`], { type: "text/javascript" }));
    let worker;
    try {
      const values = await new Promise((done, reject) => {
        worker = new Worker(url); worker.onmessage = event => done(event.data); worker.onerror = event => reject(new Error(event.message));
      });
      return { main, worker: values };
    } finally { worker?.terminate(); URL.revokeObjectURL(url); }
  });
  for (const values of Object.values(result)) assert.deepEqual(values, Array(6).fill("undefined"));
  pass(`${run.label}：真实 renderer / Worker 无 Node 全局`, result);
}
async function navigation() {
  phase = "navigation";
  const fixture = join(evidence, "navigation-target.html"); writeFileSync(fixture, "<!doctype html><title>lifecycle-forbidden-target</title>");
  // 不测试外部 http(s) / 自定义协议，避免 shell.openExternal 唤起系统应用。
  const urls = [pathToFileURL(fixture).href, "data:text/html,<title>lifecycle-forbidden-target</title>", "about:blank", "blob:"];
  const events = [], cdp = await page.createCDPSession(); await cdp.send("Page.enable");
  cdp.on("Page.frameRequestedNavigation", event => events.push({ kind: "requested", ...event }));
  cdp.on("Page.frameNavigated", event => events.push({ kind: "committed", url: event.frame.url, parentId: event.frame.parentId }));
  async function control(url, popup) {
    await page.evaluate(({ url, popup }) => {
      document.getElementById("lifecycle-navigation")?.remove();
      const el = document.createElement(popup ? "button" : "a"); el.id = "lifecycle-navigation"; el.textContent = "Lifecycle navigation probe";
      el.style.cssText = "position:fixed;left:8px;top:8px;z-index:2147483647;padding:12px;background:white;color:black";
      if (!popup) el.href = url;
      window.__lifecycleClick = null;
      el.addEventListener("click", event => { window.__lifecycleClick = { trusted: event.isTrusted, url, popup, download: el.hasAttribute("download"),
        openReturnedNull: popup ? window.open(url, "_blank") === null : null }; });
      document.body.append(el);
    }, { url, popup });
  }
  const errorsBefore = report.errors.length;
  for (const popup of [false, true]) for (const candidate of urls) {
    const url = candidate === "blob:" ? await page.evaluate(() => URL.createObjectURL(new Blob(["<!doctype html><title>lifecycle-forbidden-target</title>"], { type: "text/html" }))) : candidate;
    if (candidate === "blob:") assert.equal(new URL(url).origin, run.origin, "Blob 必须由当前同源页面创建");
    const before = page.url(), offset = events.length, entry = { url, popup };
    report.navigation.push(entry);
    await control(url, popup); await click("#lifecycle-navigation"); await delay(600);
    entry.actualUrl = page.url(); entry.events = events.slice(offset);
    entry.actual = await page.evaluate(() => window.__lifecycleClick ?? null);
    try {
      assert.equal(entry.actualUrl.split("#")[0], before.split("#")[0], `拒绝 ${url}`); // 应用可自行更新 #s= 状态；下方另查原文档标记与主帧提交。
      assert.equal(entry.actual?.trusted, true, "必须真实输入触发 renderer click");
      assert.equal(entry.actual.download, false, "普通导航不得带 download 属性");
      if (popup) assert.equal(entry.actual.openReturnedNull, true, "setWindowOpenHandler 必须拒绝新窗口");
      assert.equal((await browser.pages()).length, 1);
      assert.ok(!entry.events.some(e => e.kind === "committed" && !e.parentId), "拒绝导航不得提交新主文档");
      entry.passed = true;
    } catch (error) {
      entry.passed = false; fail("navigation-case", error);
      // 失败照实保留；仅恢复本任务的页面，继续验自然退出与重启，绝不把恢复计作通过。
      await page.goto(`${run.origin}/`, { waitUntil: "load" }); await ready();
    }
    if (candidate === "blob:") await page.evaluate(url => URL.revokeObjectURL(url), url);
  }
  // 正对照：同源链接确实可导航；同源 window.open 在现有窗口打开，不创建新 renderer。
  for (const popup of [false, true]) {
    const url = `${run.origin}/?lifecycle=${popup ? "popup" : "link"}`;
    await control(url, popup);
    await Promise.all([page.waitForNavigation({ waitUntil: "load" }), click("#lifecycle-navigation")]);
    await ready(); assert.equal(page.url().split("#")[0], url); assert.equal((await browser.pages()).length, 1);
    report.navigation.push({ url, popup, allowedInExistingWindow: true });
  }
  await cdp.detach(); await identity();
  if (report.errors.length === errorsBefore) pass("真实点击：file/data/about/同源blob 普通导航与弹窗拒绝，同源链接及弹窗留在原窗口");
}
const interrupt = () => { interrupted = true; fail("signal", "收到 SIGINT/SIGTERM，仅清理本任务"); void browser?.disconnect(); };
process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
try {
  const args = process.argv.slice(2);
  assert.ok(!args.length || (args.length === 1 && args[0].startsWith("--exe=") && args[0].length > 6) || (args.length === 2 && args[0] === "--exe" && args[1]), "仅接受 --exe=路径 或 --exe 路径");
  exe = resolve(args[0] === "--exe" ? args[1] : args[0]?.slice(6) ?? join(root, "release-desktop/win-unpacked/Quaternion Attitude.exe"));
  archive = join(dirname(exe), "resources/app.asar");
  expectedBuild = readProvenance(join(root, "dist-desktop")); assert.equal(expectedBuild?.target, "desktop");
  assert.equal(expectedBuild.sourceDigest, sourceDigest(root).digest); assert.equal(expectedBuild.distHash, distHashOf(join(root, "dist-desktop")));
  for (const file of ["desktop/main.mjs", "desktop/host.mjs", "desktop/profile-store.mjs", "desktop/study-store.mjs", "desktop/preload.cjs", "scripts/tuning-ai-server.mjs", "dist-desktop/build-provenance.json"]) {
    assert.ok(extractFile(archive, file).equals(readFileSync(join(root, file))), `随包文件必须与当前工作区一致：${file}`);
  }
  report.build = expectedBuild; report.scriptSha256 = sha(readFileSync(fileURLToPath(import.meta.url)));
  report.executable = { path: exe, sha256: await hashFile(exe), archive, archiveSha256: await hashFile(archive) };
  trap = createServer(async (req, res) => {
    // 不保存 headers/body/期望 Key；即使断言失败也只记脱敏错误。
    const entry = { phase, method: req.method, path: redact(req.url), authorized: false }; report.upstream.push(entry);
    try {
      const gate = explicitTest;
      assert.ok(gate && phase.startsWith("explicit-test:"), "仅显式连接测试可请求假上游");
      gate.calls++; assert.equal(gate.calls, 1, "连接测试不得重试或重复发送"); assert.equal(gate.requests, 1, "必须先有真实 UI test 请求");
      assert.equal(req.method, "POST"); assert.equal(req.url, `${gate.item.path}/chat/completions`);
      assert.ok(req.headers.authorization === `Bearer ${gate.item.key}`, "假上游 Key 不属于当前选中服务");
      let raw = ""; for await (const bytes of req) { raw += bytes.toString(); assert.ok(Buffer.byteLength(raw) < 262144, "假上游请求过大"); }
      let body; try { body = JSON.parse(raw); } catch { throw new Error("假上游请求不是有效 JSON（不回显内容）"); }
      assert.equal(body.model, gate.item.model); assert.equal(body.messages?.length, 2);
      assert.ok(body.messages.some(message => message.role === "user" && message.content === '请只输出 {"ok":true}。'), "必须是连接测试，不得发送实验摘要");
      Object.assign(entry, { service: gate.item.label, model: body.model, authorized: true, keyMatched: true });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }], usage: { total_tokens: 2 } }));
    } catch (error) { fail("fake-upstream", error); if (!res.headersSent) res.writeHead(500); res.end("fixture failure"); }
  });
  report.trapPort = await listen(trap);
  for (const item of fixtures) item.baseUrl = `http://127.0.0.1:${report.trapPort}${item.path}`;
  const [a, b] = fixtures;
  await quiet("first-start-empty", async () => { await start("first-start"); await isolation(); await settings(); await emptyConfig(); });
  await quiet("create-A", async () => { await createProfile(a); await expectProfiles([a], a); diskCheckpoint("A-saved"); });
  await testProfile(a, [a]);
  await quiet("create-B", async () => {
    await createProfile(b); assert.notEqual(a.id, b.id); await expectProfiles([a, b], b); diskCheckpoint("A-and-B-saved");
  });
  await testProfile(b, [a, b]);
  await quiet("desktop-api-local-auth", () => checkDesktopAuthorization(b));
  pass("本机 Node 无/错桌面认证无法读取会话或写配置；应用窗口访问正常，令牌、配置及密文不变");
  await quiet("cancel-unsaved-draft", async () => {
    const before = await sessionState();
    await fill("#ai-profile-name", "Discard this draft"); await fill("#ai-api-key", a.key);
    assert.deepEqual(await page.evaluate(() => ["ai-profile", "btn-ai-profile-new", "btn-ai-profile-delete", "btn-ai-test"].map(id => document.getElementById(id).disabled)), Array(4).fill(true));
    assert.deepEqual(await sessionState(), before, "草稿不能写入服务配置");
    await click("#btn-ai-config-cancel"); await expectProfiles([a, b], b, true);
  });
  await quiet("switch-to-A-clears-tested", async () => { await switchProfile(a); await expectProfiles([a, b], a); });
  await testProfile(a, [a, b]);
  await quiet("rename-A-preserves-key-and-id", async () => {
    a.name = "Lifecycle A renamed"; await fill("#ai-profile-name", a.name); await saveProfile(a);
    await expectProfiles([a, b], a); diskCheckpoint("A-renamed");
  });
  await quiet("A-common-model", async () => {
    a.model = a.models[1]; await select("#ai-model-select", a.model); assert.equal(await page.$eval("#ai-model", el => el.value), a.model);
    await saveProfile(a); await expectProfiles([a, b], a);
  });
  await testProfile(a, [a, b]);
  await quiet("A-manual-model-760", async () => {
    await page.setViewport({ width: 760, height: 900 }); await select("#ai-model-select", "");
    a.model = "lifecycle-model-a-manual"; await fill("#ai-model", a.model); await saveProfile(a); await expectProfiles([a, b], a);
    await shot("manual-model-760", ["#ai-model-select", "#ai-model", "#btn-ai-config-save", "#btn-ai-test"]);
  });
  await testProfile(a, [a, b]);
  await quiet("switch-back-B-clears-tested", async () => { await switchProfile(b); await expectProfiles([a, b], b); });
  await testProfile(b, [a, b]);
  await quiet("reopen-and-dual-profile-layout", async () => {
    const before = await sessionState();
    await click("#tuning-ai-settings summary"); await settings();
    await click("#btn-tuning-close"); await settings();
    assert.deepEqual(await expectProfiles([a, b], b, true), before, "重新打开设置不得改变配置/令牌/测试结果");
    await page.setViewport({ width: 1440, height: 960 });
    await shot("two-profiles-1440", ["#ai-profile", "#btn-ai-profile-new", "#btn-ai-profile-delete"]);
    await page.setViewport({ width: 760, height: 900 });
    await shot("two-profiles-760", ["#ai-profile", "#btn-ai-profile-new", "#btn-ai-profile-delete"]);
    await page.setViewport({ width: 1440, height: 960 });
  });
  await quiet("same-process-navigation", async () => {
    await click("#btn-tuning-close"); await navigation(); await settings(); await expectProfiles([a, b], b, true);
  });
  const saved = await sessionState(), tokensBeforeRestart = new Set(secrets);
  await quiet("first-natural-close", async () => { await naturalClose(); diskCheckpoint("before-same-profile-restart"); });
  // profile 完整保留；不清缓存、密文或配置，不用新目录伪造持久化。
  await quiet("same-profile-restart-restores-both", async () => {
    await start("same-profile-restart"); await isolation(); await settings();
    const restored = await expectProfiles([a, b], b);
    assert.ok(!tokensBeforeRestart.has(restored.token), "重启必须生成从未使用过的 token");
    assert.deepEqual(restored.profiles, saved.profiles); assert.equal(restored.activeProfileId, saved.activeProfileId);
    assert.equal(restored.revision, 0); diskCheckpoint("same-profile-restored");
    await shot("restored-profiles-1440", ["#ai-profile", "#btn-ai-profile-new", "#btn-ai-profile-delete"]);
  });
  pass("相同 Electron profile 恢复两组服务/改名/常用模型/手填模型及当前 B；Key 空、token 全新、tested=false");
  // 重启后两组均真实调用一次，证明恢复的是可用的独立 Key，而不只是 hasKey 元数据。
  await testProfile(b, [a, b]);
  await quiet("restored-switch-A", async () => { await switchProfile(a); await expectProfiles([a, b], a); });
  await testProfile(a, [a, b]);
  await quiet("delete-A", async () => { await deleteProfile(a); await expectProfiles([b], b); diskCheckpoint("A-deleted"); });
  const tokensBeforeDeleteRestart = new Set(secrets);
  await quiet("delete-A-natural-close", () => naturalClose());
  await quiet("deleted-A-does-not-resurrect", async () => {
    await start("after-delete-restart"); await isolation(); await settings();
    const restored = await expectProfiles([b], b);
    assert.ok(!tokensBeforeDeleteRestart.has(restored.token)); assert.equal(restored.revision, 0); diskCheckpoint("A-still-deleted");
    await page.setViewport({ width: 760, height: 900 });
    await shot("deleted-A-760", ["#ai-profile", "#btn-ai-profile-new", "#btn-ai-profile-delete"]);
  });
  await testProfile(b, [b]);
  await quiet("delete-last-service", async () => {
    await deleteProfile(b); await expectProfiles([], null); diskCheckpoint("all-deleted");
    await shot("empty-profiles-760", ["#ai-profile", "#btn-ai-profile-new", "#btn-ai-profile-delete"]);
  });
  const tokensBeforeEmptyRestart = new Set(secrets);
  await quiet("empty-natural-close", () => naturalClose());
  await quiet("empty-same-profile-restart", async () => {
    await start("empty-profile-restart"); await isolation(); await settings();
    const empty = await emptyConfig(); assert.ok(!tokensBeforeEmptyRestart.has(empty.token)); diskCheckpoint("empty-restored");
    await identity(); await naturalClose();
  });
  pass("删除 A 后同 profile 重启仅保留 B；删除最后一组后再次重启仍为空");
  assert.equal(report.upstream.length, report.intentionalPosts.filter(path => path === "/api/ai/test").length);
  assert.ok(report.upstream.every(entry => entry.authorized && entry.keyMatched));
  assert.deepEqual(report.requests.filter(r => r.method === "POST").map(r => r.path), report.intentionalPosts);
  assert.equal(await hashFile(exe), report.executable.sha256); assert.equal(await hashFile(archive), report.executable.archiveSha256);
  assert.equal(sourceDigest(root).digest, expectedBuild.sourceDigest);
  assert.equal(report.errors.length, 0, "不得存在非预期请求、HTTP、console error 或 pageerror");
  pass("打开/草稿/保存/切换/改名/删除/导航/重启零隐式模型请求；正常控制台与页面错误为零");
} catch (error) {
  fail("probe", error); console.error(`[FAIL] ${phase}: ${redact(error.stack ?? error)}`);
} finally {
  phase = "cleanup"; cleaning = true;
  const cleanup = async (label, action) => { try { await action(); } catch (error) { fail(label, error); } };
  if (run?.pid && !run.exit && !run.spawnError) {
    await cleanup("natural-close", async () => { if (page && !page.isClosed() && browser?.connected) await page.close({ runBeforeUnload: true }); await until(() => run.exit, "清理时自然退出"); });
    if (!run.exit) await cleanup("own-process-tree", async () => {
      run.forcedTermination = true; fail("forced-termination", "自然关闭失败，强制终止仅用于本任务清理");
      await promisify(execFile)("taskkill", ["/PID", String(run.pid), "/T", "/F"], { windowsHide: true, timeout: 15000 });
      await until(() => run.exit && run.closed, "自建进程树退出");
    });
  }
  await cleanup("cdp-disconnect", () => browser?.disconnect());
  await cleanup("trap-close", () => close(trap)); await cleanup("reservation-close", () => close(reservation));
  for (const port of new Set([...report.runs.flatMap(r => Object.values(r.ports)), report.trapPort].filter(Boolean))) await cleanup(`port-${port}`, () => released(port));
  if (!report.errors.length) await cleanup("own-temporary-files", async () => {
    for (const dir of [profile, temp]) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  });
  report.outcome = report.errors.length ? "fail" : "pass"; report.finishedAt = new Date().toISOString();
  writeFileSync(join(evidence, "summary.json"), redact(JSON.stringify(report, null, 2)) + "\n");
  console.log(JSON.stringify({ outcome: report.outcome, summary: join(evidence, "summary.json"), checks: report.checks.length,
    errors: report.errors.length, screenshots: report.screenshots.length, explicitTests: report.upstream.length, quietWindows: report.quietWindows.length }));
  process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
  if (report.outcome !== "pass") process.exitCode = 1;
}
