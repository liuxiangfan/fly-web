// 统一调参流程：同源代理 + 回环假上游，不访问公网，不需要真实 Key。
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { createTuningAiServer } from "./tuning-ai-server.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const KEY = "stage2-secret-key";
const LATE_MARKER = "来自旧数据的迟到建议";
const dist = fileURLToPath(new URL("../dist-desktop", import.meta.url));
const shotDir = "D:/test-artifacts/quaternion-attitude/visual/tuning-stage2";
mkdirSync(shotDir, { recursive: true });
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

const upstreamBodies = [];
let replyLate;
const releaseLate = () => {
  const reply = replyLate;
  replyLate = undefined;
  reply?.();
};
const upstreamServer = createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const call = upstreamBodies.push(JSON.parse(body));
    const late = call === 2;
    const content = JSON.stringify({
      observations: [late ? LATE_MARKER : "候选 Kp 提升后稳态误差略降"],
      hypotheses: ["可进一步缩小 Ki 范围验证"],
      searchSpace: { kp: [0.8, 2], ki: [0, 0.3] },
      candidates: [{ kp: 1.5, ki: 0.1 }],
      validation: ["用独立日志复算"],
      risks: ["不要据此宣称全部工况更优"],
    });
    const text = JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 88 } });
    const reply = () => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (late) {
      replyLate = reply;
      upstreamServer.emit("late-advice");
    } else reply();
  });
});
const upstreamPort = await listen(upstreamServer);
const port = await freePort();
const proxy = createTuningAiServer({
  dist, port, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`,
  model: "fake-stage2", apiKey: KEY,
});
const proxyRequest = proxy.server.listeners("request")[0];
let staleSession = false;
proxy.server.off("request", proxyRequest);
proxy.server.on("request", (req, res) => {
  if (staleSession && req.url === "/api/ai/session") {
    staleSession = false;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ configured: true, token: "expired-test-session", model: "fake-stage2", upstreamHost: `127.0.0.1:${upstreamPort}` }));
  } else void proxyRequest(req, res);
});
await listen(proxy.server, port);

const candidates = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].filter(path => path && existsSync(path));
const profile = testArtifactTempDir("smoke", "tuning-ai-");
const errors = [];
let browser;
let page;
try {
  browser = await puppeteer.launch({
    executablePath: candidates[0], userDataDir: profile, headless: true,
    defaultViewport: { width: 1440, height: 900 }, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  page = await browser.newPage();
  const expectedRejectionErrors = [];
  page.on("console", message => {
    if (message.type() !== "error") return;
    if (message.location().url.endsWith("/api/ai/advise") && /status of 403/.test(message.text())) expectedRejectionErrors.push(message.text());
    else errors.push(message.text());
  });
  page.on("pageerror", error => errors.push(String(error)));
  const requests = [];
  const advice = [];
  let lateDelivery;
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/ai/")) return;
    requests.push(path);
    if (path === "/api/ai/advise") advice.push(request);
  });
  const settleLate = (request, delivery) => {
    if (request !== advice[1]) return;
    lateDelivery = delivery;
    upstreamServer.emit("late-browser-settled");
  };
  page.on("requestfinished", request => settleLate(request, "已返回"));
  page.on("requestfailed", request => settleLate(request, request.failure()?.errorText ?? "请求中止"));
  const runJob = async action => {
    const before = await page.evaluate(() => window.attitudeDemo.tuning.state().jobId);
    await action();
    await page.waitForFunction(id => {
      const state = window.attitudeDemo.tuning.state();
      return state.jobId > id && !state.running;
    }, { timeout: 120000 }, before);
    const state = await page.evaluate(() => window.attitudeDemo.tuning.state());
    assert.equal(state.result?.mode, "exploratory", state.status);
    assert.equal(state.result.holdout.length, 0);
    return state;
  };
  const prepare = async () => {
    await page.click("#btn-ai-request");
    await page.waitForSelector("#btn-ai-send:enabled", { visible: true, timeout: 15000 });
  };
  const params = () => page.evaluate(() => window.attitudeDemo.experiment.config(10).estimators.mahony.params);

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle0", timeout: 30000 });
  await page.click("#btn-tuning-open");
  await page.waitForFunction(() => document.querySelector("#tuning-workbench")?.open === true);
  assert.deepEqual(requests, [], "打开面板不得探测本机 AI");
  await runJob(() => page.click("#btn-tuning-run"));
  assert.deepEqual(requests, [], "运行网格不得访问 AI");
  const beforeAi = await params();
  assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility() && !el.disabled), false);

  await prepare();
  assert.deepEqual(requests, ["/api/ai/session"], "首次分析只能自动连接会话，不得发送摘要");
  await page.click("#btn-ai-dismiss");
  await page.waitForSelector("#btn-ai-send", { hidden: true });
  assert.match(await page.$eval("#ai-status", el => el.textContent ?? ""), /未发送/);
  assert.equal(await page.evaluate(() => window.attitudeDemo.tuning.state().aiRequestsUsed), 0, "不发送不得消耗请求额度");
  assert.deepEqual(requests, ["/api/ai/session"], "点不发送不得提交摘要");
  assert.equal(upstreamBodies.length, 0, "点不发送不得调用上游");
  await page.screenshot({ path: `${shotDir}/ai-dismiss.png`, fullPage: false });
  await prepare();
  assert.deepEqual(requests, ["/api/ai/session", "/api/ai/session"], "重新确认要读当前代理会话");
  const confirmText = await page.$eval("#ai-confirm-text", el => el.textContent ?? "");
  assert.match(confirmText, /fake-stage2/);
  const byteCount = Number(confirmText.match(/(\d+)\s*字节/)?.[1]);
  assert.ok(byteCount > 0, confirmText);
  assert.equal(upstreamBodies.length, 0, "未确认不得调用上游");
  await page.$eval("#btn-ai-send", el => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: `${shotDir}/ai-confirm.png`, fullPage: false });
  await page.$eval("#btn-ai-send", el => { el.click(); el.click(); });
  const check = "#ai-result .tuning-candidate-list input[type=checkbox]";
  await page.waitForSelector(check, { visible: true, timeout: 15000 });
  assert.deepEqual(requests, ["/api/ai/session", "/api/ai/session", "/api/ai/advise"], "重复点击确认不得重复提交");
  assert.equal(upstreamBodies.length, 1, "一次确认只能调用一次上游");
  const { summaryText: summary } = JSON.parse(await advice[0].fetchPostData());
  assert.equal(JSON.parse(summary).estimator, "mahony");
  assert.equal(Buffer.byteLength(summary, "utf8"), byteCount);
  assert.doesNotMatch(summary, /"frames"|"finalQuats"|"holdout"|"holdoutSeeds"|stage2-secret-key/);
  const upstreamMessages = upstreamBodies[0].messages;
  const upstreamText = upstreamMessages.find(message => message.role === "user")?.content ?? "";
  assert.equal(upstreamText.slice(upstreamText.indexOf("\n") + 1), summary, "代理必须原样转发已确认的选参摘要");
  assert.ok(upstreamMessages.every(message => !message.content.includes(KEY)));

  const ui = await page.evaluate(() => ({
    text: document.querySelector("#ai-result")?.textContent ?? "",
    pageText: document.body.textContent ?? "",
    storage: JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
    canApply: document.querySelector("#btn-tuning-apply").matches(":enabled") && document.querySelector("#btn-tuning-apply").checkVisibility(),
    canSend: document.querySelector("#btn-ai-send").matches(":enabled") && document.querySelector("#btn-ai-send").checkVisibility(),
  }));
  assert.match(ui.text, /待验证假设/);
  assert.doesNotMatch(ui.pageText + ui.storage, /stage2-secret-key/, "Key 不得回传页面或持久存储");
  assert.equal(ui.canApply, false, "AI 建议不得解锁应用");
  assert.equal(ui.canSend, false, "再次发送必须重新准备、重新确认");
  assert.equal(await page.$$eval(check, boxes => boxes.length), 1);
  if (!await page.$eval(check, el => el.checked)) await page.click(check);
  await page.$eval("#ai-result", el => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: `${shotDir}/ai-suggestion.png`, fullPage: false });
  const round = await runJob(async () => {
    assert.equal(await page.$$eval("#ai-result button", buttons => {
      const button = buttons.find(el => /复算.*候选/.test(el.textContent ?? ""));
      if (!button || button.disabled) return false;
      button.click();
      return true;
    }), true, "候选必须用卡片按钮复算");
  });
  assert.deepEqual(round.result.search.filter(item => item.candidate.origin === "ai").map(item => item.candidate.effective), [{ kp: 1.5, ki: 0.1 }]);
  assert.deepEqual(await params(), beforeAi, "AI 候选复算不得改变左侧解算器参数");
  assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility() && !el.disabled), false);
  assert.equal(upstreamBodies.length, 1, "本地复算不得调用 AI");

  // 第二次请求故意卡在假上游，等新种子网格已完成才能响应。
  await prepare();
  assert.equal(requests.filter(path => path === "/api/ai/session").length, 3, "第二轮确认应重新读取会话");
  assert.equal(upstreamBodies.length, 1, "准备第二轮不得调用上游");
  await Promise.all([
    once(upstreamServer, "late-advice", { signal: AbortSignal.timeout(15000) }),
    page.click("#btn-ai-send"),
  ]);
  const changed = await page.evaluate(() => {
    const { experiment } = window.attitudeDemo;
    const archive = experiment.archive();
    archive.config.seed = (archive.config.seed + 1) >>> 0;
    return experiment.importArchive(archive);
  });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  const fresh = await runJob(() => page.click("#btn-tuning-run"));
  assert.notDeepEqual(fresh.result.baseline.map(run => run.seed), round.result.baseline.map(run => run.seed));
  const waitLate = lateDelivery ? null : once(upstreamServer, "late-browser-settled", { signal: AbortSignal.timeout(15000) });
  releaseLate();
  await waitLate;
  const afterLate = await page.evaluate(() => window.attitudeDemo.tuning.state());
  for (const field of ["jobId", "running", "result", "best", "accepted", "holdoutUsed", "aiRequestsUsed", "aiCandidatesUsed"]) {
    assert.deepEqual(afterLate[field], fresh[field], `迟到建议不得覆盖 ${field}`);
  }
  assert.equal(await page.$$eval(check, boxes => boxes.some(el => el.checkVisibility() && !el.disabled)), false);
  assert.ok(!(await page.$eval("#ai-result", el => el.textContent ?? "")).includes(LATE_MARKER), "旧建议不得渲染到新结果");
  assert.equal(upstreamBodies.length, 2, "只允许两次显式确认，没有自动重试");
  assert.deepEqual(requests, ["/api/ai/session", "/api/ai/session", "/api/ai/advise", "/api/ai/session", "/api/ai/advise"]);
  assert.deepEqual(await params(), beforeAi);
  await page.$eval("#tuning-result", el => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: `${shotDir}/ai-late-ignored.png`, fullPage: false });

  // 模拟代理在显示确认与提交之间更换会话，真实代理必须在转发前拒绝旧会话。
  staleSession = true;
  await prepare();
  await page.click("#btn-ai-send");
  await page.waitForFunction(() => /会话已变更/.test(document.querySelector("#ai-status")?.textContent ?? ""));
  assert.equal(await page.evaluate(() => window.attitudeDemo.tuning.state().aiRequestsUsed), 0);
  assert.equal(upstreamBodies.length, 2, "过期会话不应到达上游");
  assert.ok(expectedRejectionErrors.length <= 1);
  await page.$eval("#ai-status", el => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: `${shotDir}/ai-session-changed.png`, fullPage: false });
  await prepare();
  await page.click("#btn-ai-dismiss");
  assert.equal(upstreamBodies.length, 2, "取新会话后仍需手动确认，不能自动重试");
  assert.deepEqual(errors, []);
  console.log(`[PASS] 首次分析自动连接、不发送零上游调用、确认防重复、摘要原样转发、Key 隔离、候选仅本地复算、迟到建议丢弃（旧请求：${lateDelivery}） · 构建 ${fresh.result.buildId} · 截图 ${shotDir}`);
} catch (error) {
  if (page) {
    try {
      await page.screenshot({ path: `${shotDir}/ai-failure.png`, fullPage: false });
      console.error(`[shot] ${shotDir}/ai-failure.png`);
    } catch { /* 页面未就绪或已关闭 */ }
  }
  if (errors.length) console.error("[FAIL] 控制台:", errors.join("\n"));
  throw error;
} finally {
  releaseLate();
  try { await browser?.close(); } finally { cleanupArtifactDir(profile); }
  await close(proxy.server);
  await close(upstreamServer);
}
