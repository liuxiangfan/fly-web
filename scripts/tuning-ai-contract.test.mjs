import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
const freeFixturePort = async () => {
  // 旧 GUI fixture 固定使用 port+1；两端口都试绑，避免 Windows 保留区中的相邻端口。
  for (let attempt = 0; attempt < 50; attempt++) {
    const page = createServer(), upstream = createServer();
    try {
      const port = await listen(page);
      if (port < 65535) { await listen(upstream, port + 1); return port; }
    } catch (error) {
      if (!["EACCES", "EADDRINUSE"].includes(error.code)) throw error;
    } finally { await close(page); await close(upstream); }
  }
  throw new Error("未找到可用的 fixture 相邻端口");
};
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

const postAi = (proxy, action, payload = {}, headers = {}) => fetch(`${proxy.base}/api/ai/${action}`, {
  method: "POST", headers: { ...proxy.headers, ...headers }, body: JSON.stringify(payload),
});
const getSession = async proxy => (await fetch(`${proxy.base}/api/ai/session`, { headers: { origin: proxy.base } })).json();
async function saveConfig(proxy, payload) {
  const response = await postAi(proxy, "config", payload);
  assert.equal(response.status, 200);
  const session = await response.json();
  proxy.headers["x-tuning-session"] = session.token;
  return session;
}
async function changeProfile(proxy, action, id) {
  const response = await postAi(proxy, "profiles", { action, id });
  assert.equal(response.status, 200);
  const session = await response.json();
  proxy.headers["x-tuning-session"] = session.token;
  return session;
}
const testEnvelope = (usage) => JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }], usage });
async function expectFailure(response, status, error, forwarded) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.equal(body.error, error);
  assert.equal(body.forwarded, forwarded);
  assert.match(body.message, /[\u4e00-\u9fff]/);
  return body;
}

test("配置地址：规范化根路径和完整接口，拒绝身份、query/hash及公网 HTTP", () => {
  for (const [input, expected] of [
    ["https://api.example.com/v1///", "https://api.example.com/v1"],
    ["https://api.example.com/v1/chat/completions///", "https://api.example.com/v1"],
    ["https://api.example.com/v1//chat/completions/", "https://api.example.com/v1"],
    ["https://api.example.com/chat/completions", "https://api.example.com/"],
    ["http://[::1]:11434/v1/", "http://[::1]:11434/v1"],
    ["http://localhost:11434/v1", "http://localhost:11434/v1"],
  ]) assert.equal(validateUpstream(input)?.href, expected);
  for (const input of ["https://example.com/v1?key=secret", "https://example.com/v1?", "https://example.com/v1#secret",
    "https://example.com/v1#", "https://user@example.com/v1", "https://:secret@example.com/v1", "https://@example.com/v1",
    "http://localhost.evil.example/v1", "ftp://localhost/v1", "http://10.0.0.1/v1", "", null, {}, []]) {
    assert.equal(validateUpstream(input), null);
  }
});

test("本机会话：每实例独立令牌、只读零上游请求，页面 GET/HEAD 明确标识代理", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(testEnvelope()); };
  const first = await proxyFixture({ upstreamBase: "", model: "", fetchImpl,
    dist: fileURLToPath(new URL("..", import.meta.url)) });
  const second = await proxyFixture({ fetchImpl });
  try {
    const session = await getSession(first), other = await getSession(second);
    assert.equal(session.configured, false); assert.equal(session.baseUrl, "");
    assert.equal(session.hasKey, false); assert.equal(session.revision, 0); assert.equal(session.tested, false);
    assert.equal(session.model, null); assert.equal(session.upstreamHost, null);
    assert.match(session.token, /^[a-f0-9]{64}$/); assert.notEqual(session.token, other.token);
    assert.deepEqual(session.capabilities, { settings: true, test: true, profiles: true });
    assert.deepEqual(session.profiles, []); assert.equal(session.activeProfileId, null); assert.equal(session.persistence, "session");
    assert.deepEqual(await getSession(first), session);
    await expectFailure(await postAi(second, "test", {}, { "x-tuning-session": session.token }), 403, "session", false);
    await expectFailure(await postAi(first, "test"), 503, "upstream_not_configured", false);
    await expectFailure(await first.send(), 503, "upstream_not_configured", false);
    for (const method of ["GET", "HEAD"]) {
      const page = await fetch(first.base, { method });
      assert.equal(page.status, 200); assert.equal(page.headers.get("x-tuning-ai"), "1");
      if (method === "HEAD") assert.equal(await page.text(), "");
      else await page.arrayBuffer();
    }
    assert.equal(calls, 0);
  } finally { await close(first.server); await close(second.server); }
});

test("桌面认证：非法注入令牌拒绝启动，不降级成开发代理", () => {
  for (const desktopApiToken of [null, "", "a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
    assert.throws(() => createTuningAiServer({ desktopApiToken }), {
      name: "TypeError", message: "桌面代理认证令牌配置无效。",
    });
  }
});

test("桌面认证：覆盖全部 AI 路由，独立于会话且不回传或转发桌面令牌", async () => {
  const desktopApiToken = "a1".repeat(32), apiKey = "fictional-desktop-key", calls = [];
  const proxy = await proxyFixture({ desktopApiToken, apiKey,
    dist: fileURLToPath(new URL("..", import.meta.url)),
    fetchImpl: async (url, init) => {
      calls.push({ url: url.href, headers: init.headers, body: init.body });
      return new Response(testEnvelope());
    } });
  const auth = { "x-quat-desktop-auth": desktopApiToken };
  const read = (route, headers = {}) => fetch(`${proxy.base}/api/ai/${route}`, { headers: { ...proxy.headers, ...headers } });
  const denied = { error: "desktop_auth", message: "桌面代理认证失败，请从桌面应用内操作。", forwarded: false };
  try {
    const page = await fetch(proxy.base);
    assert.equal(page.status, 200);
    assert.equal((await page.text()).includes(desktopApiToken), false);
    const sessionResponse = await read("session", auth);
    assert.equal(sessionResponse.status, 200);
    assert.equal(sessionResponse.headers.has("x-quat-desktop-auth"), false);
    const session = await sessionResponse.json();
    assert.equal(session.token, proxy.headers["x-tuning-session"]);
    assert.notEqual(session.token, desktopApiToken);
    assert.equal(session.hasKey, true);
    for (const secret of [desktopApiToken, apiKey]) assert.equal(JSON.stringify(session).includes(secret), false);

    const mutations = [["config", { baseUrl: session.baseUrl, model: "not-saved" }],
      ["profiles", { action: "delete", id: session.activeProfileId }], ["test", {}],
      ["advise", JSON.parse(summaryBody(summaryTextOf()))]];
    for (const headers of [{}, { "x-quat-desktop-auth": "b".repeat(64) },
      { "x-quat-desktop-auth": desktopApiToken.slice(1) }, { "x-quat-desktop-auth": session.token }]) {
      for (const route of ["session", "future-route"]) {
        assert.deepEqual(await expectFailure(await read(route, headers), 403, "desktop_auth", false), denied);
      }
      for (const [route, payload] of mutations) {
        assert.deepEqual(await expectFailure(await postAi(proxy, route, payload, headers), 403, "desktop_auth", false), denied);
      }
    }
    await expectFailure(await postAi(proxy, "test", {}, { ...auth, "x-tuning-session": "" }), 403, "session", false);
    assert.deepEqual(await (await read("session", auth)).json(), session);
    assert.equal(calls.length, 0);

    const tested = await postAi(proxy, "test", {}, auth);
    assert.equal(tested.status, 200);
    assert.equal((await tested.text()).includes(desktopApiToken), false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].headers, { "content-type": "application/json", authorization: `Bearer ${apiKey}` });
    assert.equal(JSON.stringify(calls).includes(desktopApiToken), false);
  } finally { await proxy.close(); }
});

test("进程内配置：保存不调用上游，Key 保留/清除/替换，完整地址只追加一次接口", async () => {
  const requests = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
      res.end(testEnvelope());
    });
  });
  const port = await listen(upstream), baseUrl = `http://127.0.0.1:${port}/v1`;
  const proxy = await proxyFixture({ upstreamBase: "", model: "", apiKey: "startup-secret" });
  try {
    const initial = await getSession(proxy);
    assert.equal(initial.hasKey, false, "未关联到配置的启动 Key 不得继承给新配置");
    const saved = await saveConfig(proxy, { baseUrl: `${baseUrl}/chat/completions///`, model: " fake-one ", apiKey: "startup-secret" });
    assert.equal(saved.baseUrl, baseUrl); assert.equal(saved.model, "fake-one");
    assert.equal(saved.hasKey, true); assert.equal(saved.revision, 1); assert.equal(saved.tested, false);
    assert.notEqual(saved.token, initial.token); assert.equal(saved.configured, true);
    assert.deepEqual(await getSession(proxy), saved); assert.equal(requests.length, 0);
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.equal(requests[0].url, "/v1/chat/completions");
    assert.equal(requests[0].authorization, "Bearer startup-secret");
    const unchanged = await saveConfig(proxy, { baseUrl: `${baseUrl}///`, model: "fake-one" });
    assert.equal(unchanged.revision, 2); assert.equal(unchanged.tested, false);
    assert.notEqual(unchanged.token, saved.token); assert.equal(requests.length, 1);
    await expectFailure(await postAi(proxy, "test", {}, { "x-tuning-session": saved.token }), 403, "session", false);
    const cleared = await saveConfig(proxy, { baseUrl, model: "fake-two", apiKey: "" });
    assert.equal(cleared.hasKey, false); assert.equal(cleared.revision, 3); assert.equal(cleared.tested, false);
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.equal(requests[1].authorization, undefined); assert.equal(requests[1].body.model, "fake-two");
    const replaced = await saveConfig(proxy, { baseUrl: baseUrl.replace("/v1", "/v2"), model: "fake-two", apiKey: "replacement-secret" });
    assert.equal(replaced.hasKey, true); assert.equal(replaced.revision, 4); assert.equal(replaced.tested, false);
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.equal(requests[2].url, "/v2/chat/completions");
    assert.equal(requests[2].authorization, "Bearer replacement-secret");
    for (const value of [initial, saved, unchanged, cleared, replaced, await getSession(proxy)]) {
      assert.doesNotMatch(JSON.stringify(value), /startup-secret|replacement-secret|apiKey/);
    }
  } finally { await close(proxy.server); await close(upstream); }
});

test("配置 Key 绑定规范 API 根：拒绝隐式换址，不落盘或改变会话，显式替换和清除仍可保存", async () => {
  const original = { baseUrl: "https://key-binding.invalid/v1", model: "fake-one", name: "Original" };
  const sameHost = "https://key-binding.invalid/v2", otherHost = "https://other-binding.invalid/v1";
  const oldKey = "fictional-original-key", newKey = "fictional-replacement-key";
  const saves = [], calls = [];
  const proxy = await proxyFixture({ upstreamBase: "", model: "",
    store: { persistence: "encrypted", async save(state) { saves.push(structuredClone(state)); } },
    fetchImpl: async (url, init) => {
      calls.push({ url: url.href, authorization: init.headers.authorization });
      return new Response(testEnvelope());
    } });
  try {
    await saveConfig(proxy, { ...original, apiKey: oldKey });
    assert.equal((await postAi(proxy, "test")).status, 200);
    const initial = await getSession(proxy), stored = structuredClone(saves[0]);
    assert.equal(initial.tested, true);
    for (const baseUrl of [sameHost, otherHost]) {
      const failed = await expectFailure(await postAi(proxy, "config", { ...original, baseUrl, model: "not-saved", name: "Not saved" }),
        400, "base_url_key_required", false);
      assert.deepEqual(failed, { error: "base_url_key_required",
        message: "API 根地址已更改，请重新填写 API Key，或明确清除已保存的密钥。", forwarded: false });
      assert.deepEqual(await getSession(proxy), initial);
      assert.deepEqual(saves, [stored]);
      assert.equal(calls.length, 1);
    }

    const modelChanged = await saveConfig(proxy, { ...original, baseUrl: `${original.baseUrl}///`, model: "fake-two" });
    assert.equal(modelChanged.baseUrl, original.baseUrl);
    assert.equal(modelChanged.model, "fake-two");
    assert.equal(modelChanged.hasKey, true);
    const renamed = await saveConfig(proxy, { ...original, baseUrl: `${original.baseUrl}/chat/completions///`,
      model: modelChanged.model, name: "Renamed" });
    assert.equal(renamed.baseUrl, original.baseUrl);
    assert.equal(renamed.profiles[0].name, "Renamed");
    assert.equal(renamed.hasKey, true);

    const replaced = await saveConfig(proxy, { ...original, baseUrl: sameHost, apiKey: newKey });
    assert.equal(replaced.baseUrl, sameHost); assert.equal(replaced.hasKey, true);
    assert.equal(calls.length, 1, "保存配置不得自动转发");
    assert.equal((await postAi(proxy, "test")).status, 200);
    const cleared = await saveConfig(proxy, { ...original, baseUrl: otherHost, apiKey: "" });
    assert.equal(cleared.baseUrl, otherHost); assert.equal(cleared.hasKey, false);
    assert.equal(calls.length, 2);
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.deepEqual(saves.map(state => state.profiles[0].apiKey), [oldKey, oldKey, oldKey, newKey, ""]);
    assert.deepEqual(calls, [
      { url: `${original.baseUrl}/chat/completions`, authorization: `Bearer ${oldKey}` },
      { url: `${sameHost}/chat/completions`, authorization: `Bearer ${newKey}` },
      { url: `${otherHost}/chat/completions`, authorization: undefined },
    ]);
  } finally { await proxy.close(); }
});

test("命名配置：两服务 Key 隔离、手填模型、选择/删除完整会话，所有配置 mutation 撤销确认", async () => {
  const calls = [];
  const proxy = await proxyFixture({ upstreamBase: "", model: "", apiKey: "unattached-secret", fetchImpl: async (url, init) => {
    calls.push({ url: url.href, key: init.headers.authorization, model: JSON.parse(init.body).model });
    return new Response(testEnvelope());
  } });
  const alpha = { baseUrl: "https://alpha.invalid/v1", model: "manual-model", name: " Alpha ", models: [" common-a ", "common-b", "common-a"] };
  const beta = { baseUrl: "https://beta.invalid/v2", model: "beta-model", name: "Beta", models: [] };
  try {
    const a = await saveConfig(proxy, { ...alpha, apiKey: "alpha-secret" });
    const aId = a.activeProfileId;
    assert.equal(a.profiles[0].name, "Alpha"); assert.deepEqual(a.profiles[0].models, ["common-a", "common-b"]);
    assert.equal(calls.length, 0);
    assert.equal((await postAi(proxy, "test")).status, 200);
    const b = await saveConfig(proxy, { ...beta, profileId: null });
    const bId = b.activeProfileId;
    assert.notEqual(aId, bId); assert.equal(b.hasKey, false); assert.equal(b.revision, a.revision + 1); assert.equal(b.tested, false);
    assert.equal(calls.length, 1, "新建不自动请求上游或模型列表");
    assert.equal((await postAi(proxy, "test")).status, 200);
    await saveConfig(proxy, { ...beta, apiKey: "beta-secret" });
    const updatedA = await saveConfig(proxy, { ...alpha, profileId: aId });
    assert.equal(updatedA.activeProfileId, aId); assert.equal(updatedA.hasKey, true);
    assert.equal((await postAi(proxy, "test")).status, 200);
    const selectedB = await changeProfile(proxy, "select", bId);
    assert.equal(selectedB.tested, false); assert.equal(selectedB.revision, updatedA.revision + 1);
    assert.notEqual(selectedB.token, updatedA.token);
    await expectFailure(await postAi(proxy, "test", {}, { "x-tuning-session": updatedA.token }), 403, "session", false);
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.deepEqual(calls, [
      { url: "https://alpha.invalid/v1/chat/completions", key: "Bearer alpha-secret", model: "manual-model" },
      { url: "https://beta.invalid/v2/chat/completions", key: undefined, model: "beta-model" },
      { url: "https://alpha.invalid/v1/chat/completions", key: "Bearer alpha-secret", model: "manual-model" },
      { url: "https://beta.invalid/v2/chat/completions", key: "Bearer beta-secret", model: "beta-model" },
    ]);
    const again = await changeProfile(proxy, "select", bId);
    assert.equal(again.tested, false); assert.equal(again.revision, selectedB.revision + 1); assert.notEqual(again.token, selectedB.token);
    const remaining = await changeProfile(proxy, "delete", bId);
    assert.equal(remaining.activeProfileId, aId); assert.equal(remaining.hasKey, true); assert.equal(remaining.profiles.length, 1);
    const empty = await changeProfile(proxy, "delete", aId);
    assert.deepEqual(empty.profiles, []); assert.equal(empty.activeProfileId, null);
    assert.equal(empty.configured, false); assert.equal(empty.model, null); assert.equal(empty.baseUrl, ""); assert.equal(empty.hasKey, false);
    await expectFailure(await postAi(proxy, "profiles", { action: "delete", id: aId }), 400, "profile_not_found", false);
    for (const value of [a, b, updatedA, selectedB, again, remaining, empty]) {
      assert.doesNotMatch(JSON.stringify(value), /alpha-secret|beta-secret|unattached-secret|apiKey/);
      for (const profile of value.profiles) assert.deepEqual(Object.keys(profile).sort(), ["baseUrl", "hasKey", "id", "model", "models", "name"]);
    }
    assert.equal(calls.length, 4);
  } finally { await proxy.close(); }
});

test("配置边界：重名、名称/模型限长、20组上限、非法操作均不修改内存或出站", async () => {
  let calls = 0;
  const proxy = await proxyFixture({ upstreamBase: "", model: "", fetchImpl: async () => { calls++; throw new Error("unexpected outbound"); } });
  const config = { baseUrl: "https://never-contact.invalid/v1", model: "handwritten", name: "Alpha" };
  try {
    const initial = await saveConfig(proxy, config);
    for (const [patch, error] of [
      [{ profileId: null, name: " alpha " }, "duplicate_name"], [{ profileId: "missing" }, "profile_not_found"],
      ...[{}, [], 123, ""].map(profileId => [{ profileId }, "bad_config"]),
      ...["", "  ", null, 12, "a\nb", "x".repeat(81)].map(name => [{ name }, "bad_name"]),
      ...[null, "one", [12], [""], ["bad\nmodel"], ["x".repeat(201)], Array(21).fill("valid")].map(models => [{ models }, "bad_models"]),
    ]) {
      await expectFailure(await postAi(proxy, "config", { ...config, ...patch }), 400, error, false);
      assert.deepEqual(await getSession(proxy), initial);
    }
    for (const payload of [null, {}, [], { action: "select" }, { action: "unknown", id: initial.activeProfileId },
      { action: "select", id: 12 }, { action: "delete", id: initial.activeProfileId, extra: true }]) {
      await expectFailure(await postAi(proxy, "profiles", payload), 400, "bad_profile", false);
      assert.deepEqual(await getSession(proxy), initial);
    }
    await expectFailure(await postAi(proxy, "profiles", { action: "select", id: "missing" }), 400, "profile_not_found", false);
    await expectFailure(await fetch(`${proxy.base}/api/ai/profiles`, { headers: proxy.headers }), 405, "method", false);
    for (let i = 1; i < 20; i++) await saveConfig(proxy, { ...config, profileId: null, name: String(i) });
    const full = await getSession(proxy);
    await expectFailure(await postAi(proxy, "config", { ...config, profileId: null, name: "overflow" }), 400, "profile_limit", false);
    assert.deepEqual(await getSession(proxy), full);
    const edited = await saveConfig(proxy, { ...config, name: "x".repeat(80), model: "m".repeat(200), models: Array.from({ length: 20 }, (_, i) => `m-${i}`) });
    assert.equal(edited.profiles.length, 20); assert.equal(edited.profiles.at(-1).models.length, 20);
    assert.equal(calls, 0);
  } finally { await proxy.close(); }
});

test("保存锁：异步落盘期间只读旧会话，配置/选择/删除/测试/建议互斥，迟到旧令牌拒绝", async () => {
  let entered, release, stored, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const store = { persistence: "encrypted", async save(state) { entered(); await gate; stored = structuredClone(state); } };
  const proxy = await proxyFixture({ store, fetchImpl: async () => { calls++; return new Response(suggestionEnvelope()); } });
  let client;
  try {
    const initial = await getSession(proxy), text = summaryTextOf();
    const body = JSON.stringify({ action: "delete", id: initial.activeProfileId });
    const enteredBody = new Promise(resolve => proxy.server.once("request", resolve));
    const late = new Promise((resolve, reject) => {
      client = request(`${proxy.base}/api/ai/profiles`, { method: "POST", headers: proxy.headers }, res => {
        let text = ""; res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      });
      client.on("error", reject); client.write(body.slice(0, 1));
    });
    await enteredBody;
    const saving = postAi(proxy, "config", { baseUrl: "https://new.invalid/v1", model: "new-model" });
    await started;
    assert.deepEqual(await getSession(proxy), initial); assert.equal(stored, undefined);
    await expectFailure(await postAi(proxy, "config", { baseUrl: "https://other.invalid", model: "other" }), 409, "busy", false);
    for (const action of ["select", "delete"]) await expectFailure(await postAi(proxy, "profiles", { action, id: initial.activeProfileId }), 409, "busy", false);
    await expectFailure(await postAi(proxy, "test"), 429, "busy", false);
    await expectFailure(await proxy.send(text), 429, "busy", false);
    release();
    const result = await saving; assert.equal(result.status, 200);
    const saved = await result.json(); proxy.headers["x-tuning-session"] = saved.token;
    assert.equal(saved.model, "new-model"); assert.equal(saved.revision, initial.revision + 1);
    assert.equal(stored.profiles[0].model, "new-model"); assert.equal(calls, 0);
    client.end(body.slice(1));
    const stale = await late; assert.equal(stale.status, 403); assert.equal(stale.body.error, "session");
    assert.deepEqual(await getSession(proxy), saved);
    assert.equal((await proxy.send(text)).status, 200, "busy 不消耗摘要"); assert.equal(calls, 1);
  } finally { release(); client?.destroy(); await proxy.close(); }
});

test("保存失败：配置/选择/删除保持配置、Key、token、revision及测试结论；错误固定脱敏且可显式重试", async () => {
  let failing = false, stored, calls = 0;
  const store = { persistence: "encrypted", async save(state) {
    if (failing) throw new Error("private-path alpha-secret");
    stored = structuredClone(state);
  } };
  const proxy = await proxyFixture({ upstreamBase: "", model: "", store, fetchImpl: async (_url, init) => {
    calls++; assert.equal(init.headers.authorization, "Bearer beta-secret"); return new Response(testEnvelope());
  } });
  const config = { baseUrl: "https://alpha.invalid/v1", model: "a", name: "Alpha", apiKey: "alpha-secret" };
  try {
    const a = await saveConfig(proxy, config);
    const b = await saveConfig(proxy, { ...config, name: "Beta", model: "b", profileId: null, apiKey: "beta-secret" });
    assert.equal((await postAi(proxy, "test")).status, 200);
    const initial = await getSession(proxy), disk = structuredClone(stored);
    failing = true;
    for (const [action, payload] of [["config", { ...config, profileId: b.activeProfileId, name: "Changed" }],
      ["profiles", { action: "select", id: a.activeProfileId }], ["profiles", { action: "delete", id: b.activeProfileId }]]) {
      const failed = await expectFailure(await postAi(proxy, action, payload), 503, "storage_failed", false);
      assert.doesNotMatch(JSON.stringify(failed), /private-path|alpha-secret|beta-secret/);
      const after = await getSession(proxy), { storageError, ...rest } = after;
      assert.equal(typeof storageError, "string"); assert.deepEqual(rest, initial); assert.deepEqual(stored, disk);
    }
    assert.equal((await postAi(proxy, "test")).status, 200, "失败后仍只使用原活动配置的 Key");
    failing = false;
    const recovered = await changeProfile(proxy, "select", a.activeProfileId);
    assert.equal(recovered.storageError, undefined); assert.equal(recovered.tested, false); assert.equal(recovered.revision, initial.revision + 1);
    assert.equal(calls, 2);
  } finally { await proxy.close(); }
});

test("摘要防重放：跨服务切换、删除并重建配置也不清空 seenHashes", async () => {
  let calls = 0;
  const proxy = await proxyFixture({ fetchImpl: async () => { calls++; return new Response(suggestionEnvelope()); } });
  const text = summaryTextOf();
  try {
    assert.equal((await proxy.send(text)).status, 200);
    const a = await getSession(proxy);
    const b = await saveConfig(proxy, { baseUrl: "https://beta.invalid/v1", model: "beta", name: "Beta", profileId: null });
    await expectFailure(await proxy.send(text), 409, "summary_replayed", false);
    await changeProfile(proxy, "select", a.activeProfileId);
    await expectFailure(await proxy.send(text), 409, "summary_replayed", false);
    await changeProfile(proxy, "delete", a.activeProfileId);
    await changeProfile(proxy, "delete", b.activeProfileId);
    await saveConfig(proxy, { baseUrl: "https://new.invalid/v1", model: "new" });
    await expectFailure(await proxy.send(text), 409, "summary_replayed", false);
    assert.equal(calls, 1);
  } finally { await proxy.close(); }
});

test("Key 空白回环反例：启动与保存统一去空白，HTTP 有效 Key 回显仍被隐藏", async () => {
  const keys = ["fictional-startup-key", "fictional-saved-key"];
  const authorizations = [];
  const upstream = createServer((req, res) => {
    req.resume(); authorizations.push(req.headers.authorization);
    const key = req.headers.authorization?.slice("Bearer ".length).trim();
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      observations: [key], hypotheses: [key], validation: [key], risks: [key], candidates: [],
    }) } }] }));
  });
  const port = await listen(upstream), baseUrl = `http://127.0.0.1:${port}/v1`;
  const proxy = await proxyFixture({ upstreamBase: baseUrl, apiKey: `  ${keys[0]}  ` });
  try {
    for (const [index, key] of keys.entries()) {
      if (index) await saveConfig(proxy, { baseUrl, model: "fake", apiKey: `${key}   ` });
      const response = await proxy.send();
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(authorizations[index], `Bearer ${key}`);
      for (const field of ["observations", "hypotheses", "validation", "risks"]) {
        assert.deepEqual(body.suggestion[field], ["[已隐藏]"]);
      }
      assert.equal(JSON.stringify(body).includes(key), false);
    }
    const saved = await getSession(proxy);
    const unchanged = await saveConfig(proxy, { baseUrl, model: "fake", apiKey: `  ${keys[1]} ` });
    assert.equal(unchanged.revision, saved.revision + 1);
    assert.equal(unchanged.hasKey, true);
    const cleared = await saveConfig(proxy, { baseUrl, model: "fake", apiKey: "   " });
    assert.equal(cleared.hasKey, false);
    assert.equal(authorizations.length, 2);
  } finally { await close(proxy.server); await close(upstream); }
});

test("Key 截断回环反例：解码后先脱敏再 trim/截至500，转义与超长 Key 不泄漏前缀", async () => {
  const fields = ["observations", "hypotheses", "validation", "risks"];
  let key, values;
  const upstream = createServer((req, res) => {
    req.resume();
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      ...Object.fromEntries(fields.map(field => [field, values])), candidates: [],
    }) } }] }));
  });
  const port = await listen(upstream), baseUrl = `http://127.0.0.1:${port}/v1`;
  const proxy = await proxyFixture({ upstreamBase: baseUrl });
  try {
    for (key of ['fictional-"quoted\\key-canary', `fictional-${"k".repeat(510)}-end`]) {
      values = [key, `  ${key}  `, `${"x".repeat(490)}${key}`, `${"x".repeat(499)}${key}`];
      await saveConfig(proxy, { baseUrl, model: "fake", apiKey: key });
      const response = await proxy.send();
      assert.equal(response.status, 200);
      const body = await response.json();
      for (const field of fields) {
        assert.deepEqual(body.suggestion[field], ["[已隐藏]", "[已隐藏]", `${"x".repeat(490)}[已隐藏]`, `${"x".repeat(499)}[`]);
        assert.ok(body.suggestion[field].every(value => value.length <= 500));
      }
      assert.equal(JSON.stringify(body).includes("fictional-"), false);
    }
  } finally { await close(proxy.server); await close(upstream); }
});

test("fixture 出站反例：只调用自身假上游精确 origin，其他 HTTPS/端口/主机在 fetch 前拒绝", { timeout: 15000 }, async () => {
  const port = await freeFixturePort(), upstreamOrigin = `http://127.0.0.1:${port + 1}`;
  const fixtureUrl = new URL("./fixtures/tuning-settings-server.mjs", import.meta.url).href;
  const fetchOrigins = [];
  // 即使 fixture 回归，也在真正联网前拦住所有非自身目标；IPC 记录检测的是 fetch 调用而非网络失败。
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      const origin = new URL(url).origin;
      process.send({ fetchOrigin: origin });
      if (origin !== ${JSON.stringify(upstreamOrigin)}) throw new Error("test blocked outbound fetch");
      return nativeFetch(url, init);
    };
    await import(${JSON.stringify(fixtureUrl)});
  `], { env: { TUNING_FIXTURE_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const exited = once(child, "exit");
  child.on("message", message => { fetchOrigins.push(message.fetchOrigin); });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    const output = await Promise.race([
      once(child.stdout, "data").then(([chunk]) => JSON.parse(String(chunk))),
      exited.then(() => { throw new Error(`fixture 启动失败：${stderr}`); }),
    ]);
    assert.equal(output.baseUrl, `${upstreamOrigin}/v1`);
    const base = `http://127.0.0.1:${port}`;
    const proxy = { base, headers: { origin: base, "content-type": "application/json" } };
    proxy.headers["x-tuning-session"] = (await getSession(proxy)).token;
    await saveConfig(proxy, { baseUrl: output.baseUrl, model: "fixture-ok", apiKey: "fictional-fixture-key" });
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.equal((await postAi(proxy, "advise", JSON.parse(summaryBody(summaryTextOf())))).status, 200);
    const allowedCalls = fetchOrigins.length;
    assert.equal(allowedCalls, 2);
    for (const baseUrl of ["https://fixture-external.invalid/v1", `${base}/v1`,
      `http://localhost:${port + 1}/v1`, `https://127.0.0.1:${port + 1}/v1`,
      `https://127.0.0.1.fixture-external.invalid:${port + 1}/v1`]) {
      await saveConfig(proxy, { baseUrl, model: "fixture-ok", apiKey: "" });
      for (const [action, payload] of [["test", {}], ["advise", JSON.parse(summaryBody(summaryTextOf()))]]) {
        await expectFailure(await postAi(proxy, action, payload), 502, "upstream_unreachable", true);
      }
    }
    assert.equal(fetchOrigins.length, allowedCalls, "被拒目标不得调用网络 fetch");
    await saveConfig(proxy, { baseUrl: output.baseUrl, model: "fixture-ok" });
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.deepEqual(fetchOrigins, Array(3).fill(upstreamOrigin));
    assert.equal(stderr, "");
  } finally { child.kill(); await exited; }
});

test("配置反例：非法字段、地址、模型和密钥不修改会话且不转发", async () => {
  let calls = 0;
  const proxy = await proxyFixture({ fetchImpl: async () => { calls++; return new Response(testEnvelope()); } });
  const good = { baseUrl: "http://127.0.0.1:1/v1", model: "fake" };
  try {
    const initial = await getSession(proxy);
    for (const [payload, error] of [
      [null, "bad_config"], [[], "bad_config"], [{}, "bad_config"], [{ ...good, extra: "secret" }, "bad_config"],
      ...["", "garbage", "http://example.com/v1", "https://user:secret@example.com/v1", "https://example.com/v1?key=secret",
        "https://example.com/v1#secret", null, 12].map(baseUrl => [{ ...good, baseUrl }, "bad_base_url"]),
      ...["", "  ", null, {}, 123, "a\nb", "x".repeat(201)].map(model => [{ ...good, model }, "bad_model"]),
      ...[null, 123, {}, "bad\r\nheader", "密钥", "x".repeat(8193)].map(apiKey => [{ ...good, apiKey }, "bad_key"]),
    ]) {
      const body = await expectFailure(await postAi(proxy, "config", payload), 400, error, false);
      assert.doesNotMatch(JSON.stringify(body), /secret|example\.com/);
      assert.deepEqual(await getSession(proxy), initial);
    }
    await expectFailure(await fetch(`${proxy.base}/api/ai/config`, { headers: proxy.headers }), 405, "method", false);
    assert.equal(calls, 0);
  } finally { await close(proxy.server); }
});

test("所有 mutation：Host/Origin/会话/JSON MIME 与请求体限制一致，拒绝时 forwarded=false", async () => {
  let calls = 0;
  const proxy = await proxyFixture({ fetchImpl: async () => { calls++; return new Response(testEnvelope()); } });
  try {
    for (const action of ["config", "profiles", "test", "advise"]) {
      await expectFailure(await postAi(proxy, action, {}, { origin: "https://evil.example" }), 403, "bad_origin", false);
      await expectFailure(await postAi(proxy, action, {}, { "x-tuning-session": "wrong" }), 403, "session", false);
      for (const contentType of ["text/plain", "application/jsonp", "application/json-extra", ""]) {
        await expectFailure(await postAi(proxy, action, {}, { "content-type": contentType }), 415, "content_type", false);
      }
      const badHost = await new Promise((resolve, reject) => {
        const req = request(`${proxy.base}/api/ai/${action}`, { method: "POST", headers: { ...proxy.headers, host: "evil.example" } }, res => {
          let text = "";
          res.on("data", chunk => { text += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.once("error", reject); req.end("{}");
      });
      assert.equal(badHost.status, 403); assert.equal(badHost.body.error, "bad_host"); assert.equal(badHost.body.forwarded, false);
      for (const body of ["{", JSON.stringify({ oversized: "x".repeat(256 * 1024) })]) {
        await expectFailure(await fetch(`${proxy.base}/api/ai/${action}`, { method: "POST", headers: proxy.headers, body }), 400, "bad_body", false);
      }
    }
    for (const body of [null, [], { summaryText: "private-experiment" }, { apiKey: "private-key" }]) {
      await expectFailure(await postAi(proxy, "test", body), 400, "bad_test", false);
    }
    assert.equal(calls, 0);
  } finally { await close(proxy.server); }
});

test("连接测试：仅发送固定最小 JSON 提示、保留推理预算且用量数字白名单脱敏", async () => {
  let sent, calls = 0, valid = true;
  const proxy = await proxyFixture({ apiKey: "secret-for-test", fetchImpl: async (url, init) => {
    calls++; sent = { url, ...init, body: JSON.parse(init.body) };
    return new Response(valid ? testEnvelope({ prompt_tokens: 8, completion_tokens: 4, total_tokens: 12,
      prompt_tokens_details: { cached_tokens: 2, secret: "secret-for-test" },
      completion_tokens_details: { reasoning_tokens: 3, audio_tokens: "secret-for-test" },
      private: "secret-for-test", model: "secret-for-test" }) : "private-upstream-body secret-for-test");
  } });
  try {
    assert.equal((await getSession(proxy)).tested, false); assert.equal(calls, 0);
    const response = await postAi(proxy, "test", {}, { "content-type": "application/json; charset=utf-8" });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, { ok: true, model: "fake", upstreamHost: "127.0.0.1:1", revision: 0, forwarded: true,
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12,
        prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 } } });
    assert.equal(sent.method, "POST"); assert.equal(sent.redirect, "error");
    assert.equal(sent.url.pathname, "/v1/chat/completions"); assert.equal(sent.headers.authorization, "Bearer secret-for-test");
    assert.equal(sent.body.model, "fake"); assert.equal(sent.body.max_tokens, 8192);
    assert.deepEqual(sent.body.messages.map(message => message.role), ["system", "user"]);
    assert.ok(JSON.stringify(sent.body.messages).length < 250);
    assert.doesNotMatch(JSON.stringify(sent.body), /summary|baseline|restrictions|候选|姿态|secret-for-test/);
    assert.equal((await getSession(proxy)).tested, true); assert.equal(calls, 1);
    valid = false;
    const failed = await expectFailure(await postAi(proxy, "test"), 502, "upstream_json", true);
    assert.doesNotMatch(JSON.stringify(failed), /private-upstream-body|secret-for-test/);
    assert.equal((await getSession(proxy)).tested, false);
    valid = true;
    assert.equal((await postAi(proxy, "test")).status, 200); assert.equal((await getSession(proxy)).tested, true);
    assert.equal(calls, 3, "每个显式测试只调用一次，不隐式重试");
  } finally { await close(proxy.server); }
});

test("上游错误分类：测试和建议共用固定中文脱敏响应，401/403/模型/限流分别可辨", async () => {
  let status = 401, calls = 0;
  const upstream = createServer((req, res) => {
    req.resume(); calls++;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `private-body ${req.headers.authorization}`, model: "private-model" } }));
  });
  const port = await listen(upstream);
  const proxy = await proxyFixture({ upstreamBase: `http://127.0.0.1:${port}/v1`, apiKey: "leak-canary-key" });
  try {
    for (const [code, error] of [[401, "upstream_auth"], [403, "upstream_forbidden"], [400, "upstream_model"],
      [404, "upstream_model"], [429, "upstream_rate_limit"], [500, "upstream_http"], [418, "upstream_http"]]) {
      status = code;
      let message;
      for (const action of ["test", "advise"]) {
        const response = action === "test" ? await postAi(proxy, action) : await proxy.send();
        const body = await expectFailure(response, 502, error, true);
        assert.equal(body.status, code);
        assert.deepEqual(Object.keys(body).sort(), ["error", "forwarded", "message", "status"]);
        assert.doesNotMatch(JSON.stringify(body), /leak-canary-key|private-body|private-model|Bearer/);
        if (message) assert.equal(body.message, message);
        message = body.message;
      }
      assert.equal((await getSession(proxy)).tested, false);
    }
    assert.equal(calls, 14);
  } finally { await close(proxy.server); await close(upstream); }
});

test("上游协议反例：JSON/envelope/截断/建议 Schema 分开，异常与用量均不回显 Key", async () => {
  let output = "", networkError = false, calls = 0;
  const proxy = await proxyFixture({ apiKey: "canary-secret", fetchImpl: async () => {
    calls++;
    if (networkError) throw new Error("private-network-error canary-secret");
    return new Response(output);
  } });
  const envelope = content => JSON.stringify({ choices: [{ message: { content } }] });
  try {
    for (const [text, error] of [
      ["private-body canary-secret", "upstream_json"], ["null", "upstream_shape"], ["[]", "upstream_shape"],
      ['{"choices":{}}', "upstream_shape"], ['{"choices":[]}', "upstream_shape"],
      [envelope(null), "upstream_shape"], [envelope({ ok: true }), "upstream_shape"],
      [JSON.stringify({ choices: [{ message: { content: "canary-secret" }, finish_reason: "length" }] }), "upstream_truncated"],
    ]) {
      output = text;
      for (const response of [await postAi(proxy, "test"), await proxy.send()]) {
        const body = await expectFailure(response, 502, error, true);
        assert.doesNotMatch(JSON.stringify(body), /private-body|canary-secret/);
      }
    }
    for (const text of ["[]", "null", '{"ok":false}', '{"ok":true,"extra":"canary-secret"}', '{"ok":"true"}']) {
      output = envelope(text);
      await expectFailure(await postAi(proxy, "test"), 502, "upstream_shape", true);
    }
    output = envelope("```json\n{\"ok\":true}\n```");
    await expectFailure(await postAi(proxy, "test"), 502, "upstream_json", true);
    for (const content of ["not-json canary-secret", '{"private":"canary-secret"}',
      JSON.stringify({ observations: [], hypotheses: [], validation: [], risks: [], candidates: [{ kp: 101, ki: 0 }] })]) {
      output = envelope(content);
      const body = await expectFailure(await proxy.send(), 502, "suggestion_invalid", true);
      assert.doesNotMatch(JSON.stringify(body), /canary-secret/);
    }
    networkError = true;
    for (const response of [await postAi(proxy, "test"), await proxy.send()]) {
      const body = await expectFailure(response, 502, "upstream_unreachable", true);
      assert.doesNotMatch(JSON.stringify(body), /canary-secret|private-network-error/);
    }
    networkError = false;
    output = testEnvelope({ total_tokens: "canary-secret", completion_tokens: -1, prompt_tokens: 0, private: "canary-secret" });
    assert.deepEqual((await (await postAi(proxy, "test")).json()).usage, { prompt_tokens: 0 });
    output = envelope(JSON.stringify({ observations: ["reflected canary-secret"], hypotheses: ["canary-secret"],
      validation: ["canary-secret"], risks: ["canary-secret"], candidates: [] }));
    const advised = await (await proxy.send()).json();
    assert.equal(advised.revision, 0); assert.equal(advised.forwarded, true);
    assert.deepEqual(advised.suggestion.observations, ["reflected [已隐藏]"]);
    assert.doesNotMatch(JSON.stringify(advised), /canary-secret/);
    assert.equal(advised.usage, null);
    assert.equal(calls, 29);
  } finally { await close(proxy.server); }
});

test("重定向不携带 Key 跟随：测试/建议均中止且不会隐式重试", async () => {
  let redirectedCalls = 0, calls = 0;
  const target = createServer((req, res) => { req.resume(); redirectedCalls++; res.end(testEnvelope()); });
  const targetPort = await listen(target);
  const upstream = createServer((req, res) => {
    req.resume(); calls++;
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/private` }); res.end();
  });
  const port = await listen(upstream);
  const proxy = await proxyFixture({ upstreamBase: `http://127.0.0.1:${port}/v1`, apiKey: "redirect-secret" });
  try {
    await expectFailure(await postAi(proxy, "test"), 502, "upstream_unreachable", true);
    await expectFailure(await proxy.send(), 502, "upstream_unreachable", true);
    assert.equal(calls, 2); assert.equal(redirectedCalls, 0);
  } finally { await close(proxy.server); await close(upstream); await close(target); }
});

test("配置竞态：慢请求读完 body 后重查令牌，config/test/advise 都不能越过轮换", async () => {
  let calls = 0;
  const proxy = await proxyFixture({ fetchImpl: async () => { calls++; return new Response(testEnvelope()); } });
  const config = { baseUrl: "http://127.0.0.1:1/v1", model: "fake" };
  let client;
  try {
    for (const action of ["config", "profiles", "test", "advise"]) {
      const body = action === "config" ? JSON.stringify({ ...config, model: "stale-model" })
        : action === "profiles" ? JSON.stringify({ action: "select", id: (await getSession(proxy)).activeProfileId })
          : action === "test" ? "{}" : summaryBody(summaryTextOf());
      const entered = new Promise(resolve => proxy.server.once("request", resolve));
      const response = new Promise((resolve, reject) => {
        client = request(`${proxy.base}/api/ai/${action}`, { method: "POST", headers: proxy.headers }, res => {
          let text = "";
          res.on("data", chunk => { text += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        client.once("error", reject); client.write(body.slice(0, 1));
      });
      await entered;
      const oldToken = proxy.headers["x-tuning-session"];
      const saved = await saveConfig(proxy, config);
      assert.notEqual(saved.token, oldToken);
      client.end(body.slice(1));
      const stale = await response;
      assert.equal(stale.status, 403); assert.equal(stale.body.error, "session"); assert.equal(stale.body.forwarded, false);
      assert.deepEqual(await getSession(proxy), saved);
    }
    assert.equal(calls, 0);
  } finally { client?.destroy(); await close(proxy.server); }
});

test("单在途跨端点：测试/建议互斥，配置 409 busy，不旋转令牌或消耗未发送摘要", async () => {
  let release, entered, calls = 0;
  let started = new Promise(resolve => { entered = resolve; });
  const proxy = await proxyFixture({ fetchImpl: async () => {
    calls++; entered(); await new Promise(resolve => { release = resolve; });
    return new Response(calls === 1 ? testEnvelope() : suggestionEnvelope());
  } });
  const config = { baseUrl: "http://127.0.0.1:1/v1", model: "new-model" }, text = summaryTextOf();
  try {
    const initial = await getSession(proxy), testing = postAi(proxy, "test");
    await started;
    await expectFailure(await postAi(proxy, "config", config), 409, "busy", false);
    for (const action of ["select", "delete"]) await expectFailure(await postAi(proxy, "profiles", { action, id: initial.activeProfileId }), 409, "busy", false);
    await expectFailure(await postAi(proxy, "test"), 429, "busy", false);
    await expectFailure(await proxy.send(text), 429, "busy", false);
    assert.deepEqual(await getSession(proxy), initial);
    release(); assert.equal((await testing).status, 200);
    started = new Promise(resolve => { entered = resolve; });
    const advising = proxy.send(text);
    await started;
    await expectFailure(await postAi(proxy, "config", config), 409, "busy", false);
    for (const action of ["select", "delete"]) await expectFailure(await postAi(proxy, "profiles", { action, id: initial.activeProfileId }), 409, "busy", false);
    await expectFailure(await postAi(proxy, "test"), 429, "busy", false);
    await expectFailure(await proxy.send(), 429, "busy", false);
    release();
    const result = await (await advising).json();
    assert.equal(result.revision, 0); assert.equal(result.model, "fake"); assert.equal(result.forwarded, true);
    assert.equal(calls, 2);
    const saved = await saveConfig(proxy, config);
    assert.equal(saved.revision, 1); assert.equal(saved.tested, false);
    await expectFailure(await proxy.send(text), 409, "summary_replayed", false);
    assert.equal(calls, 2);
  } finally { release?.(); await close(proxy.server); }
});

test("失败恢复：失败摘要在改模型/换Key/相同保存后仍不重放，拒绝摘要可修复再发", async () => {
  let calls = 0, failUpstream = true;
  const proxy = await proxyFixture({ fetchImpl: async () => {
    calls++;
    return failUpstream ? new Response("private-body", { status: 401 }) : new Response(suggestionEnvelope());
  } });
  const text = summaryTextOf(), config = { baseUrl: "http://127.0.0.1:1/v1", model: "fixed-model", apiKey: "new-secret" };
  try {
    const invalid = JSON.parse(summaryBody(text)); invalid.summarySha256 = "0".repeat(64);
    await expectFailure(await postAi(proxy, "advise", invalid), 409, "summary_changed", false);
    assert.equal(calls, 0);
    await expectFailure(await proxy.send(text), 502, "upstream_auth", true);
    const saved = await saveConfig(proxy, config);
    await expectFailure(await proxy.send(text), 409, "summary_replayed", false);
    const unchanged = await saveConfig(proxy, config);
    assert.equal(unchanged.revision, saved.revision + 1); assert.notEqual(unchanged.token, saved.token);
    await expectFailure(await proxy.send(text), 409, "summary_replayed", false);
    failUpstream = false;
    const result = await (await proxy.send()).json();
    assert.equal(result.revision, 2); assert.equal(result.model, "fixed-model"); assert.equal(calls, 2);
    assert.equal((await getSession(proxy)).tested, false, "只有显式连接测试更新测试结论");
  } finally { await close(proxy.server); }
});

test("连接测试流边界：取消、1 MiB 超限、总超时均中止，失败可重新配置并测试", { timeout: 12000 }, async () => {
  let mode = "disconnect", entered, closed;
  let started = new Promise(resolve => { entered = resolve; });
  let disconnected = new Promise(resolve => { closed = resolve; });
  const upstream = createServer((req, res) => {
    req.resume();
    res.once("close", () => closed());
    res.writeHead(200, { "content-type": "application/json" }); res.flushHeaders(); entered();
    if (mode === "oversize") res.write(Buffer.alloc(1024 * 1024 + 1, 32));
    if (mode === "success") res.end(testEnvelope());
  });
  const port = await listen(upstream), baseUrl = `http://127.0.0.1:${port}/v1`;
  const proxy = await proxyFixture({ upstreamBase: baseUrl, timeoutMs: 300 });
  const bounded = promise => Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("测试上游未及时断开")), 2000); timer.unref();
  })]);
  let client;
  try {
    client = request(`${proxy.base}/api/ai/test`, { method: "POST", headers: proxy.headers });
    client.on("error", () => {}); client.end("{}");
    await bounded(started); client.destroy(); await bounded(disconnected);
    assert.equal((await getSession(proxy)).tested, false);
    for (const [nextMode, error] of [["oversize", "upstream_too_large"], ["timeout", "timeout"]]) {
      mode = nextMode;
      disconnected = new Promise(resolve => { closed = resolve; });
      await expectFailure(await postAi(proxy, "test"), 502, error, true);
      await bounded(disconnected);
      assert.equal((await getSession(proxy)).tested, false);
    }
    mode = "success";
    const saved = await saveConfig(proxy, { baseUrl, model: "recovered" });
    const success = await (await postAi(proxy, "test")).json();
    assert.equal(success.ok, true); assert.equal(success.revision, saved.revision); assert.equal(success.model, "recovered");
    assert.equal((await getSession(proxy)).tested, true);
  } finally {
    client?.destroy(); proxy.server.closeAllConnections(); upstream.closeAllConnections();
    await close(proxy.server); await close(upstream);
  }
});

test("取消迟到响应：上游忽略 abort 也不能写回 tested，释放后新配置可正常工作", { timeout: 10000 }, async () => {
  let release, entered, aborted, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const cancelled = new Promise(resolve => { aborted = resolve; });
  const proxy = await proxyFixture({ fetchImpl: async (_url, { signal }) => {
    calls++;
    if (calls === 1) {
      signal.addEventListener("abort", aborted, { once: true }); entered();
      await new Promise(resolve => { release = resolve; });
    }
    return new Response(testEnvelope());
  } });
  let client;
  try {
    client = request(`${proxy.base}/api/ai/test`, { method: "POST", headers: proxy.headers });
    client.on("error", () => {}); client.end("{}");
    await started; client.destroy(); await cancelled;
    const config = { baseUrl: "http://127.0.0.1:1/v1", model: "new-after-cancel" };
    await expectFailure(await postAi(proxy, "config", config), 409, "busy", false);
    assert.equal((await getSession(proxy)).tested, false);
    release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await getSession(proxy)).tested, false, "取消后的成功内容不得复活测试结论");
    const saved = await saveConfig(proxy, config);
    assert.equal(saved.tested, false); assert.equal(saved.revision, 1);
    const success = await (await postAi(proxy, "test")).json();
    assert.equal(success.ok, true); assert.equal(success.model, "new-after-cancel"); assert.equal(success.revision, 1);
    assert.equal((await getSession(proxy)).tested, true); assert.equal(calls, 2);
  } finally { client?.destroy(); release?.(); await close(proxy.server); }
});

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

test("本机代理：指纹集合固定1024项，配置轮换不清零，连接测试不占建议预算", { timeout: 20000 }, async () => {
  let calls = 0;
  const proxy = await proxyFixture({ fetchImpl: async (_url, init) => {
    calls++;
    return new Response(JSON.parse(init.body).messages[1].content.startsWith("调参实验摘要") ? suggestionEnvelope() : testEnvelope());
  } });
  const first = summaryTextOf();
  try {
    assert.equal((await postAi(proxy, "test")).status, 200);
    assert.equal((await proxy.send(first)).status, 200);
    for (let i = 1; i < MAX_SUMMARIES; i++) assert.equal((await proxy.send()).status, 200);
    await saveConfig(proxy, { baseUrl: "http://127.0.0.1:1/v1", model: "new-after-full" });
    const full = await proxy.send();
    await expectFailure(full, 429, "summary_limit", false);
    await expectFailure(await proxy.send(first), 409, "summary_replayed", false);
    assert.equal((await postAi(proxy, "test")).status, 200, "建议预算用尽不阻止独立连接测试");
    assert.equal(calls, MAX_SUMMARIES + 2);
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
