#!/usr/bin/env node
/**
 * 桌面前端开发代理：同源提供 dist-desktop 与 /api/ai/*，只绑定回环地址。
 *
 * 开发用法（Electron 安装版自行启动代理）：
 *   npm run build:desktop
 *   node scripts/tuning-ai-server.mjs
 * 可在页面中配置 AI，或仅为本次开发进程提供环境变量：
 *   TUNING_AI_BASE_URL=http://127.0.0.1:11434/v1 TUNING_AI_MODEL=qwen2.5 \
 *   TUNING_AI_KEY=... node scripts/tuning-ai-server.mjs
 * TUNING_AI_DIST 可覆盖页面目录；默认 dist-desktop，默认端口 8787。
 *
 * 公网上游只允许 HTTPS；HTTP 只允许回环模型。配置可在同源会话内更新，
 * 开发代理只驻留进程；桌面宿主可注入加密存储。Key 不回传、不写报告。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const AI_KIND = "quaternion-attitude-demo/ai-suggestion";
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 1024 * 1024;
export const MAX_SUMMARIES = 1024;

const asString = (v) => typeof v === "string" ? v.trim() : "";
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const isLoopback = (host) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";
const short = (value, max = 500) => asString(value).slice(0, max);
const list = (v, max = 12, len = 500, apiKey = "") =>
  Array.isArray(v) && v.length <= max && v.every(item => typeof item === "string")
    ? v.map(item => short(apiKey ? item.replaceAll(apiKey, "[已隐藏]") : item, len)) : null;

export function validateUpstream(raw) {
  if (typeof raw !== "string" || /[?#]/.test(raw)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || /^[^:]+:\/\/[^/]*@/.test(raw.trim())) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) return null;
  // 统一存 API 根地址；完整接口地址也只追加一次 /chat/completions。
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "").replace(/\/+$/, "");
  return url;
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
const validLabel = (value, max) => typeof value === "string" && Boolean(value.trim()) &&
  value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const validKey = value => typeof value === "string" && value.length <= 8192 && !/[^\x20-\x7e]/.test(value);
const validModels = value => Array.isArray(value) && value.length <= 20 && value.every(model => validLabel(model, 200));
const nameKey = name => name.trim().toLowerCase();
export const PROFILE_STORAGE_ERROR = "本机加密配置无法读取或保存，原配置文件未被覆盖；本地工作台仍可使用。";

/** 密文载荷与内存配置共用校验；损坏的配置不能变成可覆盖的空配置。 */
export function validateProfileState(value) {
  if (!fields(value, ["profiles", "activeProfileId"]) || !Array.isArray(value.profiles) || value.profiles.length > 20) return false;
  const ids = new Set(), names = new Set();
  for (const profile of value.profiles) {
    if (!fields(profile, ["id", "name", "baseUrl", "model", "models", "apiKey"]) ||
        !validLabel(profile.id, 80) || !validLabel(profile.name, 80) || !validateUpstream(profile.baseUrl) ||
        !validLabel(profile.model, 200) || !validModels(profile.models) || !validKey(profile.apiKey) ||
        ids.has(profile.id) || names.has(nameKey(profile.name))) return false;
    ids.add(profile.id); names.add(nameKey(profile.name));
  }
  return value.profiles.length ? typeof value.activeProfileId === "string" && ids.has(value.activeProfileId) : value.activeProfileId === null;
}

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

export function extractSuggestion(content, estimator = "mahony", apiKey = "") {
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
  // 在解码后的文本 trim/截断之前脱敏，避免 JSON 转义或截断破坏完整 Key 匹配。
  const observations = list(raw.observations, 12, 500, apiKey);
  const hypotheses = list(raw.hypotheses, 12, 500, apiKey);
  const validation = list(raw.validation, 8, 500, apiKey);
  const risks = list(raw.risks, 8, 500, apiKey);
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

const ERROR_MESSAGES = {
  bad_host: "请求地址不受信任，请使用本机代理地址。",
  bad_origin: "请求来源不受信任，请从本机代理页面操作。",
  desktop_auth: "桌面代理认证失败，请从桌面应用内操作。",
  method: "请求方法不支持，请刷新页面后重试。",
  session: "会话已更新，请重新读取配置并确认发送。",
  content_type: "请求必须使用 application/json。",
  bad_body: "请求内容不是有效的 JSON 或超过大小限制。",
  bad_config: "配置格式无效，请填写地址、模型和可选的密钥。",
  bad_base_url: "地址须为 HTTPS 或回环 HTTP，且不能含身份信息、查询参数或片段。",
  base_url_key_required: "API 根地址已更改，请重新填写 API Key，或明确清除已保存的密钥。",
  bad_model: "模型名称不能为空或包含控制字符，请检查模型名称。",
  bad_key: "密钥格式无效，请重新填写或留空清除。",
  bad_name: "配置名称须为 1–80 个字符，且不能包含控制字符。",
  duplicate_name: "已存在同名配置，请使用不同的名称。",
  bad_models: "常用模型最多 20 项，每项须为 1–200 个字符且不能包含控制字符。",
  profile_limit: "最多保存 20 组配置，请先删除不再使用的配置。",
  bad_profile: "配置操作无效，请选择要切换或删除的配置。",
  profile_not_found: "指定配置不存在，请刷新配置列表后重试。",
  storage_unavailable: PROFILE_STORAGE_ERROR,
  storage_failed: PROFILE_STORAGE_ERROR,
  bad_test: "连接测试只接受空 JSON 对象，请重新发起测试。",
  upstream_not_configured: "尚未配置 AI 服务，请先保存地址和模型。",
  bad_summary: "实验摘要格式无效，请重新完成本地对照。",
  summary_changed: "实验摘要已变化，请重新确认要发送的内容。",
  summary_replayed: "此摘要已尝试发送，不能重放；请保留已消耗预算并生成新的摘要。",
  summary_limit: "本进程的摘要请求数量已达上限，请停止追加请求。",
  busy: "已有请求正在进行，请等待结束或取消后再操作。",
  upstream_auth: "上游鉴权失败（401），请检查或更换 API Key。",
  upstream_forbidden: "上游拒绝访问（403），请检查密钥权限和服务访问限制。",
  upstream_model: "上游不接受此模型或接口请求，请检查模型名称、API 根地址及 Chat Completions 兼容性。",
  upstream_rate_limit: "上游请求限流或额度不足，请检查额度并稍后显式重试。",
  upstream_http: "上游服务返回错误，请检查服务状态后重试。",
  upstream_json: "上游返回的内容不是有效 JSON，请检查 Chat Completions 兼容性。",
  upstream_shape: "上游响应结构不兼容，请使用支持 Chat Completions 和 JSON 对象输出的模型。",
  upstream_truncated: "上游在输出上限内未完成（推理模型可能耗尽 max_tokens）；请提高 TUNING_AI_MAX_TOKENS 后重启本机服务。",
  suggestion_invalid: "上游建议不符合参数约束或建议结构，请更换模型或根据新的摘要重新请求。",
  upstream_too_large: "上游响应超过 1 MiB 限制，已中止；请检查服务和模型。",
  timeout: "上游请求超时，已中止；用量可能已经产生，请检查服务后显式重试。",
  cancelled: "请求已取消，上游用量可能已经产生。",
  upstream_unreachable: "无法完成上游连接，请检查地址、网络和服务状态。",
  not_found: "请求的资源不存在，请检查本机代理地址。",
};

function fail(res, status, error, forwarded = false, upstreamStatus) {
  json(res, status, { error, message: ERROR_MESSAGES[error], forwarded,
    ...(upstreamStatus === undefined ? {} : { status: upstreamStatus }) });
}

// 用量只读数字白名单，不能透传上游附带的任意字段或错误回显。
function usageOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const counts = (value, keys) => Object.fromEntries(keys.filter(key => Number.isSafeInteger(value?.[key]) && value[key] >= 0)
    .map(key => [key, value[key]]));
  const usage = counts(raw, ["prompt_tokens", "completion_tokens", "total_tokens"]);
  for (const [key, keys] of [["prompt_tokens_details", ["cached_tokens", "audio_tokens"]],
    ["completion_tokens_details", ["reasoning_tokens", "audio_tokens", "accepted_prediction_tokens", "rejected_prediction_tokens"]]]) {
    const details = counts(raw[key], keys);
    if (Object.keys(details).length) usage[key] = details;
  }
  return Object.keys(usage).length ? usage : null;
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { chunks.length = 0; reject(new Error("request too large")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("aborted", () => reject(new Error("request aborted")));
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
    fail(res, 404, "not_found");
    return;
  }
  const data = readFileSync(file);
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    "content-length": data.length,
    "cache-control": target === "/index.html" ? "no-cache" : "public, max-age=3600",
    "x-content-type-options": "nosniff",
    "x-tuning-ai": "1",
  });
  res.end(data);
}

export function createTuningAiServer(options) {
  const {
    dist, upstreamBase, timeoutMs = 120000, maxTokens = 8192,
    fetchImpl = fetch, contentSecurityPolicy, store, desktopApiToken,
  } = options;
  if (desktopApiToken !== undefined && (typeof desktopApiToken !== "string" ||
      desktopApiToken.length !== 64 || /[^0-9a-f]/i.test(desktopApiToken))) {
    throw new TypeError("桌面代理认证令牌配置无效。");
  }
  const desktopAuth = desktopApiToken === undefined ? null : Buffer.from(desktopApiToken);
  let model = asString(options.model), apiKey = asString(options.apiKey);
  let upstream = upstreamBase ? validateUpstream(upstreamBase) : null;
  if (upstreamBase && !upstream) throw new Error(ERROR_MESSAGES.bad_base_url);
  // store.load() 由宿主在监听之前 await；store 不保留解密后的配置副本。
  let profileState = options.profileState ? structuredClone(options.profileState) : {
    profiles: upstream && model ? [{ id: randomBytes(16).toString("hex"), name: "默认配置",
      baseUrl: upstream.href.replace(/\/+$/, ""), model, models: [model], apiKey }] : [],
    activeProfileId: null,
  };
  if (!options.profileState && profileState.profiles.length) profileState.activeProfileId = profileState.profiles[0].id;
  if (!validateProfileState(profileState)) throw new Error(ERROR_MESSAGES.bad_config);
  const syncActive = () => {
    const active = profileState.profiles.find(profile => profile.id === profileState.activeProfileId);
    upstream = active ? validateUpstream(active.baseUrl) : null;
    model = active?.model ?? ""; apiKey = active?.apiKey ?? "";
  };
  syncActive();
  let activeController, closePromise, pendingSave, storageError;
  let closing = false;
  const ready = () => Boolean(upstream && model);
  const seenHashes = new Set();
  let token = randomBytes(32).toString("hex"), revision = 0, tested = false, inFlight = false;
  const session = () => ({
    configured: ready(), token, model: model || null, upstreamHost: upstream ? upstream.host : null,
    baseUrl: upstream ? upstream.href.replace(/\/+$/, "") : "", hasKey: Boolean(apiKey), revision, tested,
    profiles: profileState.profiles.map(({ id, name, baseUrl, model, models, apiKey }) =>
      ({ id, name, baseUrl, model, models: [...models], hasKey: Boolean(apiKey) })),
    activeProfileId: profileState.activeProfileId, persistence: store ? store.persistence : "session",
    ...(storageError || store?.storageError ? { storageError: PROFILE_STORAGE_ERROR } : {}),
    estimators: Object.keys(suggestionSpecs), limits: { timeoutMs, maxInputBytes: MAX_BODY },
    capabilities: { settings: true, test: true, profiles: true },
  });
  const commitProfiles = async (res, next) => {
    if (store?.persistence === "unavailable") { fail(res, 503, "storage_unavailable"); return; }
    inFlight = true;
    try {
      if (store) {
        pendingSave = Promise.resolve().then(() => store.save(next));
        await pendingSave;
      }
      if (closing) return;
      profileState = next; syncActive();
      revision++; tested = false; storageError = undefined;
      token = randomBytes(32).toString("hex");
      json(res, 200, session());
    } catch {
      if (!closing) storageError = PROFILE_STORAGE_ERROR;
      fail(res, 503, "storage_failed");
    } finally { pendingSave = undefined; inFlight = false; }
  };
  const server = createServer(async (req, res) => {
    if (closing) { res.destroy(); return; }
    if (contentSecurityPolicy) res.setHeader("Content-Security-Policy", contentSecurityPolicy);
    // listen(0) 的实际端口才是信任边界，不能使用调用者预填的端口。
    const port = server.address()?.port;
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const host = req.headers.host ?? "";
    const origin = req.headers.origin ?? "";
    if (!allowedHosts.includes(host)) { fail(res, 403, "bad_host"); return; }
    if (origin && !allowedHosts.some(host => origin === `http://${host}`)) { fail(res, 403, "bad_origin"); return; }
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (desktopAuth && url.pathname.startsWith("/api/ai/")) {
      const supplied = req.headers["x-quat-desktop-auth"];
      if (typeof supplied !== "string" || Buffer.byteLength(supplied) !== desktopAuth.length ||
          !timingSafeEqual(Buffer.from(supplied), desktopAuth)) {
        fail(res, 403, "desktop_auth"); return;
      }
    }
    if (url.pathname === "/api/ai/session" && req.method === "GET") {
      json(res, 200, session());
      return;
    }
    if (["/api/ai/config", "/api/ai/profiles", "/api/ai/test", "/api/ai/advise"].includes(url.pathname)) {
      if (req.method !== "POST") { fail(res, 405, "method"); return; }
      if (req.headers["x-tuning-session"] !== token) { fail(res, 403, "session"); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
        fail(res, 415, "content_type"); return;
      }
      let text, payload;
      try { text = await readBody(req); } catch { fail(res, 400, "bad_body"); return; }
      // readBody 期间可能已保存新配置，旧令牌不能借慢请求穿过这道校验。
      if (req.headers["x-tuning-session"] !== token) { fail(res, 403, "session"); return; }
      if (closing || res.destroyed) return;
      try { payload = JSON.parse(text); } catch { fail(res, 400, "bad_body"); return; }
      if (url.pathname === "/api/ai/config") {
        if (inFlight) { fail(res, 409, "busy"); return; }
        if (!fields(payload, ["baseUrl", "model"], ["apiKey", "profileId", "name", "models"]) ||
            Object.hasOwn(payload, "profileId") && payload.profileId !== null && !validLabel(payload.profileId, 80)) {
          fail(res, 400, "bad_config"); return;
        }
        const targetId = Object.hasOwn(payload, "profileId") ? payload.profileId : profileState.activeProfileId;
        const target = profileState.profiles.find(profile => profile.id === targetId);
        if (targetId !== null && !target) { fail(res, 400, "profile_not_found"); return; }
        if (!target && profileState.profiles.length >= 20) { fail(res, 400, "profile_limit"); return; }
        const nextUpstream = validateUpstream(payload.baseUrl);
        if (!nextUpstream) { fail(res, 400, "bad_base_url"); return; }
        const nextBaseUrl = nextUpstream.href.replace(/\/+$/, "");
        if (!validLabel(payload.model, 200)) { fail(res, 400, "bad_model"); return; }
        const hasApiKey = Object.hasOwn(payload, "apiKey");
        if (hasApiKey && !validKey(payload.apiKey)) { fail(res, 400, "bad_key"); return; }
        // 用 syncActive 读取保存值的同一规则比较实际生效的根地址。
        if (target?.apiKey && !hasApiKey && validateUpstream(target.baseUrl).href !== validateUpstream(nextBaseUrl).href) {
          fail(res, 400, "base_url_key_required"); return;
        }
        if (Object.hasOwn(payload, "name") && !validLabel(payload.name, 80)) { fail(res, 400, "bad_name"); return; }
        if (Object.hasOwn(payload, "models") && !validModels(payload.models)) { fail(res, 400, "bad_models"); return; }
        let name = Object.hasOwn(payload, "name") ? payload.name.trim() : target?.name;
        if (!name) {
          name = "默认配置";
          for (let i = 2; profileState.profiles.some(profile => nameKey(profile.name) === nameKey(name)); i++) name = `配置 ${i}`;
        }
        if (profileState.profiles.some(profile => profile.id !== targetId && nameKey(profile.name) === nameKey(name))) {
          fail(res, 400, "duplicate_name"); return;
        }
        const nextProfile = {
          id: target?.id ?? randomBytes(16).toString("hex"), name,
          baseUrl: nextBaseUrl, model: payload.model.trim(),
          models: Object.hasOwn(payload, "models") ? [...new Set(payload.models.map(model => model.trim()))] : target?.models ?? [payload.model.trim()],
          apiKey: hasApiKey ? payload.apiKey.trim() : target?.apiKey ?? "",
        };
        await commitProfiles(res, {
          profiles: target ? profileState.profiles.map(profile => profile.id === targetId ? nextProfile : profile) : [...profileState.profiles, nextProfile],
          activeProfileId: nextProfile.id,
        });
        return;
      }
      if (url.pathname === "/api/ai/profiles") {
        if (inFlight) { fail(res, 409, "busy"); return; }
        if (!fields(payload, ["action", "id"]) || !["select", "delete"].includes(payload.action) || !validLabel(payload.id, 80)) {
          fail(res, 400, "bad_profile"); return;
        }
        const index = profileState.profiles.findIndex(profile => profile.id === payload.id);
        if (index < 0) { fail(res, 400, "profile_not_found"); return; }
        const profiles = payload.action === "delete" ? profileState.profiles.filter(profile => profile.id !== payload.id) : [...profileState.profiles];
        const activeProfileId = payload.action === "select" ? payload.id : profileState.activeProfileId === payload.id
          ? profiles[index % (profiles.length || 1)]?.id ?? null : profileState.activeProfileId;
        await commitProfiles(res, { profiles, activeProfileId });
        return;
      }
      if (inFlight) { fail(res, 429, "busy"); return; }
      const isTest = url.pathname === "/api/ai/test";
      if (!ready()) { fail(res, 503, "upstream_not_configured"); return; }
      let summaryText, summary;
      if (isTest) {
        if (!fields(payload, [])) { fail(res, 400, "bad_test"); return; }
      } else {
        summaryText = typeof payload?.summaryText === "string" ? payload.summaryText : "";
        if (!summaryText || Buffer.byteLength(summaryText) > 100000) { fail(res, 400, "bad_summary"); return; }
        if (payload.summarySha256 !== createHash("sha256").update(summaryText).digest("hex")) {
          fail(res, 409, "summary_changed"); return;
        }
        try { summary = JSON.parse(summaryText); } catch { fail(res, 400, "bad_summary"); return; }
        if (!validateAiSummary(summary)) { fail(res, 400, "bad_summary"); return; }
      }
      if (!isTest && seenHashes.has(payload.summarySha256)) { fail(res, 409, "summary_replayed"); return; }
      if (!isTest && seenHashes.size >= MAX_SUMMARIES) { fail(res, 429, "summary_limit"); return; }
      const estimator = summary?.estimator ?? "mahony";
      const { name, keys, ranges, example } = suggestionSpecs[estimator];
      const allowedKeys = keys.join("/");
      const bounds = keys.map(key => `${key}: ${ranges[key][0]}≤min≤max≤${ranges[key][1]}`).join("；");
      const controller = new AbortController();
      activeController = controller;
      let timedOut = false;
      const disconnect = () => { if (!res.writableEnded) controller.abort(); };
      res.once("close", disconnect);
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      if (isTest) tested = false;
      else seenHashes.add(payload.summarySha256);
      inFlight = true;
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
            messages: isTest ? [
              { role: "system", content: "这是连接与 JSON 输出测试。只返回一个 JSON 对象，不要 Markdown 或解释。" },
              { role: "user", content: '请只输出 {"ok":true}。' },
            ] : [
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
        controller.signal.throwIfAborted();
        if (!upstreamResponse.ok) {
          controller.abort();
          const status = upstreamResponse.status;
          const error = status === 401 ? "upstream_auth" : status === 403 ? "upstream_forbidden"
            : status === 400 || status === 404 ? "upstream_model" : status === 429 ? "upstream_rate_limit" : "upstream_http";
          fail(res, 502, error, true, status); return;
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
        controller.signal.throwIfAborted();
        const responseText = Buffer.concat(chunks).toString("utf8");
        let envelope;
        try { envelope = JSON.parse(responseText); } catch { fail(res, 502, "upstream_json", true); return; }
        const choice = Array.isArray(envelope?.choices) ? envelope.choices[0] : null;
        const content = choice?.message?.content;
        if (choice?.finish_reason === "length") { fail(res, 502, "upstream_truncated", true); return; }
        if (typeof content !== "string") { fail(res, 502, "upstream_shape", true); return; }
        const result = { model, upstreamHost: upstream.host, revision, usage: usageOf(envelope.usage), forwarded: true };
        if (isTest) {
          let generated;
          try { generated = JSON.parse(content); } catch { fail(res, 502, "upstream_json", true); return; }
          if (!fields(generated, ["ok"]) || generated.ok !== true) { fail(res, 502, "upstream_shape", true); return; }
          tested = true;
          json(res, 200, { ok: true, ...result });
        } else {
          let suggestion;
          try { suggestion = extractSuggestion(content, estimator, apiKey); }
          catch { fail(res, 502, "suggestion_invalid", true); return; }
          json(res, 200, { suggestion, ...result });
        }
      } catch (error) {
        fail(res, 502, error?.message === "upstream_too_large" ? "upstream_too_large"
          : timedOut ? "timeout" : controller.signal.aborted ? "cancelled" : "upstream_unreachable", true);
      } finally {
        clearTimeout(timer);
        res.off("close", disconnect); inFlight = false; activeController = undefined;
      }
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(res, dist, url.pathname);
      return;
    }
    fail(res, 404, "not_found");
  });
  // 宿主退出时先中止上游，再关闭入站连接；不能等待长请求自然超时。
  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    activeController?.abort();
    upstream = null; model = ""; apiKey = ""; token = ""; tested = false;
    profileState = { profiles: [], activeProfileId: null };
    seenHashes.clear();
    const stopped = new Promise((resolveClose, reject) => {
      server.close(error => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolveClose());
      server.closeAllConnections();
    });
    // 已开始的原子保存需落定，避免宿主退出截断 rename；迟到结果不复活内存。
    closePromise = Promise.all([stopped, pendingSave?.catch(() => {})]).then(() => {});
    return closePromise;
  };
  return { server, close, get session() { return token; }, get ready() { return ready(); } };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const dist = resolve(process.env.TUNING_AI_DIST ?? join(root, "dist-desktop"));
  const port = Number(process.env.TUNING_AI_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("TUNING_AI_PORT 非法");
  const proxy = createTuningAiServer({
    dist,
    port,
    upstreamBase: process.env.TUNING_AI_BASE_URL ?? "",
    model: process.env.TUNING_AI_MODEL ?? "",
    apiKey: process.env.TUNING_AI_KEY ?? "",
    timeoutMs: Number(process.env.TUNING_AI_TIMEOUT_MS ?? 120000),
    maxTokens: Number(process.env.TUNING_AI_MAX_TOKENS ?? 8192),
  });
  proxy.server.listen(port, "127.0.0.1", () => {
    console.log(`[ai] 本机调参页：http://127.0.0.1:${proxy.server.address().port}/`);
    console.log(proxy.ready ? "[ai] 上游已配置（Key 不显示）" : "[ai] 未配置上游；本地调参与报告仍可用");
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
    void proxy.close().catch(() => { process.exitCode = 1; });
  });
}
