#!/usr/bin/env node
/**
 * 本机调参 AI 代理：同源提供 dist 与 /api/ai/*，只绑定回环地址。
 *
 * 用法：
 *   TUNING_AI_BASE_URL=http://127.0.0.1:11434/v1 TUNING_AI_MODEL=qwen2.5 \
 *   TUNING_AI_KEY=... node scripts/tuning-ai-server.mjs
 *
 * 公网上游只允许 HTTPS；HTTP 只允许回环模型。上游在进程启动时锁定，
 * 浏览器不能改转发地址；Key 只驻留服务进程，不回传、不写报告。
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const AI_KIND = "quaternion-attitude-demo/ai-suggestion";
const SESSION = randomBytes(32).toString("hex");
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 1024 * 1024;
export const MAX_SUMMARIES = 1024;

const asString = (v) => typeof v === "string" ? v.trim() : "";
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const isLoopback = (host) => host === "127.0.0.1" || host === "localhost" || host === "::1";
const short = (value, max = 500) => asString(value).slice(0, max);
const list = (v, max = 12, len = 500) =>
  Array.isArray(v) && v.length <= max && v.every(item => typeof item === "string") ? v.map(item => short(item, len)) : null;

export function validateUpstream(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopback(url.hostname)) return url;
  return null;
}

// 仅作为建议的外层边界；更窄的任务搜索域与步距由本地复算校验。
const suggestionSpecs = {
  mahony: { name: "Mahony", keys: ["kp", "ki"], ranges: { kp: [0, 100], ki: [0, 100] }, example: { kp: [0.5, 1.5], ki: [0, 0.1] } },
  madg: { name: "Madgwick", keys: ["beta"], ranges: { beta: [0.01, 1] }, example: { beta: [0.05, 0.2] } },
  comp: { name: "互补滤波", keys: ["alpha"], ranges: { alpha: [0.05, 5] }, example: { alpha: [0.1, 2] } },
  kalman: {
    name: "ESKF", keys: ["gyroNoiseDps", "obsNoise"],
    ranges: { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] },
    example: { gyroNoiseDps: [0.05, 0.5], obsNoise: [0.01, 0.2] },
  },
};

// 校验投影后的字段树，不重写文本：确认 hash 与上游收到的字节保持一致。
const fields = (value, required, optional = []) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const strings = value => Array.isArray(value) && value.every(item => typeof item === "string");
const scalars = (value, keys) => fields(value, keys) && keys.every(key => value[key] === null || finite(value[key]));

export function validateAiSummary(summary) {
  if (!fields(summary, ["schema", "estimator", "source", "evaluation", "objective", "parameters", "baseline", "data", "search", "restrictions"], ["round", "parameterMeaning"]) ||
      summary.schema !== 1 || !Object.keys(suggestionSpecs).includes(summary.estimator) ||
      !["simulation", "recorded-imu"].includes(summary.source) || !["physical", "static", "diagnostic"].includes(summary.evaluation) ||
      !strings(summary.restrictions)) return false;
  const { estimator, source } = summary, keys = suggestionSpecs[estimator].keys;
  if (!fields(summary.objective, ["minImprovementDeg", "maxErrorDeg"]) || !finite(summary.objective.minImprovementDeg) ||
      !(summary.objective.maxErrorDeg === null || finite(summary.objective.maxErrorDeg)) || !fields(summary.parameters, keys)) return false;
  for (const key of keys) {
    const spec = summary.parameters[key];
    if (!fields(spec, ["control", "search"]) || !fields(spec.control, ["min", "max", "step"]) ||
        !Object.values(spec.control).every(finite) || spec.control.step <= 0 || spec.control.min >= spec.control.max ||
        !fields(spec.search, ["min", "max"]) || !Object.values(spec.search).every(finite) ||
        spec.search.min > spec.search.max || spec.search.min < spec.control.min || spec.search.max > spec.control.max) return false;
  }
  const checkDiagnostics = value => {
    const nees = ["mean", "n", "steadyMean", "steadyN"];
    return fields(value, ["interpretation", "neesAtt", "nisAccel", "nisMag", "health", ...(source === "simulation" ? ["neesBias"] : [])]) &&
      value.interpretation === "diagnostic-only; no chi-square acceptance" && scalars(value.neesAtt, nees) &&
      (source !== "simulation" || scalars(value.neesBias, nees)) &&
      scalars(value.nisAccel, [...nees, "rejected"]) && scalars(value.nisMag, [...nees, "rejected"]) &&
      fields(value.health, ["checked", "numericalFaults", "covarianceResets"]) && typeof value.health.checked === "boolean" &&
      [value.health.numericalFaults, value.health.covarianceResets].every(item => item === null || finite(item));
  };
  const checkMetrics = value => {
    if (fields(value, [])) return true; // 无该算法的误差样本时，投影可能为空。
    const metricKeys = ["n", "mean", "rmse", "max", "p50", "p95", "steadyRmse", "tiltSo3Rmse", "yawSo3Rmse",
      ...(estimator === "comp" || estimator === "kalman" ? ["convergedAt", "steadyFromSec"] : []),
      ...(estimator === "comp" ? ["steadyErrorStdDeg"] : [])];
    return fields(value, [...metricKeys, ...(estimator === "kalman" ? ["diagnostics"] : [])]) &&
      metricKeys.every(key => value[key] === null || finite(value[key])) && (estimator !== "kalman" || checkDiagnostics(value.diagnostics));
  };
  const checkBehavior = value => value === null || source === "recorded-imu" &&
    fields(value, ["driftMaxDeg", "driftRmsDeg", "frameRateMaxDps", "frameRateRmsDps", "accelAlignRmsDeg", "accelAlignMaxDeg", "accel", "mag"]) &&
    ["driftMaxDeg", "driftRmsDeg", "frameRateMaxDps", "frameRateRmsDps", "accelAlignRmsDeg", "accelAlignMaxDeg"].every(key => value[key] === null || finite(value[key])) &&
    ["accel", "mag"].every(key => scalars(value[key], ["applied", "rejected", "invalid", "unobserved"]));
  const checkRuns = runs => Array.isArray(runs) && runs.every(run => fields(run, ["case", "seed", "termination", "metrics", "behavior"]) &&
    typeof run.case === "string" && Number.isSafeInteger(run.seed) && typeof run.termination === "string" && checkMetrics(run.metrics) && checkBehavior(run.behavior));
  if (!fields(summary.baseline, [...keys, "runs"]) || !keys.every(key => finite(summary.baseline[key])) || !checkRuns(summary.baseline.runs) ||
      !Array.isArray(summary.search) || !summary.search.every(item => fields(item, ["candidate", "runs"]) &&
        fields(item.candidate, [...keys, "origin"]) && keys.every(key => finite(item.candidate[key])) &&
        ["grid", "refine", "user", "ai"].includes(item.candidate.origin) && checkRuns(item.runs))) return false;
  const data = summary.data;
  if (source === "simulation") {
    if (summary.evaluation !== "physical" || !fields(data, ["source", "scenarios", "searchSeeds", "captureCompleteness",
      ...(estimator === "kalman" ? ["durationSec", "steadyFromSec", "magEnabled", "gateMode", "covarianceResetEnabled"] : [])]) ||
        data.source !== source || !strings(data.scenarios) || !Array.isArray(data.searchSeeds) || !data.searchSeeds.every(Number.isSafeInteger) ||
        data.captureCompleteness !== "not-applicable") return false;
    if (estimator === "kalman" && (![data.durationSec, data.steadyFromSec].every(finite) || typeof data.magEnabled !== "boolean" ||
        typeof data.gateMode !== "string" || typeof data.covarianceResetEnabled !== "boolean")) return false;
  } else if (!fields(data, ["source", "search", "captureCompleteness"]) || data.source !== source || data.captureCompleteness !== "unknown" ||
      !fields(data.search, ["sha256", "frameCount", "durationSec", "reference", "imuCalibrated"]) ||
      typeof data.search.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.search.sha256) || !Number.isSafeInteger(data.search.frameCount) ||
      !finite(data.search.durationSec) || !["external", "none"].includes(data.search.reference) ||
      !(data.search.imuCalibrated === null || typeof data.search.imuCalibrated === "boolean")) return false;
  if (Object.hasOwn(summary, "parameterMeaning") && (!fields(summary.parameterMeaning, [], keys) || !Object.values(summary.parameterMeaning).every(value => typeof value === "string"))) return false;
  if (Object.hasOwn(summary, "round")) {
    const round = summary.round;
    if (!fields(round, ["index", "total", "requestsUsed", "requestLimit", "candidatesUsed", "candidateLimit"]) ||
        !Object.values(round).every(Number.isSafeInteger) || round.index < 1 || round.index > round.total || round.total > 8 ||
        round.requestsUsed < 0 || round.requestsUsed > round.requestLimit || round.candidatesUsed < 0 || round.candidatesUsed > round.candidateLimit) return false;
  }
  return true;
}

export function extractSuggestion(content, estimator = "mahony") {
  if (!Object.keys(suggestionSpecs).includes(estimator)) throw new Error("AI 建议算法非法");
  const { keys, ranges } = suggestionSpecs[estimator];
  const candidateLimit = estimator === "comp" || estimator === "kalman" ? 4 : 8;
  const inRange = (key, value) => finite(value) && value >= ranges[key][0] && value <= ranges[key][1];
  const text = short(content, 20000)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("上游没有返回 JSON 对象");
  let raw;
  try { raw = JSON.parse(text.slice(start, end + 1)); } catch { throw new Error("上游 JSON 无法解析"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("AI 建议必须是对象");
  const allowed = new Set(["observations", "hypotheses", "searchSpace", "candidates", "validation", "risks"]);
  if (Object.keys(raw).some(key => !allowed.has(key))) throw new Error("AI 建议含未知字段");
  const observations = list(raw.observations);
  const hypotheses = list(raw.hypotheses);
  const validation = list(raw.validation, 8);
  const risks = list(raw.risks, 8);
  if (!observations || !hypotheses || !validation || !risks) throw new Error("AI 建议数组字段非法");
  let searchSpace = null;
  if (raw.searchSpace !== undefined) {
    const space = raw.searchSpace;
    if (!space || typeof space !== "object" || Array.isArray(space)) throw new Error("searchSpace 非法");
    if (Object.keys(space).some(key => !keys.includes(key))) throw new Error(`searchSpace 只允许 ${keys.join("/")}`);
    searchSpace = {};
    for (const key of keys) {
      if (space[key] === undefined) continue;
      const range = space[key];
      const pair = Array.isArray(range) && range.length === 2 ? range
        : range && typeof range === "object" && !Array.isArray(range) &&
            Object.keys(range).sort().join(",") === "max,min" ? [range.min, range.max]
          : null;
      if (!pair || !inRange(key, pair[0]) || !inRange(key, pair[1]) || pair[0] > pair[1]) {
        throw new Error(`searchSpace.${key} 非法`);
      }
      searchSpace[key] = [pair[0], pair[1]];
    }
  }
  let candidates = [];
  if (raw.candidates !== undefined) {
    if (!Array.isArray(raw.candidates) || raw.candidates.length > candidateLimit) throw new Error(`candidates 必须是至多 ${candidateLimit} 项的数组`);
    candidates = raw.candidates.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== keys.length ||
          Object.keys(item).some(key => !keys.includes(key))) {
        throw new Error(`candidates[${index}] 必须且只包含 ${keys.join("/")}`);
      }
      if (!keys.every(key => inRange(key, item[key]))) throw new Error(`candidates[${index}] 参数越界`);
      return Object.fromEntries(keys.map(key => [key, item[key]]));
    });
  }
  return {
    schema: 1, kind: AI_KIND, observations, hypotheses,
    searchSpace, candidates, validation, risks,
  };
}

function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error("request too large")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2",
  ".woff": "font/woff", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json",
};

function serveStatic(res, dist, pathname) {
  const target = pathname === "/" ? "/index.html" : pathname;
  const file = resolve(dist, `.${target}`);
  if (!file.startsWith(resolve(dist) + sep) || !existsSync(file) || !statSync(file).isFile()) {
    json(res, 404, { error: "not_found" });
    return;
  }
  const data = readFileSync(file);
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": data.length,
    "cache-control": target === "/index.html" ? "no-cache" : "public, max-age=3600",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

export function createTuningAiServer(options) {
  const {
    dist, port = 8787, upstreamBase, model, apiKey = "", timeoutMs = 120000, maxTokens = 8192,
    fetchImpl = fetch,
  } = options;
  const upstream = upstreamBase ? validateUpstream(upstreamBase) : null;
  if (upstreamBase && !upstream) throw new Error("上游必须是 HTTPS 或回环 HTTP");
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([...allowedHosts].map(host => `http://${host}`));
  const ready = Boolean(upstream && model);
  const seenHashes = new Set();
  let inFlight = false;
  const server = createServer(async (req, res) => {
    const host = req.headers.host ?? "";
    const origin = req.headers.origin ?? "";
    if (!allowedHosts.has(host)) { json(res, 403, { error: "bad_host" }); return; }
    if (origin && !allowedOrigins.has(origin)) { json(res, 403, { error: "bad_origin" }); return; }
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname === "/api/ai/session" && req.method === "GET") {
      json(res, 200, {
        configured: ready, token: SESSION,
        model: model ?? null, upstreamHost: upstream ? upstream.host : null,
        estimators: Object.keys(suggestionSpecs),
        limits: { timeoutMs, maxInputBytes: MAX_BODY },
      });
      return;
    }
    if (url.pathname === "/api/ai/advise") {
      if (req.method !== "POST") { json(res, 405, { error: "method" }); return; }
      if (req.headers["x-tuning-session"] !== SESSION) { json(res, 403, { error: "session" }); return; }
      if (!ready || !upstream) { json(res, 503, { error: "upstream_not_configured" }); return; }
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
        json(res, 415, { error: "content_type" }); return;
      }
      let payload;
      try { payload = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: "bad_body" }); return; }
      const summaryText = typeof payload?.summaryText === "string" ? payload.summaryText : "";
      if (!summaryText || Buffer.byteLength(summaryText) > 100000) { json(res, 400, { error: "bad_summary" }); return; }
      if (payload.summarySha256 !== createHash("sha256").update(summaryText).digest("hex")) {
        json(res, 409, { error: "summary_changed" }); return;
      }
      let summary;
      try { summary = JSON.parse(summaryText); } catch { json(res, 400, { error: "bad_summary" }); return; }
      if (!validateAiSummary(summary)) { json(res, 400, { error: "bad_summary" }); return; }
      if (inFlight) { json(res, 429, { error: "busy" }); return; }
      if (seenHashes.has(payload.summarySha256)) { json(res, 409, { error: "summary_replayed" }); return; }
      if (seenHashes.size >= MAX_SUMMARIES) { json(res, 429, { error: "summary_limit" }); return; }
      const estimator = summary.estimator;
      const { name, keys, ranges, example } = suggestionSpecs[estimator];
      const allowedKeys = keys.join("/");
      const bounds = keys.map(key => `${key}: ${ranges[key][0]}≤min≤max≤${ranges[key][1]}`).join("；");
      const controller = new AbortController();
      const disconnect = () => { if (!res.writableEnded) controller.abort(); };
      res.once("close", disconnect);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      seenHashes.add(payload.summarySha256); inFlight = true;
      try {
        const endpoint = new URL(upstream.href.replace(/\/$/, "") + "/chat/completions");
        const upstreamResponse = await fetchImpl(endpoint, {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            max_tokens: maxTokens,
            messages: [
              {
                role: "system",
                content: `你是 ${name} 姿态滤波调参顾问。只根据用户提供的实验摘要分析；不声称未实测的改善，不要求上传原始数据。` +
                  "只返回一个 JSON 对象，不要 Markdown 代码围栏或额外解释。字段：observations、hypotheses、searchSpace、candidates、validation、risks。" +
                  `searchSpace 示例：${JSON.stringify(example)}；只允许 ${allowedKeys}，各键有限且 ${bounds}；范围可写为 [min,max] 或 {min,max}。` +
                  `candidates 最多${estimator === "comp" || estimator === "kalman" ? 4 : 8}组，每组必须且只含 ${allowedKeys}，各键同样在上述各自范围内。` +
                  (estimator === "comp" ?
                    "alpha 是融合速率，单位 s⁻¹，不是 0–1 权重。对照入带时刻与稳态波动，排序仍用当前评价目标；没有姿态真值时不得推断精度。" +
                    "只调整 alpha，其余参数和开关冻结；最多2轮、每轮4组、AI累计8个、总候选20个，最终一组独立留出后停止追加。" : "") +
                  (estimator === "kalman" ?
                    "gyroNoiseDps 与 obsNoise 均为标准差 σ；gyroNoiseDps 单位 °/s，换算为 rad/s 后按 σ²dt 注入 Q。" +
                    "R 对应归一化方向残差：加速度方向用 obsNoise²，磁方向用 max(2×obsNoise,0.04)²，不是原始传感器噪声方差。" +
                    "NIS/NEES 仅作诊断，不作为严格卡方一致性证明或优化目标。" +
                    "只调整这两项 σ，冻结其余参数（零偏随机游走、门控、初始协方差、磁开关及 IMU 设置）；不声称未经本地复算验证的改善。" : ""),
              },
              { role: "user", content: `调参实验摘要 JSON（唯一数据来源）：\n${summaryText}` },
            ],
          }),
        });
        if (!upstreamResponse.ok) {
          controller.abort();
          json(res, 502, { error: "upstream_http", status: upstreamResponse.status }); return;
        }
        const chunks = [], reader = upstreamResponse.body?.getReader();
        let responseSize = 0;
        if (reader) try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            responseSize += value.byteLength;
            if (responseSize > MAX_RESPONSE) {
              controller.abort();
              throw new Error("upstream_too_large");
            }
            chunks.push(Buffer.from(value));
          }
        } finally { reader.releaseLock(); }
        const responseText = Buffer.concat(chunks).toString("utf8");
        let envelope;
        try { envelope = JSON.parse(responseText); } catch { json(res, 502, { error: "upstream_json" }); return; }
        const choice = envelope?.choices?.[0];
        const content = choice?.message?.content;
        if (choice?.finish_reason === "length") {
          json(res, 502, {
            error: "upstream_truncated",
            message: "上游在输出上限内未完成（推理模型可能耗尽 max_tokens）；请提高 TUNING_AI_MAX_TOKENS 后重启本机服务",
          });
          return;
        }
        if (typeof content !== "string") { json(res, 502, { error: "upstream_shape" }); return; }
        let suggestion;
        try { suggestion = extractSuggestion(content, estimator); }
        catch (error) { json(res, 502, { error: "suggestion_invalid", message: error instanceof Error ? error.message : String(error) }); return; }
        json(res, 200, {
          suggestion, model, upstreamHost: upstream.host,
          usage: envelope.usage && typeof envelope.usage === "object" ? envelope.usage : null,
        });
      } catch (error) {
        json(res, 502, { error: error?.message === "upstream_too_large" ? "upstream_too_large"
          : error?.name === "AbortError" ? "timeout" : "upstream_unreachable" });
      } finally {
        clearTimeout(timer);
        res.off("close", disconnect); inFlight = false;
      }
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(res, dist, url.pathname);
      return;
    }
    json(res, 404, { error: "not_found" });
  });
  return { server, session: SESSION, ready };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const dist = resolve(process.env.TUNING_AI_DIST ?? join(root, "dist"));
  const port = Number(process.env.TUNING_AI_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("TUNING_AI_PORT 非法");
  const { server, ready } = createTuningAiServer({
    dist,
    port,
    upstreamBase: process.env.TUNING_AI_BASE_URL ?? "",
    model: process.env.TUNING_AI_MODEL ?? "",
    apiKey: process.env.TUNING_AI_KEY ?? "",
    timeoutMs: Number(process.env.TUNING_AI_TIMEOUT_MS ?? 120000),
    maxTokens: Number(process.env.TUNING_AI_MAX_TOKENS ?? 8192),
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[ai] 本机调参页：http://127.0.0.1:${port}/`);
    console.log(ready ? "[ai] 上游已配置（Key 不显示）" : "[ai] 未配置上游；本地调参与报告仍可用");
  });
}
