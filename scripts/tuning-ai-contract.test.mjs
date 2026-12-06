import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { fileURLToPath } from "node:url";
import { createTuningAiServer, extractSuggestion, validateAiSummary, validateUpstream, MAX_SUMMARIES } from "./tuning-ai-server.mjs";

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
let summaryId = 0;
const summaryTextOf = (estimator = "mahony", source = "simulation") => {
  const ranges = { mahony: { kp: [0, 100], ki: [0, 100] }, madg: { beta: [0.01, 1] },
    comp: { alpha: [0.05, 5] }, kalman: { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] } }[estimator];
  return JSON.stringify({ schema: 1, estimator, source, evaluation: "physical",
    objective: { minImprovementDeg: 0, maxErrorDeg: null },
    parameters: Object.fromEntries(Object.entries(ranges).map(([key, [min, max]]) => [key, { control: { min, max, step: 0.01 }, search: { min, max } }])),
    baseline: { ...Object.fromEntries(Object.entries(ranges).map(([key, [min]]) => [key, min])), runs: [] },
    data: source === "simulation" ? { source, scenarios: ["hover"], searchSeeds: [1], captureCompleteness: "not-applicable",
      ...(estimator === "kalman" ? { durationSec: 20, steadyFromSec: 12, magEnabled: true, gateMode: "angle", covarianceResetEnabled: true } : {}) }
      : { source, search: { sha256: "a".repeat(64), frameCount: 21, durationSec: 1, reference: "external", imuCalibrated: false }, captureCompleteness: "unknown" },
    search: [], restrictions: [`fixture-${++summaryId}`] }, null, 2);
};
const summaryBody = summaryText => JSON.stringify({ summaryText, summarySha256: createHash("sha256").update(summaryText).digest("hex") });
const suggestionEnvelope = () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({
  observations: [], hypotheses: [], validation: [], risks: [], candidates: [],
}) } }] });
async function proxyFixture(options = {}) {
  const port = await freePort();
  const proxy = createTuningAiServer({ dist: fileURLToPath(new URL("../dist", import.meta.url)),
    port, upstreamBase: "http://127.0.0.1:1/v1", model: "fake", ...options });
  await listen(proxy.server, port);
  const base = `http://127.0.0.1:${port}`;
  const headers = { origin: base, "content-type": "application/json", "x-tuning-session": proxy.session };
  return { ...proxy, base, headers,
    send: (text = summaryTextOf()) => fetch(`${base}/api/ai/advise`, { method: "POST", headers, body: summaryBody(text) }) };
}

test("摘要白名单：四算法/两来源合法，嵌套未知字段不放行", () => {
  for (const estimator of ["mahony", "madg", "comp", "kalman"]) for (const source of ["simulation", "recorded-imu"]) {
    const value = JSON.parse(summaryTextOf(estimator, source));
    assert.equal(validateAiSummary(value), true);
    if (source === "recorded-imu") for (const evaluation of ["static", "diagnostic"]) {
      assert.equal(validateAiSummary({ ...value, evaluation }), true);
    }
    for (const nested of [value, value.objective, value.parameters, value.parameters[Object.keys(value.parameters)[0]].search, value.baseline, value.data]) {
      nested.rawImu = "private";
      assert.equal(validateAiSummary(value), false);
      delete nested.rawImu;
    }
  }
});

test("本机代理：单在途请求，失败/取消也不重放，不同摘要仍可发送", { timeout: 10000 }, async () => {
  let release, calls = 0, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const proxy = await proxyFixture({ fetchImpl: async () => {
    calls++; entered();
    if (calls === 1) await new Promise(resolve => { release = resolve; });
    return new Response(suggestionEnvelope());
  } });
  const first = summaryTextOf(), second = summaryTextOf();
  try {
    const pending = proxy.send(first);
    await started;
    const busy = await proxy.send(second);
    assert.equal(busy.status, 429); assert.equal((await busy.json()).error, "busy");
    assert.equal(calls, 1);
    release(); assert.equal((await pending).status, 200);
    const replay = await proxy.send(first);
    assert.equal(replay.status, 409); assert.equal((await replay.json()).error, "summary_replayed");
    assert.equal((await proxy.send(second)).status, 200); assert.equal(calls, 2);
  } finally { release?.(); await close(proxy.server); }
});

test("本机代理：指纹集合固定1024项，满后拒绝且不遗忘最早摘要", { timeout: 20000 }, async () => {
  let calls = 0;
  const proxy = await proxyFixture({ fetchImpl: async () => { calls++; return new Response(suggestionEnvelope()); } });
  const first = summaryTextOf();
  try {
    assert.equal((await proxy.send(first)).status, 200);
    for (let i = 1; i < MAX_SUMMARIES; i++) assert.equal((await proxy.send()).status, 200);
    const full = await proxy.send();
    assert.equal(full.status, 429); assert.equal((await full.json()).error, "summary_limit");
    assert.equal((await proxy.send(first)).status, 409);
    assert.equal(calls, MAX_SUMMARIES);
  } finally { await close(proxy.server); }
});

test("本机代理：客户端断开、响应流超限和总超时均中止上游", { timeout: 12000 }, async () => {
  let mode = "disconnect", closed, entered;
  let started = new Promise(resolve => { entered = resolve; });
  let disconnected = new Promise(resolve => { closed = resolve; });
  const upstream = createServer((req, res) => {
    req.resume();
    res.once("close", () => closed());
    res.writeHead(200, { "content-type": "application/json" });
    res.flushHeaders(); entered();
    if (mode === "oversize") res.write(Buffer.alloc(1024 * 1024 + 1, 32));
    // 故意不 end：测试必须在上游完整响应之前取消，不能靠下载全文通过。
  });
  const upstreamPort = await listen(upstream);
  const proxy = await proxyFixture({ upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, timeoutMs: 300 });
  let client;
  const bounded = promise => Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("上游未及时断开")), 2000); timer.unref();
  })]);
  try {
    const first = summaryTextOf();
    client = request(`${proxy.base}/api/ai/advise`, { method: "POST", headers: proxy.headers });
    client.on("error", () => {}); client.end(summaryBody(first));
    await bounded(started); client.destroy(); await bounded(disconnected);
    mode = "oversize";
    disconnected = new Promise(resolve => { closed = resolve; });
    const tooLarge = await proxy.send();
    assert.equal(tooLarge.status, 502); assert.equal((await tooLarge.json()).error, "upstream_too_large");
    await bounded(disconnected);
    mode = "timeout";
    disconnected = new Promise(resolve => { closed = resolve; });
    const timeout = await proxy.send();
    assert.equal(timeout.status, 502); assert.equal((await timeout.json()).error, "timeout");
    await bounded(disconnected);
    assert.equal((await proxy.send(first)).status, 409, "取消后的同一摘要不能再次转发");
  } finally { client?.destroy(); proxy.server.closeAllConnections(); upstream.closeAllConnections(); await close(proxy.server); await close(upstream); }
});

test("上游只允许 HTTPS 或回环 HTTP；拒绝凭据和公网 HTTP", () => {
  assert.ok(validateUpstream("https://api.example.com/v1"));
  assert.ok(validateUpstream("http://127.0.0.1:11434/v1"));
  assert.equal(validateUpstream("http://192.168.1.9/v1"), null);
  assert.equal(validateUpstream("http://example.com/v1"), null);
  assert.equal(validateUpstream("https://user:pass@example.com/v1"), null);
  assert.equal(validateUpstream("file:///tmp/x"), null);
});

test("AI 建议 Schema：只接受白名单字段、有限参数和至多 8 个候选", () => {
  const good = extractSuggestion("```json\n" + JSON.stringify({
    observations: ["候选误差较高"], hypotheses: ["Ki 可能偏大"],
    searchSpace: { kp: [0.1, 2], ki: [0, 0.3] }, candidates: [{ kp: 0.5, ki: 0.05 }],
    validation: ["换一段留出数据"], risks: ["可能过拟合"],
  }) + "\n```");
  assert.equal(good.kind, "quaternion-attitude-demo/ai-suggestion");
  assert.equal(good.candidates[0].kp, 0.5);
  const rangeObject = extractSuggestion(JSON.stringify({
    observations: [], hypotheses: [], validation: [], risks: [],
    searchSpace: { kp: { min: 0.1, max: 2 }, ki: { min: 0, max: 0.5 } },
  }));
  assert.deepEqual(rangeObject.searchSpace, { kp: [0.1, 2], ki: [0, 0.5] });
  for (const bad of [
    { observations: [], hypotheses: [], validation: [], risks: [], extra: true },
    { observations: [], hypotheses: [], validation: [], risks: [], candidates: [{ kp: NaN, ki: 0 }] },
    { observations: [], hypotheses: [], validation: [], risks: [], searchSpace: { kp: [2, 1] } },
    { observations: [], hypotheses: [], validation: [], risks: [], searchSpace: { beta: [0, 1] } },
    { observations: [], hypotheses: [], validation: [], risks: [], candidates: Array.from({ length: 9 }, () => ({ kp: 1, ki: 0 })) },
  ]) assert.throws(() => extractSuggestion(JSON.stringify(bad)));
});

test("AI 建议 Schema：只有显式 Madgwick 能使用 beta，且范围为 [0.01,1]", () => {
  const valid = {
    observations: [], hypotheses: [], validation: [], risks: [],
    searchSpace: { beta: { min: 0.01, max: 1 } }, candidates: [{ beta: 0.01 }, { beta: 1 }],
  };
  const parse = (value, estimator = "madg") => extractSuggestion(JSON.stringify(value), estimator);
  assert.deepEqual(parse(valid).searchSpace, { beta: [0.01, 1] });
  assert.deepEqual(parse(valid).candidates, valid.candidates);
  assert.throws(() => extractSuggestion(JSON.stringify(valid)), /kp\/ki/);
  assert.throws(() => parse(valid, "other"), /算法/);
  for (const invalid of [
    { candidates: [{ kp: 0.5, ki: 0.05 }] }, { candidates: [{ beta: 0.1, kp: 1 }] }, { candidates: [{}] },
    { candidates: [{ beta: 0 }] }, { candidates: [{ beta: 1.01 }] }, { candidates: [{ beta: "0.1" }] },
    { searchSpace: { beta: [0, 1] } }, { searchSpace: { beta: [0.01, 1.01] } },
    { searchSpace: { beta: [0.5, 0.1] } }, { searchSpace: { ki: [0, 0.05] } },
  ]) assert.throws(() => parse({ ...valid, ...invalid }));
});

test("AI 建议 Schema：ESKF 两项 σ 逐键限域，接受两种 searchSpace 形状", () => {
  const valid = {
    observations: [], hypotheses: [], validation: [], risks: [],
    candidates: [{ gyroNoiseDps: 0.01, obsNoise: 0.005 }, { gyroNoiseDps: 2, obsNoise: 1 }],
  };
  for (const searchSpace of [
    { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] },
    { gyroNoiseDps: { min: 0.01, max: 2 }, obsNoise: { min: 0.005, max: 1 } },
    { gyroNoiseDps: [0.01, 2], obsNoise: { min: 0.005, max: 1 } },
  ]) {
    const text = JSON.stringify({ ...valid, searchSpace });
    const good = extractSuggestion(text, "kalman");
    assert.deepEqual(good.searchSpace, { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] });
    assert.deepEqual(good.candidates, valid.candidates);
    assert.throws(() => extractSuggestion(text), /kp\/ki/);
    assert.throws(() => extractSuggestion(text, "madg"), /beta/);
  }
  assert.deepEqual(extractSuggestion(JSON.stringify(valid), "kalman").candidates, valid.candidates);
  for (const estimator of ["eskf", "constructor", "toString", null, ["kalman"]]) {
    assert.throws(() => extractSuggestion(JSON.stringify(valid), estimator), /算法/);
  }
});

test("AI 建议 Schema：ESKF 拒绝未知键、逐键越界、非有限值与非法范围", () => {
  const valid = {
    observations: [], hypotheses: [], validation: [], risks: [],
    searchSpace: { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] },
    candidates: [{ gyroNoiseDps: 0.01, obsNoise: 0.005 }],
  };
  const parse = patch => extractSuggestion(JSON.stringify({ ...valid, ...patch }), "kalman");
  for (const key of ["kp", "ki", "beta", "alpha", "biasWalk", "magEnabled", "accelNoise", "__proto__"]) {
    assert.throws(() => parse({ searchSpace: { [key]: [0.01, 1] } }), /只允许/);
    assert.throws(() => parse({ candidates: [{ ...valid.candidates[0], [key]: 0.1 }] }), /必须且只包含/);
  }
  for (const [key, min, max] of [["gyroNoiseDps", 0.01, 2], ["obsNoise", 0.005, 1]]) {
    assert.throws(() => parse({ candidates: [{ [key]: min }] }), /必须且只包含/);
    for (const value of [min / 2, max + 0.001, null, "0.1", true, [], {}, NaN, Infinity, -Infinity]) {
      assert.throws(() => parse({ candidates: [{ ...valid.candidates[0], [key]: value }] }), /参数越界/);
      for (const range of [[value, max], [min, value], { min: value, max }, { min, max: value }]) {
        assert.throws(() => parse({ searchSpace: { [key]: range } }), /searchSpace/);
      }
    }
    for (const range of [[max, min], { min: max, max: min }, [min], [min, max, max], { min, max, step: min }]) {
      assert.throws(() => parse({ searchSpace: { [key]: range } }), /searchSpace/);
    }
    // JSON.stringify 会把非有限数变成 null；用溢出指数覆盖 JSON.parse 后仍为 ±Infinity 的输入。
    for (const literal of ["1e309", "-1e309", "NaN", "Infinity"]) {
      for (const patch of [
        { candidates: [{ ...valid.candidates[0], [key]: "nonfinite" }] },
        { searchSpace: { [key]: ["nonfinite", max] } },
        { searchSpace: { [key]: { min, max: "nonfinite" } } },
      ]) assert.throws(() => extractSuggestion(JSON.stringify({ ...valid, ...patch }).replace('"nonfinite"', literal), "kalman"));
    }
  }
  assert.throws(() => parse({ extra: true }), /未知字段/);
  assert.throws(() => parse({ candidates: Array.from({ length: 5 }, () => valid.candidates[0]) }), /至多 4/);
});

test("AI 建议 Schema：互补滤波只允许 alpha=[0.05,5]，每次最多4组", () => {
  const valid = { observations: [], hypotheses: [], validation: [], risks: [], candidates: [{ alpha: 0.05 }, { alpha: 5 }] };
  const parse = patch => extractSuggestion(JSON.stringify({ ...valid, ...patch }), "comp");
  for (const alpha of [[0.05, 5], { min: 0.05, max: 5 }]) {
    const suggestion = parse({ searchSpace: { alpha } });
    assert.deepEqual(suggestion.searchSpace, { alpha: [0.05, 5] });
    assert.deepEqual(suggestion.candidates, valid.candidates);
  }
  assert.equal(parse({ candidates: Array(4).fill({ alpha: 0.5 }) }).candidates.length, 4);
  assert.throws(() => parse({ candidates: Array(5).fill({ alpha: 0.5 }) }), /至多 4/);
  for (const key of ["kp", "ki", "beta", "gyroNoiseDps", "obsNoise", "magEnabled", "__proto__"]) {
    assert.throws(() => parse({ searchSpace: { [key]: [0.05, 5] } }), /只允许 alpha/);
    assert.throws(() => parse({ candidates: [{ alpha: 0.5, [key]: 1 }] }), /必须且只包含 alpha/);
  }
  for (const candidates of [[{}], [{ beta: 0.1 }], ...[0.049, 5.001, null, "0.1", NaN, Infinity].map(alpha => [{ alpha }])]) {
    assert.throws(() => parse({ candidates }));
  }
  for (const alpha of [[5, 0.05], [0.049, 5], [0.05, 5.001], [0.05], [0.05, 5, 5], { min: 0.05, max: 5, step: 0.05 }]) {
    assert.throws(() => parse({ searchSpace: { alpha } }), /searchSpace/);
  }
  assert.throws(() => extractSuggestion(JSON.stringify(valid), "mahony"), /kp\/ki/);
  assert.throws(() => extractSuggestion(JSON.stringify(valid), "kalman"), /gyroNoiseDps\/obsNoise/);
});

test("本机代理：由摘要选择算法，逐字节发送，同源和会话校验不变", async () => {
  let upstreamRequest = null;
  let upstreamCalls = 0;
  let suggestion = {
    observations: ["ok"], hypotheses: ["h"], searchSpace: { kp: [0.1, 2], ki: [0, 0.5] },
    candidates: [{ kp: 0.5, ki: 0.05 }], validation: ["v"], risks: ["r"],
  };
  const upstreamServer = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      upstreamCalls++;
      upstreamRequest = { url: req.url, headers: req.headers, body: JSON.parse(body) };
      const content = JSON.stringify(suggestion);
      const text = JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 10 } });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    });
  });
  const upstreamPort = await listen(upstreamServer);
  const port = await freePort();
  const proxy = createTuningAiServer({
    dist: fileURLToPath(new URL("../dist", import.meta.url)),
    port,
    upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`,
    model: "fake-model",
    apiKey: "secret-key",
  });
  await listen(proxy.server, port);
  const base = `http://127.0.0.1:${port}`;
  const origin = base;
  try {
    const sessionRes = await fetch(`${base}/api/ai/session`, { headers: { origin } });
    assert.equal(sessionRes.status, 200);
    const session = await sessionRes.json();
    assert.equal(session.configured, true);
    assert.equal(session.model, "fake-model");
    assert.deepEqual(session.estimators, ["mahony", "madg", "comp", "kalman"]);
    assert.equal(JSON.stringify(session).includes("secret-key"), false);
    const summaryText = summaryTextOf("mahony");
    const summarySha256 = createHash("sha256").update(summaryText).digest("hex");
    const send = (overrides = {}) => fetch(`${base}/api/ai/advise`, {
      method: "POST",
      headers: {
        origin, "content-type": "application/json",
        "x-tuning-session": session.token, ...overrides.headers,
      },
      body: overrides.body ?? JSON.stringify({ summaryText, summarySha256 }),
    });
    const badHost = await new Promise((resolve, reject) => {
      const req = request(`${base}/api/ai/session`, { headers: { host: "evil.example", origin } }, res => {
        let body = "";
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.once("error", reject);
      req.end();
    });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.body.error, "bad_host");
    const denied = await fetch(`${base}/api/ai/advise`, {
      method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json", "x-tuning-session": session.token },
      body: JSON.stringify({ summaryText, summarySha256 }),
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, "bad_origin");
    assert.equal((await send({ headers: { "x-tuning-session": "bad" } })).status, 403);
    assert.equal((await send({ body: JSON.stringify({ summaryText, summarySha256: "0".repeat(64) }) })).status, 409);
    assert.equal(upstreamCalls, 0, "host/origin/session/hash 拒绝均不能触发上游");
    const ok = await send();
    assert.equal(ok.status, 200);
    const payload = await ok.json();
    assert.equal(payload.suggestion.candidates[0].kp, 0.5);
    assert.equal(JSON.stringify(payload).includes("secret-key"), false);
    assert.equal(upstreamRequest.headers.authorization, "Bearer secret-key");
    const userMessage = upstreamRequest.body.messages.find(message => message.role === "user").content;
    assert.equal(userMessage, `调参实验摘要 JSON（唯一数据来源）：\n${summaryText}`, "上游必须恰好收到一份原始摘要文本");
    assert.deepEqual(upstreamRequest.body.messages.map(message => message.role), ["system", "user"]);
    assert.equal(upstreamRequest.body.model, "fake-model");
    const systemPrompt = () => upstreamRequest.body.messages.find(message => message.role === "system").content;
    assert.match(systemPrompt(), /Mahony.*kp\/ki/);
    const replay = await send();
    assert.equal(replay.status, 409);
    assert.equal((await replay.json()).error, "summary_replayed");
    assert.equal(upstreamCalls, 1);
    const sendSummary = text => send({ body: JSON.stringify({
      summaryText: text, summarySha256: createHash("sha256").update(text).digest("hex"),
    }) });
    for (const bad of ["not JSON", "[]", '{"estimator":null}', '{"estimator":"madgwick"}',
      '{"estimator":"eskf"}', '{"estimator":"constructor"}', '{"estimator":["kalman"]}']) {
      const invalid = await sendSummary(bad);
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error, "bad_summary");
    }
    for (const change of [
      value => { value.rawImu = ["private"]; },
      value => { value.parameters.kp.control.rawImu = "private"; },
      value => { value.data.holdout = "private"; },
      value => { value.baseline.runs = [{ case: "hover", seed: 1, termination: "completed", metrics: { rawImu: "private" }, behavior: null }]; },
    ]) {
      const invalid = JSON.parse(summaryTextOf()); change(invalid);
      assert.equal((await sendSummary(JSON.stringify(invalid))).status, 400);
    }
    assert.equal(upstreamCalls, 1, "非法摘要不能触发上游");

    let madg = summaryTextOf("madg");
    const wrongOutput = await sendSummary(madg);
    assert.equal(wrongOutput.status, 502, "Madgwick 摘要不能被模型返回的 kp/ki 改判为 Mahony");
    assert.equal((await wrongOutput.json()).error, "suggestion_invalid");
    assert.match(systemPrompt(), /Madgwick.*beta.*0\.01≤min≤max≤1/);
    assert.doesNotMatch(systemPrompt(), /kp|ki/);
    suggestion = { ...suggestion, searchSpace: { beta: [0.01, 1] }, candidates: [{ beta: 0.25 }] };
    madg = summaryTextOf("madg");
    const madgOk = await sendSummary(madg);
    assert.equal(madgOk.status, 200);
    assert.deepEqual((await madgOk.json()).suggestion.candidates, [{ beta: 0.25 }]);
    assert.ok(upstreamRequest.body.messages.find(message => message.role === "user").content.endsWith(madg));

    let kalman = summaryTextOf("kalman");
    const callsBeforeKalman = upstreamCalls;
    const kalmanWrong = await sendSummary(kalman);
    assert.equal(kalmanWrong.status, 502, "ESKF 摘要不能接受 beta，也不能由模型输出改判算法");
    assert.equal((await kalmanWrong.json()).error, "suggestion_invalid");
    assert.match(systemPrompt(), /ESKF.*gyroNoiseDps\/obsNoise/);
    assert.match(systemPrompt(), /gyroNoiseDps: 0\.01≤min≤max≤2/);
    assert.match(systemPrompt(), /obsNoise: 0\.005≤min≤max≤1/);
    assert.match(systemPrompt(), /gyroNoiseDps.*obsNoise.*标准差 σ/);
    assert.match(systemPrompt(), /rad\/s.*σ²dt.*Q/);
    assert.match(systemPrompt(), /R.*归一化方向残差/);
    assert.match(systemPrompt(), /NIS\/NEES.*仅作诊断.*卡方/);
    assert.match(systemPrompt(), /冻结.*其余参数/);
    assert.match(systemPrompt(), /不声称未经本地复算验证的改善/);
    assert.doesNotMatch(systemPrompt(), /Mahony|Madgwick|kp\/ki|beta/);
    suggestion = {
      ...suggestion,
      searchSpace: { gyroNoiseDps: [0.01, 2], obsNoise: { min: 0.005, max: 1 } },
      candidates: [{ gyroNoiseDps: 2, obsNoise: 0.005 }],
    };
    kalman = summaryTextOf("kalman");
    const kalmanOk = await sendSummary(kalman);
    assert.equal(kalmanOk.status, 200);
    const kalmanPayload = await kalmanOk.json();
    assert.deepEqual(kalmanPayload.suggestion.searchSpace, { gyroNoiseDps: [0.01, 2], obsNoise: [0.005, 1] });
    assert.deepEqual(kalmanPayload.suggestion.candidates, suggestion.candidates);
    assert.equal(JSON.stringify(kalmanPayload).includes("secret-key"), false);
    assert.equal(upstreamRequest.headers.authorization, "Bearer secret-key");
    assert.deepEqual(upstreamRequest.body.messages.map(message => message.role), ["system", "user"]);
    assert.equal(upstreamRequest.body.messages[1].content, `调参实验摘要 JSON（唯一数据来源）：\n${kalman}`);
    assert.equal(upstreamCalls, callsBeforeKalman + 2, "每次建议请求只转发一次摘要，不隐式重试");

    let comp = summaryTextOf("comp");
    const callsBeforeComp = upstreamCalls;
    const compWrong = await sendSummary(comp);
    assert.equal(compWrong.status, 502, "comp 摘要不能由模型输出的两σ改判算法");
    assert.equal((await compWrong.json()).error, "suggestion_invalid");
    assert.match(systemPrompt(), /互补滤波.*alpha.*0\.05≤min≤max≤5/);
    assert.match(systemPrompt(), /candidates 最多4组.*只含 alpha/);
    assert.match(systemPrompt(), /alpha.*融合速率.*s⁻¹.*不是 0–1 权重/);
    assert.match(systemPrompt(), /2轮.*4组.*8个.*20个/);
    assert.doesNotMatch(systemPrompt(), /Mahony|Madgwick|gyroNoiseDps|obsNoise|kp\/ki|beta/);
    suggestion = { ...suggestion, searchSpace: { alpha: { min: 0.05, max: 5 } }, candidates: [{ alpha: 0.35 }, { alpha: 2.75 }] };
    comp = summaryTextOf("comp");
    const compOk = await sendSummary(comp);
    assert.equal(compOk.status, 200);
    const compPayload = await compOk.json();
    assert.deepEqual(compPayload.suggestion.searchSpace, { alpha: [0.05, 5] });
    assert.deepEqual(compPayload.suggestion.candidates, suggestion.candidates);
    assert.equal(JSON.stringify(compPayload).includes("secret-key"), false);
    assert.equal(upstreamRequest.headers.authorization, "Bearer secret-key");
    assert.equal(upstreamRequest.body.messages[1].content, `调参实验摘要 JSON（唯一数据来源）：\n${comp}`);
    assert.equal(upstreamCalls, callsBeforeComp + 2, "comp 每次仅转发一份原始摘要，不隐式重试");

    suggestion = { ...suggestion, searchSpace: { beta: [0.01, 1] }, candidates: [{ beta: 0.25 }] };
    for (const text of [summaryTextOf("mahony"), summaryTextOf("mahony")]) {
      const wrong = await sendSummary(text);
      assert.equal(wrong.status, 502, "Mahony 摘要不能接受 beta");
      assert.equal((await wrong.json()).error, "suggestion_invalid");
      assert.match(systemPrompt(), /Mahony.*kp\/ki/);
    }
  } finally {
    await close(proxy.server);
    await close(upstreamServer);
  }
});

test("本机代理：推理模型耗尽 max_tokens 时明确提示调高预算", async () => {
  const upstreamServer = createServer((req, res) => {
    req.resume();
    const text = JSON.stringify({ choices: [{ message: { content: "", reasoning_content: "thinking..." }, finish_reason: "length" }] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(text);
  });
  const upstreamPort = await listen(upstreamServer);
  const port = await freePort();
  const proxy = createTuningAiServer({
    dist: fileURLToPath(new URL("../dist", import.meta.url)),
    port, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, model: "fake", apiKey: "k",
  });
  await listen(proxy.server, port);
  const base = `http://127.0.0.1:${port}`;
  try {
    const session = await (await fetch(`${base}/api/ai/session`, { headers: { origin: base } })).json();
    const summaryText = summaryTextOf();
    const summarySha256 = createHash("sha256").update(summaryText).digest("hex");
    const response = await fetch(`${base}/api/ai/advise`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json", "x-tuning-session": session.token },
      body: JSON.stringify({ summaryText, summarySha256 }),
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error, "upstream_truncated");
    assert.match(body.message, /TUNING_AI_MAX_TOKENS/);
  } finally {
    await close(proxy.server);
    await close(upstreamServer);
  }
});

test("本机代理：上游返回非 JSON/错误字段时不放行", async () => {
  const upstreamServer = createServer((req, res) => {
    req.resume();
    const text = JSON.stringify({ choices: [{ message: { content: "not-json" } }] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(text);
  });
  const upstreamPort = await listen(upstreamServer);
  const port = await freePort();
  const proxy = createTuningAiServer({
    dist: fileURLToPath(new URL("../dist", import.meta.url)),
    port, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, model: "fake", apiKey: "k",
  });
  await listen(proxy.server, port);
  const base = `http://127.0.0.1:${port}`;
  try {
    const session = await (await fetch(`${base}/api/ai/session`, { headers: { origin: base } })).json();
    const summaryText = summaryTextOf();
    const summarySha256 = createHash("sha256").update(summaryText).digest("hex");
    const response = await fetch(`${base}/api/ai/advise`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json", "x-tuning-session": session.token },
      body: JSON.stringify({ summaryText, summarySha256 }),
    });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, "suggestion_invalid");
  } finally {
    await close(proxy.server);
    await close(upstreamServer);
  }
});
