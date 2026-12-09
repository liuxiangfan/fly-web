// 独立回归：npm run build:desktop 完成后运行 node scripts/tuning-settings-probe.mjs；本脚本不 build。
// 仅回环假上游；所有页面 evaluate 都只读，交互只用鼠标、键盘和原生文件选择器。
// 2026-12-08 布局适配：本轮仅 node --check，未重跑此探针；运行验证由 desktop-smoke / desktop-lifecycle 承担。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { readProvenance } from "./build-provenance.mjs";
import { captureIdentity, captureDriftProblems, fetchServedProvenance, identityProblems } from "./served-build.mjs";
import { createTuningAiServer } from "./tuning-ai-server.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist-desktop"), script = fileURLToPath(import.meta.url);
const KEY = "settings-probe-fake-key", BAD_KEY = "settings-probe-invalid-key", MODEL = "settings-probe-model";
const UI_TIMEOUT = 30000, JOB_TIMEOUT = 180000;
const evidence = testArtifactTempDir("visual", "tuning-settings-");
const profile = testArtifactTempDir("smoke", "tuning-settings-");
// 下载内容独占新目录；不在该目录执行脚本或加载模块。
const downloadDir = join(evidence, "downloads"); mkdirSync(downloadDir);
const summary = { schema: 1, kind: "tuning-settings-browser-regression", startedAt: new Date().toISOString(),
  outcome: "incomplete", evidence, fakeUpstreamOnly: true, interaction: "native mouse/keyboard/file chooser; read-only evaluate",
  checks: [], screenshots: [], geometry: [], bindings: [], requests: [], responses: [], upstream: [],
  console: [], pageerrors: [], requestFailures: [], harnessErrors: [], intentionalHttpErrors: [],
  visualReview: "pending external per-image Read; independent of coordinator GUI acceptance" };
const sha = data => createHash("sha256").update(data).digest("hex");
summary.scriptSha256 = sha(readFileSync(script));
const expectedErrors = [
  { step: "auth-401", path: "/api/ai/test", status: 502, upstreamStatus: 401, error: "upstream_auth" },
  { step: "model-404", path: "/api/ai/test", status: 502, upstreamStatus: 404, error: "upstream_model" },
];
let browser, page, upstream, proxy, url, upstreamUrl, build, identity, initialConfig, phase = "preparation";
let failed = false;
const responseTasks = [], requestSteps = new WeakMap();
const errorRecord = error => ({ name: error.name, message: error.message, stack: error.stack });
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
});
const close = server => new Promise((resolve, reject) => {
  if (!server?.listening) { resolve(); return; }
  server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
});
const record = (name, details = {}) => { summary.checks.push({ name, ...details }); console.log(`[PASS] ${name}`); };
const current = () => page.evaluate(() => window.attitudeDemo.tuning.state());
const config = () => page.evaluate(() => window.attitudeDemo.experiment.config(10));
const text = selector => page.$eval(selector, el => el.textContent ?? "");
const waitText = (selector, pattern) => page.waitForFunction((selector, pattern) =>
  new RegExp(pattern).test(document.querySelector(selector)?.textContent ?? ""), { timeout: UI_TIMEOUT }, selector, pattern.source);
const enabled = selector => page.waitForFunction(selector => {
  const el = document.querySelector(selector); return el?.checkVisibility() && !el.matches(":disabled");
}, { timeout: UI_TIMEOUT }, selector);
const unchanged = async label => assert.deepEqual(await config(), initialConfig, `${label} 不得改变现场配置或任一算法参数`);
const flushResponses = async () => { await Promise.all(responseTasks); assert.deepEqual(summary.harnessErrors, []); };

// 原生 wheel 定位；命中判定包含所有 overflow 祖先的裁剪与中心/四角。
async function geometry(selector) {
  return page.evaluate(selector => {
    const el = document.querySelector(selector);
    if (!el) return { selector, missing: true };
    const rect = el.getBoundingClientRect().toJSON(), clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const name = node => node ? `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""}${node.className && typeof node.className === "string" ? `.${node.className.trim().replace(/\s+/g, ".")}` : ""}` : null;
    const scroll = [];
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), r = parent.getBoundingClientRect();
      const box = { left: r.left + parent.clientLeft, top: r.top + parent.clientTop,
        right: r.left + parent.clientLeft + parent.clientWidth, bottom: r.top + parent.clientTop + parent.clientHeight };
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { clip.left = Math.max(clip.left, box.left); clip.right = Math.min(clip.right, box.right); }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { clip.top = Math.max(clip.top, box.top); clip.bottom = Math.min(clip.bottom, box.bottom); }
      if (/(auto|scroll)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight + 1) {
        scroll.push({ name: name(parent), box, top: parent.scrollTop, max: parent.scrollHeight - parent.clientHeight });
      }
    }
    const inset = Math.min(3, rect.width / 4, rect.height / 4);
    const samples = rect.width && rect.height ? [["center", rect.x + rect.width / 2, rect.y + rect.height / 2],
      ["top-left", rect.left + inset, rect.top + inset], ["top-right", rect.right - inset, rect.top + inset],
      ["bottom-left", rect.left + inset, rect.bottom - inset], ["bottom-right", rect.right - inset, rect.bottom - inset]]
      .map(([point, x, y]) => { const hit = document.elementFromPoint(x, y); return { point, x, y, hit: name(hit), matches: Boolean(hit && (hit === el || el.contains(hit))) }; }) : [];
    return { selector, rect, clip, scroll, samples, cornerInsetPx: inset, viewport: { width: innerWidth, height: innerHeight },
      visible: el.checkVisibility(), disabled: el.matches(":disabled"),
      fullRect: rect.width > 0 && rect.height > 0 && rect.left >= clip.left - 0.5 && rect.right <= clip.right + 0.5 && rect.top >= clip.top - 0.5 && rect.bottom <= clip.bottom + 0.5,
      hits: samples.length === 5 && samples.every(sample => sample.matches) };
  }, selector);
}
async function reach(selector) {
  await page.waitForSelector(selector, { visible: true });
  let g;
  for (let attempt = 0; attempt < 30; attempt++) {
    g = await geometry(selector);
    if (g.fullRect && g.hits) { summary.geometry.push({ step: phase, ...g }); return g; }
    assert.ok(g.visible && g.rect?.width > 0, `${selector} 必须可见`);
    const container = g.scroll.find(item => item.box.bottom > 0 && item.box.top < g.viewport.height);
    assert.ok(container, `${selector} 被裁剪/遮挡且没有可滚动祖先：${JSON.stringify(g)}`);
    const top = Math.max(0, container.box.top), bottom = Math.min(g.viewport.height, container.box.bottom);
    const centerY = (top + bottom) / 2;
    const deltaY = Math.max(-650, Math.min(650, g.rect.top + g.rect.height / 2 - centerY));
    assert.ok(Math.abs(deltaY) > 1, `${selector} 居中后仍被遮挡：${JSON.stringify(g)}`);
    await page.mouse.move(Math.min(g.viewport.width - 20, container.box.right - 24), centerY);
    await page.mouse.wheel({ deltaY }); await delay(120);
  }
  assert.fail(`${selector} 原生滚动后仍不可达：${JSON.stringify(g)}`);
}
async function click(selector) {
  await enabled(selector); const g = await reach(selector);
  assert.equal(g.disabled, false, selector);
  await page.mouse.click(g.rect.left + g.rect.width / 2, g.rect.top + g.rect.height / 2);
}
async function fill(selector, value) {
  await click(selector); await page.keyboard.down("Control"); await page.keyboard.press("KeyA"); await page.keyboard.up("Control");
  await page.keyboard.type(value, { delay: 1 });
  assert.equal(await page.$eval(selector, el => el.value), value, `${selector} 原生输入读回`);
}
async function shot(label, selectors = []) {
  const geometries = [];
  for (const selector of selectors) {
    const g = await geometry(selector); geometries.push(g);
    assert.ok(g.fullRect && g.hits, `${label} ${selector} 全矩形及中心/四角命中：${JSON.stringify(g)}`);
  }
  const file = join(evidence, `${String(summary.screenshots.length + 1).padStart(2, "0")}-${label}.png`);
  await page.screenshot({ path: file, fullPage: false });
  summary.screenshots.push({ label, path: file, sha256: sha(readFileSync(file)), viewport: page.viewport(), geometries,
    status: await text("#tuning-status"), connectionStatus: await text("#ai-connection-status"), aiStatus: await text("#ai-status"), visualReview: "pending" });
  console.log(`[shot] ${file}`);
}
async function shotEach(label, selectors) {
  // 设置表单需纵向滚动；逐个定位和截图，每个目标仍须全矩形及五点命中。
  for (const selector of selectors) {
    await reach(selector); await shot(`${label}-${selector.slice(1)}`, [selector]);
  }
}
async function binding(label, final = false) {
  const local = readProvenance(dist), served = await fetchServedProvenance(url);
  const pageBuild = page ? await page.evaluate(() => window.attitudeDemo.build()) : undefined;
  const problems = identityProblems({ localProvenance: local, served, pageBuild, distDir: dist });
  if (identity.sourceDigest !== local?.sourceDigest) problems.push("产品源码与 dist-desktop 源码摘要不一致");
  if (final) {
    problems.push(...captureDriftProblems(root, identity, dist));
    if (JSON.stringify(local) !== JSON.stringify(build)) problems.push("溯源文件在采集期间发生变化");
    if (sha(readFileSync(script)) !== summary.scriptSha256) problems.push("探针脚本在采集期间发生变化");
  }
  summary.bindings.push({ label, identity, local, served, pageBuild, problems });
  assert.deepEqual(problems, [], `${label} 源码/dist-desktop/served/page 身份与漂移检查`);
}
async function save() {
  const calls = summary.upstream.length, count = summary.requests.filter(r => r.path === "/api/ai/config").length;
  await click("#btn-ai-config-save"); await waitText("#ai-connection-status", /已配置，未测试/); await enabled("#btn-ai-test");
  await flushResponses();
  assert.equal(summary.requests.filter(r => r.path === "/api/ai/config").length, count + 1);
  assert.equal(summary.upstream.length, calls, "保存配置不得调用上游");
  assert.equal(await page.$eval("#ai-api-key", el => el.value), "", "保存后 Key 输入框应清空");
  const response = summary.responses.filter(r => r.path === "/api/ai/config").at(-1);
  assert.equal(response.status, 200); assert.equal(response.body.hasKey, true);
  assert.equal(response.body.baseUrl, upstreamUrl); await unchanged("保存 AI 配置");
}
async function testConnection(expected) {
  const calls = summary.upstream.length;
  await click("#btn-ai-test");
  await waitText("#ai-connection-status", expected?.error === "upstream_auth" ? /鉴权失败（401）/ : expected ? /模型或接口请求/ : /测试通过/);
  await enabled("#btn-ai-test"); await flushResponses();
  assert.equal(summary.upstream.length, calls + 1, "一次显式测试只允许一个上游请求");
  const response = summary.responses.filter(r => r.path === "/api/ai/test").at(-1);
  assert.equal(response.status, expected?.status ?? 200);
  if (expected) {
    assert.equal(response.body.error, expected.error); assert.equal(response.body.status, expected.upstreamStatus);
    assert.equal(response.body.forwarded, true);
  } else assert.equal(response.body.ok, true);
  const call = summary.upstream.at(-1); assert.equal(call.kind, "test");
  assert.ok(!JSON.stringify(call.body).includes("调参实验摘要"), "连接测试不得发送实验数据");
  assert.equal((await current()).aiRequestsUsed, 0, "连接测试不得消耗调参请求额度");
  await unchanged("连接测试");
}
async function runJob(selector) {
  const before = await current(), calls = summary.upstream.length, requests = summary.requests.length;
  await click(selector);
  await page.waitForFunction(id => { const state = window.attitudeDemo.tuning.state(); return state.jobId > id && !state.running; },
    { timeout: JOB_TIMEOUT, polling: 100 }, before.jobId);
  const state = await current(); assert.equal(state.jobId, before.jobId + 1); assert.ok(state.result, state.status);
  assert.doesNotMatch(state.status, /失败|无效|已过期/); assert.equal(state.result.buildId, build.buildId);
  for (const record of [...state.result.baseline, ...state.result.search.flatMap(item => item.runs)]) {
    assert.equal(record.run.termination.reason, "completed");
    assert.ok(record.run.metrics.some(metric => metric.id === "mahony" && metric.n > 0 && Number.isFinite(metric.steadyRmse)));
  }
  assert.equal(summary.upstream.length, calls, "本地复算不得调用上游");
  assert.equal(summary.requests.length, requests, "本地复算不得请求 AI API");
  await unchanged("本地复算"); return state;
}
async function prepareAdvice() {
  const calls = summary.upstream.length, count = summary.requests.length;
  await click("#btn-ai-request"); await enabled("#btn-ai-send"); await flushResponses();
  assert.deepEqual(summary.requests.slice(count).map(r => r.path), ["/api/ai/session"]);
  assert.equal(summary.upstream.length, calls, "确认前不得调用上游");
  const confirmation = await text("#ai-confirm-text"); assert.ok(confirmation.includes(MODEL)); assert.ok(confirmation.includes(new URL(upstreamUrl).host));
  assert.ok(Number(confirmation.match(/(\d+)\s*字节/)?.[1]) > 0);
  return confirmation;
}
function checkConsole() {
  summary.intentionalHttpErrors = expectedErrors.map(expected => ({ ...expected,
    responses: summary.responses.filter(r => r.step === expected.step && r.path === expected.path && r.status === expected.status && r.body?.error === expected.error && r.body?.status === expected.upstreamStatus),
    console: summary.console.filter(m => m.type === "error" && m.step === expected.step && m.location.url === `${url.slice(0, -1)}${expected.path}` && new RegExp(`status of ${expected.status}\\b`).test(m.text)),
  }));
  const allowed = new Set(summary.intentionalHttpErrors.flatMap(item => item.console));
  const unexpected = summary.console.filter(m => m.type === "error" && !allowed.has(m));
  summary.consoleStats = { total: summary.console.length, errors: summary.console.filter(m => m.type === "error").length,
    intentionalErrors: allowed.size, normalPathErrors: summary.console.filter(m => m.type === "error" && !expectedErrors.some(item => item.step === m.step)).length,
    unexpectedErrors: unexpected.length, pageerrors: summary.pageerrors.length,
    warnings: summary.console.filter(m => m.type === "warn" || m.type === "warning").length, unexpected };
  assert.deepEqual(unexpected, [], "正常路径及非预期路径必须零 console error");
  assert.deepEqual(summary.pageerrors, [], "所有路径必须零 pageerror"); assert.deepEqual(summary.requestFailures, [], "不得吞掉网络失败");
  assert.deepEqual(summary.responses.filter(r => r.status >= 400 && !summary.intentionalHttpErrors.some(item => item.responses.includes(r))), []);
  for (const item of summary.intentionalHttpErrors) {
    assert.equal(item.responses.length, 1, `${item.step} 必须有唯一预期 HTTP 响应`);
    assert.equal(item.console.length, 1, `${item.step} 浏览器 HTTP 错误必须与阶段、完整 URL、状态码严格对应`);
  }
}

try {
  assert.ok(existsSync(join(dist, "index.html")) && existsSync(join(dist, "build-provenance.json")), "npm run build:desktop 完成且 dist-desktop 存在后才可执行");
  build = readProvenance(dist); identity = captureIdentity(root, dist);
  assert.equal(identity.sourceDigest, build.sourceDigest, "必须使用与当前产品源码一致的已完成 build");
  upstream = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), authorized = req.headers.authorization === `Bearer ${KEY}`;
      const advising = body.messages?.some(message => message.role === "user" && message.content.includes("调参实验摘要"));
      const status = !authorized ? 401 : body.model === "settings-probe-missing" ? 404 : 200;
      summary.upstream.push({ step: phase, path: req.url, method: req.method, status, authorized, kind: advising ? "advice" : "test", body });
      assert.equal(req.url, "/v1/chat/completions"); assert.equal(req.method, "POST");
      const content = advising ? { observations: ["受控假上游：只验操作流程，不代表真实模型收益。"], hypotheses: ["候选必须本地复算。"],
        candidates: [{ kp: 1.5, ki: 0.1 }], validation: ["应用前须独立留出验证。"], risks: ["不得将假上游流程等同真实 AI 增益。"] } : { ok: true };
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }], usage: { total_tokens: 2 } } : { error: "controlled fixture failure" }));
    } catch (error) {
      summary.harnessErrors.push({ step: phase, source: "fake-upstream", ...errorRecord(error) });
      if (!res.headersSent) res.writeHead(500); res.end("fixture failure");
    }
  });
  const upstreamPort = await listen(upstream); upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1`;
  const reservation = createServer(), port = await listen(reservation); await close(reservation);
  proxy = createTuningAiServer({ dist, port, upstreamBase: "", model: "", apiKey: "", timeoutMs: 10000,
    fetchImpl: (endpoint, options) => {
      assert.equal(String(endpoint), `${upstreamUrl}/chat/completions`, "代理只能请求本次随机端口假上游");
      return fetch(endpoint, options);
    },
  });
  await listen(proxy.server, port); url = `http://127.0.0.1:${port}/`; summary.url = url; summary.upstreamUrl = upstreamUrl;
  await binding("server-start");
  const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(path => path && existsSync(path));
  assert.ok(executablePath, "设置 CHROME_PATH 指向 Chrome/Edge");
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, timeout: 90000,
    defaultViewport: { width: 1440, height: 900 }, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-gpu-watchdog", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] });
  summary.browser = { executablePath, version: await browser.version() };
  const context = await browser.createBrowserContext({ downloadBehavior: { policy: "allow", downloadPath: downloadDir } });
  page = await context.newPage(); page.setDefaultTimeout(UI_TIMEOUT); page.setDefaultNavigationTimeout(90000);
  page.on("console", message => summary.console.push({ step: phase, type: message.type(), text: message.text(), location: message.location() }));
  page.on("pageerror", error => summary.pageerrors.push({ step: phase, ...errorRecord(error) }));
  page.on("request", request => {
    requestSteps.set(request, phase); const parsed = new URL(request.url());
    if (parsed.pathname.startsWith("/api/ai/")) {
      const entry = { step: phase, path: parsed.pathname, method: request.method() };
      if (entry.path === "/api/ai/advise") entry.body = JSON.parse(request.postData());
      summary.requests.push(entry);
    }
  });
  page.on("requestfailed", request => summary.requestFailures.push({ step: requestSteps.get(request), url: request.url(), error: request.failure() }));
  page.on("response", response => {
    const parsed = new URL(response.url()), isApi = parsed.pathname.startsWith("/api/ai/");
    if (!isApi && response.status() < 400) return;
    const entry = { step: requestSteps.get(response.request()), path: parsed.pathname, url: response.url(), status: response.status() };
    summary.responses.push(entry);
    if (isApi) responseTasks.push(response.json().then(body => {
      const { token, ...safe } = body; entry.body = safe;
      assert.ok(!JSON.stringify(body).includes(KEY) && !JSON.stringify(body).includes(BAD_KEY), "代理响应不得回传 Key");
    }).catch(error => { summary.harnessErrors.push({ step: entry.step, source: "response-observation", ...errorRecord(error) }); }));
  });
  console.log(`[准备完成，正式测试开始] ${build.buildId} · ${url} · ${evidence}`);
  phase = "workbench-open";
  await page.goto(url, { waitUntil: "networkidle0" }); await page.waitForFunction(() => Boolean(window.attitudeDemo?.experiment && window.attitudeDemo.build()?.buildId));
  await binding("page-ready");
  if (await page.evaluate(() => window.attitudeDemo.experiment.site().playing)) await click("#btn-pause");
  initialConfig = await config(); summary.initialConfig = initialConfig;
  await click("#btn-tuning-open"); await page.waitForFunction(() => document.querySelector("#tuning-workbench")?.open === true);
  assert.deepEqual(summary.requests, []); assert.deepEqual(summary.upstream, []);
  assert.equal(await page.$eval("#tuning-estimator", el => el.value), "mahony");
  await shot("workbench-zero-ai"); record("打开工作台零 AI 请求");

  await page.setViewport({ width: 760, height: 900 }); phase = "settings-open";
  await click("#tuning-ai-settings summary"); await enabled("#ai-base-url");
  assert.deepEqual(summary.requests.map(r => r.path), ["/api/ai/session"]); assert.equal(summary.upstream.length, 0);
  await reach("#ai-base-url"); await shot("settings-open-760", ["#ai-base-url"]);
  phase = "settings-fill";
  await fill("#ai-profile-name", "设置探针服务");
  await fill("#ai-base-url", upstreamUrl); await fill("#ai-api-key", KEY); await fill("#ai-model", MODEL);
  assert.equal(summary.upstream.length, 0); assert.equal(await page.$eval("#btn-ai-test", el => el.disabled), true);
  await shotEach("settings-filled-760", ["#ai-profile-name", "#ai-base-url", "#ai-api-key", "#ai-model", "#btn-ai-config-save"]);
  phase = "settings-save"; await save(); record("展开、原生填写和保存名称/Base URL/Key/model 均零上游请求");
  phase = "test-success"; await testConnection();
  await shotEach("explicit-test-success-760", ["#ai-connection-status", "#btn-ai-config-save", "#btn-ai-test"]); record("显式测试成功且未发送实验数据");

  phase = "local-grid"; const grid = await runJob("#btn-tuning-run"); summary.grid = grid;
  assert.equal(grid.result.search.length, 12); assert.ok(grid.result.search.every(item => item.candidate.origin === "grid"));
  assert.equal(grid.aiRequestsUsed, 0); assert.equal(grid.aiCandidatesUsed, 0); assert.equal(grid.accepted, false);
  await reach("#tuning-main-title"); await shot("local-grid-12-760", ["#tuning-main-title"]); record("12 组本地网格完成，AI 用量与现场参数不变");
  const gridPreserved = async () => assert.deepEqual((await current()).result, grid.result, "修改连接与测试失败必须完整保留本地结果");

  phase = "auth-config"; await fill("#ai-api-key", BAD_KEY); await save(); await gridPreserved();
  phase = "auth-401"; await testConnection(expectedErrors[0]); await gridPreserved();
  await shotEach("auth-401-classified-760", ["#ai-connection-status", "#btn-ai-test"]);
  phase = "auth-correct"; await fill("#ai-api-key", KEY); await save(); await testConnection(); await gridPreserved();
  await shotEach("auth-recovered-760", ["#ai-connection-status", "#btn-ai-test"]); record("401 正确分类，原生修正 Key 后恢复，本地结果保留");
  phase = "model-config"; await fill("#ai-model", "settings-probe-missing"); await save();
  phase = "model-404"; await testConnection(expectedErrors[1]); await gridPreserved();
  await shotEach("model-404-classified-760", ["#ai-connection-status", "#btn-ai-test"]);
  phase = "model-correct"; await fill("#ai-model", MODEL); await save(); await testConnection(); await gridPreserved();
  await shotEach("model-recovered-760", ["#ai-connection-status", "#btn-ai-test"]); record("404 模型/接口分类与修正恢复；空 Key 保留已存凭据");
  await click("#tuning-ai-settings summary");

  phase = "advice-dismiss"; await prepareAdvice(); const upstreamBeforeAdvice = summary.upstream.length;
  await click("#btn-ai-dismiss"); await waitText("#ai-status", /未发送/);
  assert.equal(summary.upstream.length, upstreamBeforeAdvice); assert.equal((await current()).aiRequestsUsed, 0);
  await reach("#ai-status"); await shot("request-dismissed-760", ["#ai-status", "#btn-ai-request"]); record("取消发送不调用上游、不消耗请求额度");
  phase = "advice-confirm"; const confirmation = await prepareAdvice();
  await reach("#btn-ai-send"); await shot("request-confirmation-760", ["#btn-ai-send", "#btn-ai-dismiss", "#ai-confirm-text"]);
  phase = "advice-send"; await click("#btn-ai-send"); await enabled("#ai-result .tuning-ai-card button"); await flushResponses();
  assert.equal(summary.upstream.length, upstreamBeforeAdvice + 1);
  const adviceRequests = summary.requests.filter(r => r.path === "/api/ai/advise"); assert.equal(adviceRequests.length, 1);
  const payload = adviceRequests[0].body; assert.equal(sha(payload.summaryText), payload.summarySha256);
  assert.equal(Buffer.byteLength(payload.summaryText), Number(confirmation.match(/(\d+)\s*字节/)[1]));
  assert.equal(JSON.parse(payload.summaryText).estimator, "mahony");
  assert.doesNotMatch(payload.summaryText, /"frames"|"finalQuats"|"holdout"|"holdoutSeeds"|settings-probe-fake-key/);
  assert.equal(summary.upstream.at(-1).body.messages.find(m => m.role === "user").content.split("\n").slice(1).join("\n"), payload.summaryText);
  assert.equal((await current()).aiRequestsUsed, 1); assert.equal((await current()).accepted, false);
  const checkbox = "#ai-result .tuning-candidate-list input";
  assert.equal(await page.$$eval(checkbox, elements => elements.length), 1);
  // 真实取消/选中，确认卡片按钮由用户输入驱动。
  await click(checkbox); assert.equal(await page.$eval("#ai-result .tuning-ai-card button", el => el.disabled), true);
  await click(checkbox); await enabled("#ai-result .tuning-ai-card button");
  await reach("#ai-result .tuning-ai-card button"); await shot("ai-candidate-760", [checkbox, "#ai-result .tuning-ai-card button"]);
  record("确认发送恰好一次，字节/摘要 hash 与上游逐字一致，卡片原生选择生效");
  phase = "ai-recompute"; const computed = await runJob("#ai-result .tuning-ai-card button"); summary.computed = computed;
  assert.equal(computed.result.search.length, 13); assert.equal(computed.aiRequestsUsed, 1); assert.equal(computed.aiCandidatesUsed, 1);
  assert.deepEqual(computed.result.search.filter(item => item.candidate.origin === "ai").map(item => item.candidate.effective), [{ kp: 1.5, ki: 0.1 }]);
  assert.equal(computed.accepted, false); assert.equal(computed.holdoutUsed, false);
  assert.equal(await page.$eval("#ai-result .tuning-ai-card button", el => el.disabled), true);
  await reach("#ai-result .tuning-ai-card button"); await shot("ai-recomputed-760", ["#ai-result .tuning-ai-card button"]);
  record("AI 候选完成本地复算，13 总候选，所有现场参数保持，未解锁应用");

  phase = "export"; await click("#btn-tuning-export"); await waitText("#tuning-status", /报告已导出/);
  let reportPath;
  const deadline = Date.now() + UI_TIMEOUT;
  while (Date.now() < deadline) {
    const files = readdirSync(downloadDir); const names = files.filter(name => /^tuning-report-\d+\.json$/.test(name));
    if (names.length === 1 && !files.some(name => name.endsWith(".crdownload"))) { reportPath = join(downloadDir, names[0]); break; }
    await delay(100);
  }
  assert.ok(reportPath, "真实下载必须落盘且完成");
  const reportBytes = readFileSync(reportPath), report = JSON.parse(reportBytes.toString("utf8"));
  assert.equal(report.kind, "quaternion-attitude-demo/tuning-report"); assert.equal(report.restore, "read-only");
  assert.equal(report.buildId, build.buildId); assert.equal(report.search.length, 13); assert.equal(report.aiSearch.requestsUsed, 1); assert.equal(report.aiSearch.candidatesUsed, 1);
  assert.deepEqual(report.review, { schema: 1, ai: [{ index: 1, model: MODEL, hypotheses: ["候选必须本地复算。"] }], appliedAtIso: null });
  assert.ok(!reportBytes.includes(Buffer.from(KEY)) && !reportBytes.includes(Buffer.from(BAD_KEY)));
  summary.download = { path: reportPath, sha256: sha(reportBytes), bytes: reportBytes.length, buildId: report.buildId, searchCount: report.search.length };
  await shot("report-exported-760", ["#btn-tuning-export", "#btn-tuning-import"]);
  phase = "import-readonly"; const beforeImport = await current(), requestCount = summary.requests.length, upstreamCount = summary.upstream.length;
  const chooserPromise = page.waitForFileChooser(); await click("#btn-tuning-import"); const chooser = await chooserPromise; await chooser.accept([reportPath]);
  await waitText("#tuning-status", /只读报告已载入/); await unchanged("只读报告导入");
  const afterImport = await current();
  for (const field of ["jobId", "running", "result", "accepted", "best", "holdoutUsed", "aiRequestsUsed", "aiCandidatesUsed"]) assert.deepEqual(afterImport[field], beforeImport[field], `只读导入不得改变 ${field}`);
  assert.equal(summary.requests.length, requestCount); assert.equal(summary.upstream.length, upstreamCount);
  assert.match(await text("#tuning-report-view"), /只读调参报告/); assert.match(await text("#tuning-report-view"), /报告内历史结论，不决定当前应用资格/);
  await reach("#tuning-report-view"); await reach("#tuning-history-close");
  await shot("report-import-readonly-760", ["#tuning-report-view", "#tuning-history-close"]);
  await reach("#tuning-history-application"); await shot("report-not-applied-760", ["#tuning-history-application"]);
  assert.match(await text("#tuning-history-application"), /截至导出尚未成功应用/);
  await click("#tuning-history-ai summary"); await reach("#tuning-history-ai");
  assert.match(await text("#tuning-history-ai"), /待验证.*第 1 轮.*settings-probe-model.*候选必须本地复算/);
  await shot("report-ai-hypothesis-760", ["#tuning-history-ai"]);
  record("真实导出下载及原生文件选择导入成功，历史报告只读且未启动任务/联网/应用参数");
  phase = "holdout";
  await click("#tuning-history-close");
  const verified = await runJob("#btn-tuning-verify");
  assert.equal(verified.result.acceptance?.kind, "locked", "当前固定仿真必须有真实通过的留出结果才测试成功应用");
  await reach("#btn-tuning-apply"); await shot("holdout-verified-760", ["#btn-tuning-apply"]);
  phase = "apply";
  const expectedConfig = structuredClone(initialConfig);
  Object.assign(expectedConfig.estimators.mahony.params, verified.best);
  await click("#btn-tuning-apply"); await waitText("#tuning-status", /参数已应用.*已核对读回/);
  assert.deepEqual(await config(), expectedConfig, "只应用锁定算法参数且全部配置读回一致");
  initialConfig = expectedConfig;
  await reach("#tuning-status"); await shot("parameters-applied-760", ["#tuning-status"]);
  const existingDownloads = new Set(readdirSync(downloadDir));
  await click("#btn-tuning-export"); await waitText("#tuning-status", /报告已导出/);
  let appliedPath;
  const appliedDeadline = Date.now() + UI_TIMEOUT;
  while (Date.now() < appliedDeadline) {
    const files = readdirSync(downloadDir), name = files.find(name => /^tuning-report-\d+\.json$/.test(name) && !existingDownloads.has(name));
    if (name && !files.some(name => name.endsWith(".crdownload"))) { appliedPath = join(downloadDir, name); break; }
    await delay(100);
  }
  assert.ok(appliedPath, "应用后报告实际下载完成");
  const appliedReport = JSON.parse(readFileSync(appliedPath, "utf8"));
  assert.equal(appliedReport.acceptance.kind, "locked"); assert.equal(typeof appliedReport.review.appliedAtIso, "string");
  assert.ok(Date.parse(appliedReport.review.appliedAtIso) <= Date.parse(appliedReport.createdAtIso));
  assert.deepEqual(appliedReport.review.ai, report.review.ai);
  summary.appliedDownload = { path: appliedPath, sha256: sha(readFileSync(appliedPath)), review: appliedReport.review };
  phase = "applied-report";
  const appliedChooserPromise = page.waitForFileChooser(); await click("#btn-tuning-import");
  await (await appliedChooserPromise).accept([appliedPath]); await waitText("#tuning-status", /只读报告已载入/);
  await reach("#tuning-history-application");
  assert.match(await text("#tuning-history-application"), /已应用锁定参数，读回一致/);
  await shot("report-applied-760", ["#tuning-history-application"]);
  await unchanged("应用后历史报告"); record("独立留出通过、手动应用、实际报告成功时间与只读导入一致");
  assert.equal(summary.upstream.length, 6); assert.equal(summary.upstream.filter(call => call.kind === "advice").length, 1);
  const storage = await page.evaluate(() => JSON.stringify(localStorage) + JSON.stringify(sessionStorage));
  assert.ok(!storage.includes(KEY) && !storage.includes(BAD_KEY), "Key 不得写入浏览器持久存储");
  await unchanged("结束"); await flushResponses(); checkConsole(); await binding("end", true);
  record("正常路径 console error/pageerror 0；两条故意 HTTP 错误逐条匹配；结束身份无漂移");
  summary.outcome = "pass";
} catch (error) {
  failed = true; summary.outcome = "fail"; summary.failure = { step: phase, ...errorRecord(error) };
  console.error(`[FAIL] ${phase}: ${error.stack}`);
  if (page && !page.isClosed()) {
    try {
      const file = join(evidence, "failure.png"); await page.screenshot({ path: file, fullPage: false });
      summary.screenshots.push({ label: "failure", path: file, sha256: sha(readFileSync(file)), visualReview: "pending" });
    } catch (error) { summary.harnessErrors.push({ source: "failure-screenshot", ...errorRecord(error) }); }
  }
} finally {
  // 失败路径同样保留原始日志、末端身份与清理失败，不用 catch 空块掩盖问题。
  if (page && identity && url && !summary.bindings.some(item => item.label === "end")) {
    try { await binding("end-after-failure", true); } catch (error) { summary.harnessErrors.push({ source: "end-binding", ...errorRecord(error) }); }
  }
  try { await flushResponses(); checkConsole(); } catch (error) {
    failed = true; summary.harnessErrors.push({ source: "final-log-check", ...errorRecord(error) });
  }
  for (const [source, action] of [["browser-close", () => browser?.close()], ["proxy-close", () => close(proxy?.server)], ["upstream-close", () => close(upstream)]]) {
    try { await action(); } catch (error) { failed = true; summary.harnessErrors.push({ source, ...errorRecord(error) }); }
  }
  summary.profileCleaned = cleanupArtifactDir(profile);
  if (!summary.profileCleaned) { failed = true; summary.harnessErrors.push({ source: "profile-cleanup", message: profile }); }
  if (failed || summary.harnessErrors.length) summary.outcome = "fail";
  summary.finishedAt = new Date().toISOString();
  writeFileSync(join(evidence, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ outcome: summary.outcome, evidence, screenshots: summary.screenshots.length, console: summary.consoleStats, buildId: build?.buildId }));
  if (summary.outcome !== "pass") process.exitCode = 1;
}
