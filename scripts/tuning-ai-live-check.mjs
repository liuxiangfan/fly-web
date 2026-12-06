// 本机 AI 联调：先启动 npm run tuning:serve。默认只到确认页；TUNING_AI_LIVE_SEND=1 才准发送一次。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import puppeteer from "puppeteer-core";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const url = new URL(process.env.TUNING_AI_LIVE_URL ?? "http://127.0.0.1:8787/");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "真实联调只允许连接本机同源代理");
const sendLive = process.env.TUNING_AI_LIVE_SEND === "1";
const shotDir = "D:/test-artifacts/quaternion-attitude/visual/tuning-stage2";
mkdirSync(shotDir, { recursive: true });
const candidates = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].filter(path => path && existsSync(path));
const profile = testArtifactTempDir("smoke", "tuning-ai-live-");
const errors = [];
let browser;
try {
  browser = await puppeteer.launch({
    executablePath: candidates[0], userDataDir: profile, headless: true,
    defaultViewport: { width: 1440, height: 900 }, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage();
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", error => errors.push(String(error)));
  const requests = [];
  let allowAdvice = false;
  let blockedAdvice = 0;
  let sentAdvice = 0;
  let adviseBody = "";
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on("request", async request => {
    const target = new URL(request.url());
    if (target.pathname.startsWith("/api/ai/")) requests.push(target.pathname);
    try {
      if (target.pathname === "/api/ai/advise") {
        if (!allowAdvice || sentAdvice !== 0 || target.origin !== url.origin || request.method() !== "POST") {
          blockedAdvice++;
          await request.abort();
          return;
        }
        sentAdvice++;
        adviseBody = request.postData() ?? "";
      }
      await request.continue();
    } catch (error) { errors.push(String(error)); }
  });

  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.attitudeDemo?.tuning));
  await page.click("#btn-tuning-open");
  await page.waitForFunction(() => document.querySelector("#tuning-workbench")?.open === true);
  assert.deepEqual(requests, [], "打开面板不得探测 AI");
  const jobId = await page.evaluate(() => window.attitudeDemo.tuning.state().jobId);
  await page.click("#btn-tuning-run");
  await page.waitForFunction(id => {
    const state = window.attitudeDemo.tuning.state();
    return state.jobId > id && !state.running;
  }, { timeout: 120000 }, jobId);
  const grid = await page.evaluate(() => window.attitudeDemo.tuning.state());
  assert.equal(grid.result?.mode, "exploratory", grid.status);
  assert.equal(grid.result.holdout.length, 0);
  assert.equal(await page.$eval("#btn-tuning-apply", el => el.checkVisibility() && !el.disabled), false);
  assert.deepEqual(requests, [], "本地网格不得访问 AI");

  await page.click("#btn-ai-request");
  await page.waitForSelector("#btn-ai-send:enabled", { visible: true, timeout: 15000 });
  assert.deepEqual(requests, ["/api/ai/session"], "首次分析应自动连接，确认前不得发送");
  const confirmText = await page.$eval("#ai-confirm-text", el => el.textContent ?? "");
  const byteCount = Number(confirmText.match(/(\d+)\s*字节/)?.[1]);
  assert.ok(byteCount > 0, "确认页应显示待发送字节数");
  await page.$eval("#btn-ai-send", el => el.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: `${shotDir}/live-ai-confirm.png`, fullPage: false });
  console.log(`[shot] ${shotDir}/live-ai-confirm.png`);

  if (!sendLive) {
    await page.locator("#btn-ai-dismiss").click();
    await page.waitForSelector("#btn-ai-send", { hidden: true });
    assert.equal(sentAdvice, 0);
    assert.deepEqual(requests, ["/api/ai/session"]);
    console.log("[PASS] 本机 AI 已连接；关闭确认后未发送模型请求");
  } else {
    allowAdvice = true;
    await page.click("#btn-ai-send");
    await page.waitForFunction(() => document.querySelector("#ai-result")?.textContent?.trim() ||
      /失败|错误/.test(document.querySelector("#ai-status")?.textContent ?? ""), { timeout: 120000 });
    allowAdvice = false;
    await page.waitForNetworkIdle({ timeout: 15000 });
    assert.equal(sentAdvice, 1, "真实联调只允许发送一次");
    assert.deepEqual(requests, ["/api/ai/session", "/api/ai/advise"]);
    const state = await page.evaluate(() => {
      const actionable = selector => {
        const el = document.querySelector(selector);
        return el.checkVisibility() && !el.disabled;
      };
      return {
        status: document.querySelector("#ai-status")?.textContent ?? "",
        result: document.querySelector("#ai-result")?.textContent?.trim(),
        pageText: document.body.textContent ?? "",
        storage: JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
        canApply: actionable("#btn-tuning-apply"),
        canSend: actionable("#btn-ai-send"),
        hasCandidateChecks: Boolean(document.querySelector("#ai-result .tuning-candidate-list input[type=checkbox]")),
        hasRecompute: [...document.querySelectorAll("#ai-result button")].some(el => /复算.*候选/.test(el.textContent ?? "")),
      };
    });
    assert.ok(state.result, state.status);
    assert.equal(state.canApply, false, "AI 建议不得解锁应用");
    assert.equal(state.canSend, false, "一次确认之后不能再发送");
    assert.ok(!state.hasRecompute || state.hasCandidateChecks, "复算入口必须配合候选复选框");
    assert.equal(/\bsk-[A-Za-z0-9_-]{8,}/.test(state.pageText + state.storage), false, "Key 不得出现在页面或存储");
    const { summaryText } = JSON.parse(adviseBody);
    assert.equal(JSON.parse(summaryText).estimator, "mahony");
    assert.equal(Buffer.byteLength(summaryText, "utf8"), byteCount);
    assert.doesNotMatch(summaryText, /"frames"|"holdout"|"holdoutSeeds"|"finalQuats"|\bsk-[A-Za-z0-9_-]{8,}/);
    writeFileSync(`${shotDir}/last-ai-summary.json`, summaryText, "utf8");
    await page.$eval("#ai-result", el => el.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: `${shotDir}/live-ai.png`, fullPage: false });
    console.log("[PASS] 真实本机 AI：一次显式确认、一次请求，建议未解锁应用");
    console.log(`[shot] ${shotDir}/live-ai.png`);
  }
  assert.equal(blockedAdvice, 0, "页面尝试了未经确认或重复的模型请求（已拦截）");
  assert.deepEqual(errors, []);
} finally {
  try { await browser?.close(); } finally { cleanupArtifactDir(profile); }
}
