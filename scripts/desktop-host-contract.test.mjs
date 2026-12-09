import assert from "node:assert/strict";
import test, { after } from "node:test";
import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { createTuningAiServer } from "./tuning-ai-server.mjs";
import { startDesktopHost, navigationTarget, restrictDesktopApi, restrictWindow, restrictPermissions } from "../desktop/host.mjs";
import { testArtifactTempDir, cleanupArtifactDir } from "./test-artifacts.mjs";

const taskDir = testArtifactTempDir("contracts", "desktop-host-");
after(() => cleanupArtifactDir(taskDir));
const dist = join(taskDir, "dist-desktop");
mkdirSync(dist);
writeFileSync(join(dist, "index.html"), "<!doctype html><title>Desktop contract</title>");
writeFileSync(join(dist, "build-provenance.json"), JSON.stringify({ target: "desktop" }));
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(server.address().port); });
});
const closeServer = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const bounded = async promise => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("生命周期操作未在 2 秒内结束")), 2000);
    })]);
  } finally { clearTimeout(timer); }
};
const http = (url, options = {}, body) => new Promise((resolve, reject) => {
  const client = request(url, { agent: false, ...options }, res => {
    let text = "";
    res.on("data", chunk => { text += chunk; });
    res.on("error", reject);
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  client.on("error", reject);
  client.end(body);
});
const desktopHeader = "x-quat-desktop-auth";
const desktopHeaders = host => ({ [desktopHeader]: host.desktopApiToken });
const readSession = async host => {
  const response = await http(`${host.origin}/api/ai/session`, { headers: desktopHeaders(host) });
  assert.equal(response.status, 200);
  assert.ok(!response.text.includes(host.desktopApiToken), "会话不回传桌面认证令牌");
  return JSON.parse(response.text);
};
const config = async (origin, token, payload, headers = {}) => {
  const response = await http(`${origin}/api/ai/config`, { method: "POST", headers: {
    ...headers, origin, "content-type": "application/json", "x-tuning-session": token,
  } }, JSON.stringify(payload));
  assert.equal(response.status, 200);
  return JSON.parse(response.text);
};

test("桌面宿主：动态回环端口提供随包页面，忽略环境配置，重启不保留 Key", async t => {
  const names = ["TUNING_AI_BASE_URL", "TUNING_AI_MODEL", "TUNING_AI_KEY", "TUNING_AI_PORT"];
  const before = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => {
    if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index];
  }));
  Object.assign(process.env, { TUNING_AI_BASE_URL: "https://never-contact.invalid/v1",
    TUNING_AI_MODEL: "must-not-inherit", TUNING_AI_KEY: "fictional-environment-key", TUNING_AI_PORT: "1" });
  const first = await startDesktopHost(dist);
  t.after(() => first.close());
  assert.equal(first.server.address().address, "127.0.0.1");
  assert.ok(first.server.address().port > 1);
  assert.ok(/^[0-9a-f]{64}$/.test(first.desktopApiToken), "宿主生成 32 字节随机认证令牌");
  const page = await http(first.origin);
  assert.equal(page.status, 200); assert.match(page.text, /Desktop contract/);
  assert.ok(!JSON.stringify(page).includes(first.desktopApiToken), "静态响应不公开桌面认证令牌");
  const initial = await readSession(first);
  assert.equal(initial.configured, false); assert.equal(initial.hasKey, false); assert.equal(initial.model, null);
  const saved = await config(first.origin, initial.token, {
    baseUrl: "https://never-contact.invalid/v1", model: "only-in-memory", apiKey: "fictional-saved-key",
  }, desktopHeaders(first));
  assert.equal(saved.hasKey, true); assert.equal(saved.configured, true);
  assert.doesNotMatch(JSON.stringify(saved), /fictional-/);
  assert.ok(!JSON.stringify(saved).includes(first.desktopApiToken), "配置响应不回传桌面认证令牌");
  await first.close();
  const second = await startDesktopHost(dist);
  t.after(() => second.close());
  assert.ok(second.desktopApiToken !== first.desktopApiToken, "重启更新桌面认证令牌");
  const stale = await http(`${second.origin}/api/ai/session`, { headers: desktopHeaders(first) });
  assert.equal(stale.status, 403); assert.equal(JSON.parse(stale.text).error, "desktop_auth");
  const fresh = await readSession(second);
  assert.equal(fresh.configured, false); assert.equal(fresh.hasKey, false); assert.equal(fresh.revision, 0);
  assert.notEqual(fresh.token, initial.token); assert.notEqual(fresh.token, saved.token);
});

test("CSP：桌面页面、API与错误响应均限制来源，普通代理默认不添加策略", async t => {
  const desktop = await startDesktopHost(dist);
  t.after(() => desktop.close());
  const expected = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; " +
    "object-src 'none'; base-uri 'self'; frame-src 'none'";
  const proxy = createTuningAiServer({ dist });
  t.after(() => proxy.close());
  const port = await listen(proxy.server), origin = `http://127.0.0.1:${port}`;
  for (const [path, status] of [["/", 200], ["/index.html", 200], ["/api/ai/session", 200], ["/api/ai/test", 405], ["/missing", 404]]) {
    const secured = await http(`${desktop.origin}${path}`, { headers: path.startsWith("/api/ai/") ? desktopHeaders(desktop) : {} });
    assert.equal(secured.status, status);
    assert.equal(secured.headers["content-security-policy"], expected);
    const ordinary = await http(`${origin}${path}`);
    assert.equal(ordinary.status, status);
    assert.equal(ordinary.headers["content-security-policy"], undefined);
  }
  const denied = await http(`${desktop.origin}/api/ai/session`);
  assert.equal(denied.status, 403); assert.equal(JSON.parse(denied.text).error, "desktop_auth");
  assert.equal(denied.headers["content-security-policy"], expected);
});

test("构建身份：拒绝缺失、网页版和损坏的桌面 provenance", async () => {
  await assert.rejects(startDesktopHost(join(taskDir, "missing")));
  const wrong = join(taskDir, "wrong-build");
  mkdirSync(wrong);
  writeFileSync(join(wrong, "index.html"), "web");
  await assert.rejects(startDesktopHost(wrong));
  for (const text of ['{"target":"web"}', "{}", "not-json"]) {
    writeFileSync(join(wrong, "build-provenance.json"), text);
    await assert.rejects(startDesktopHost(wrong));
  }
});

test("port=0：Host/Origin 只接受真实端口，错误端口、主机与来源不能配置或调用上游", async t => {
  let calls = 0;
  const proxy = createTuningAiServer({ dist, port: 0, fetchImpl: async () => { calls++; throw new Error("unexpected fetch"); } });
  t.after(() => proxy.close());
  const port = await listen(proxy.server), origin = `http://127.0.0.1:${port}`;
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    const result = await http(`${origin}/api/ai/session`, { headers: { host, origin: `http://${host}` } });
    assert.equal(result.status, 200);
  }
  const otherPort = port === 65535 ? port - 1 : port + 1;
  for (const path of ["session", "config", "test", "advise"]) {
    const options = { method: path === "session" ? "GET" : "POST", headers: {
      origin, "content-type": "application/json", "x-tuning-session": proxy.session,
    } };
    for (const host of ["127.0.0.1:0", "localhost:0", `127.0.0.1:${otherPort}`, `127.0.0.1.evil.invalid:${port}`, "evil.invalid"]) {
      const result = await http(`${origin}/api/ai/${path}`, { ...options, headers: { ...options.headers, host } }, "{}");
      assert.equal(result.status, 403); assert.equal(JSON.parse(result.text).error, "bad_host");
    }
    for (const badOrigin of ["http://127.0.0.1:0", `http://127.0.0.1:${otherPort}`, `https://127.0.0.1:${port}`, "null", "https://evil.invalid"]) {
      const result = await http(`${origin}/api/ai/${path}`, { ...options, headers: { ...options.headers, origin: badOrigin } }, "{}");
      assert.equal(result.status, 403); assert.equal(JSON.parse(result.text).error, "bad_origin");
    }
  }
  await config(origin, proxy.session, { baseUrl: "https://never-contact.invalid/v1", model: "valid" });
  assert.equal(calls, 0);
});

for (const streaming of [false, true]) test(`退出 abort：${streaming ? "上游响应流未结束" : "上游尚未返回响应头"}也立即释放连接及监听端口`, { timeout: 10000 }, async t => {
  let entered, disconnected;
  const started = new Promise(resolve => { entered = resolve; });
  const closedUpstream = new Promise(resolve => { disconnected = resolve; });
  const upstream = createServer((req, res) => {
    req.resume();
    if (req.url === "/health") { res.end("alive"); return; }
    res.once("close", disconnected);
    if (streaming) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"choices":['); }
    entered();
  });
  t.after(() => closeServer(upstream));
  const upstreamPort = await listen(upstream);
  const proxy = createTuningAiServer({ dist, port: 0, upstreamBase: `http://127.0.0.1:${upstreamPort}/v1`, model: "fixture", timeoutMs: 60000 });
  t.after(() => proxy.close());
  const port = await listen(proxy.server), origin = `http://127.0.0.1:${port}`;
  const pending = http(`${origin}/api/ai/test`, { method: "POST", headers: {
    origin, "content-type": "application/json", "x-tuning-session": proxy.session,
  } }, "{}").catch(error => error);
  await bounded(started);
  const closing = proxy.close();
  assert.equal(proxy.close(), closing, "重复退出共用一次关闭操作");
  await bounded(closing);
  await bounded(closedUpstream); await bounded(pending);
  assert.equal(proxy.server.listening, false); assert.equal(proxy.ready, false); assert.equal(proxy.session, "");
  await assert.rejects(http(`${origin}/api/ai/session`));
  const rebound = createServer();
  t.after(() => closeServer(rebound));
  assert.equal(await listen(rebound, port), port, "旧端口可重新绑定");
  assert.equal((await http(`http://127.0.0.1:${upstreamPort}/health`)).text, "alive", "不关闭独立上游服务");
});

test("退出竞态：未读完的请求体断开且不启动新的上游 fetch", { timeout: 10000 }, async t => {
  let calls = 0;
  const proxy = createTuningAiServer({ dist, upstreamBase: "https://never-contact.invalid/v1", model: "fixture",
    fetchImpl: async () => { calls++; throw new Error("unexpected fetch"); } });
  t.after(() => proxy.close());
  const port = await listen(proxy.server), origin = `http://127.0.0.1:${port}`;
  const entered = once(proxy.server, "request");
  const client = request(`${origin}/api/ai/test`, { method: "POST", agent: false, headers: {
    origin, "content-type": "application/json", "content-length": "100", "x-tuning-session": proxy.session,
  } });
  client.on("error", () => {});
  t.after(() => client.destroy());
  const disconnected = new Promise(resolve => client.once("close", resolve));
  client.write("{");
  await bounded(entered);
  await bounded(proxy.close()); await bounded(disconnected);
  assert.equal(calls, 0);
});

test("退出竞态：上游忽略 abort 后迟到的成功响应不复活已清空的会话", { timeout: 10000 }, async t => {
  let entered, release, signal;
  const started = new Promise(resolve => { entered = resolve; });
  const responseReady = new Promise(resolve => { release = resolve; });
  const proxy = createTuningAiServer({ dist, upstreamBase: "https://never-contact.invalid/v1", model: "fixture", apiKey: "fictional-secret",
    fetchImpl: async (_url, init) => {
      signal = init.signal; entered(); await responseReady;
      return new Response('{"choices":[{"message":{"content":"{\\"ok\\":true}"}}]}');
    } });
  t.after(async () => { release(); await proxy.close(); });
  const port = await listen(proxy.server), origin = `http://127.0.0.1:${port}`;
  const pending = http(`${origin}/api/ai/test`, { method: "POST", headers: {
    origin, "content-type": "application/json", "x-tuning-session": proxy.session,
  } }, "{}").catch(error => error);
  await bounded(started); await bounded(proxy.close());
  assert.equal(signal.aborted, true); assert.equal(proxy.ready, false);
  release(); await bounded(pending); await new Promise(resolve => setImmediate(resolve));
  assert.equal(proxy.ready, false); assert.equal(proxy.session, "");
});

test("未监听与已关闭的宿主均可重复关闭", async () => {
  const proxy = createTuningAiServer({ dist });
  const closing = proxy.close();
  assert.equal(proxy.close(), closing);
  await bounded(closing);
  await bounded(proxy.close());
});

test("桌面认证注入：仅精确本机 API 和自建窗口匹配，覆盖混合大小写的同名头", () => {
  const origin = "http://127.0.0.1:43123", webContentsId = 17, desktopApiToken = "f".repeat(64);
  let handler;
  restrictDesktopApi({ webRequest: {
    onBeforeSendHeaders(filter, listener) {
      assert.deepEqual(filter, { urls: ["http://127.0.0.1/*"] });
      handler = listener;
    },
  } }, { origin, desktopApiToken }, webContentsId);
  const headers = Object.freeze({ Accept: "application/json", [desktopHeader]: "caller", "X-Quat-Desktop-Auth": "duplicate" });
  const intercept = details => {
    const replies = [];
    handler({ webContentsId, requestHeaders: headers, ...details }, response => replies.push(response));
    assert.equal(replies.length, 1);
    return replies[0];
  };
  for (const path of ["/api/ai/session?probe=1", "/api/ai/config"]) {
    assert.deepEqual(intercept({ url: `${origin}${path}` }), {
      requestHeaders: { Accept: "application/json", [desktopHeader]: desktopApiToken },
    });
  }
  for (const url of [
    `${origin}/`, `${origin}/assets/app.js?path=/api/ai/config`, `${origin}/api/ai`, `${origin}/api/ai-other/session`,
    `${origin}/api/ai/../index.html`, `${origin}/api/ai%2Fsession`, `${origin}/API/ai/session`,
    "http://127.0.0.1:43124/api/ai/session", "http://127.0.0.1/api/ai/session", "https://127.0.0.1:43123/api/ai/session",
    "http://localhost:43123/api/ai/session", "http://127.1:43123/api/ai/session", "http://127.0.0.1.evil.invalid:43123/api/ai/session",
    "http://user@127.0.0.1:43123/api/ai/session", "http://127.0.0.1:43123@evil.invalid/api/ai/session",
    `blob:${origin}/api/ai/session`, "invalid URL",
  ]) assert.deepEqual(intercept({ url }), {}, url);
  for (const id of [webContentsId + 1, undefined]) {
    assert.deepEqual(intercept({ url: `${origin}/api/ai/session`, webContentsId: id }), {});
  }
});

test("导航边界：同源路径可导航，HTTP/HTTPS 外链可外开，其他协议和伪同源拒绝", () => {
  const origin = "http://127.0.0.1:43123";
  for (const url of [`${origin}/`, `${origin}/index.html#lesson`, `${origin}/?view=demo`]) assert.equal(navigationTarget(url, origin), "app");
  for (const url of ["https://example.com/paper", "http://example.com/", "http://127.0.0.1:43124/", "http://localhost:43123/", "http://127.0.0.1.evil.invalid:43123/"]) {
    assert.equal(navigationTarget(url, origin), "external");
  }
  for (const url of ["javascript:alert(1)", "file:///C:/secret", "data:text/html,hello", `blob:${origin}/id`, "mailto:a@example.com", "app:execute", "about:blank", "broken", `${origin.replace("//", "//user:pass@")}/`]) {
    assert.equal(navigationTarget(url, origin), "deny");
  }
});

test("窗口限制：允许同源导航、跨源子框和重定向不调用 shell，新窗口永不放行", async () => {
  const origin = "http://127.0.0.1:43123", opened = [], navigated = [];
  const contents = new EventEmitter();
  contents.setWindowOpenHandler = handler => { contents.open = handler; };
  contents.loadURL = async url => { navigated.push(url); };
  restrictWindow(contents, origin, async url => { opened.push(url); });
  const navigate = (name, url, isMainFrame = true) => {
    let prevented = false;
    contents.emit(name, { url, isMainFrame, preventDefault() { prevented = true; } });
    return prevented;
  };
  assert.equal(navigate("will-frame-navigate", `${origin}/index.html`), false);
  assert.equal(navigate("will-frame-navigate", "https://example.com/paper"), true);
  assert.deepEqual(opened, ["https://example.com/paper"]);
  assert.equal(navigate("will-frame-navigate", "https://example.com/frame", false), true);
  assert.equal(navigate("will-redirect", "https://example.com/redirect"), true);
  assert.equal(navigate("will-redirect", `${origin}/index.html`), false);
  for (const url of ["javascript:alert(1)", "file:///C:/secret", "data:text/html,hello"]) {
    assert.equal(navigate("will-frame-navigate", url), true);
    assert.deepEqual(contents.open({ url }), { action: "deny" });
  }
  assert.equal(navigate("will-attach-webview", `${origin}/`), true);
  assert.deepEqual(contents.open({ url: `${origin}/?view=demo` }), { action: "deny" });
  assert.deepEqual(contents.open({ url: "http://example.com/" }), { action: "deny" });
  assert.deepEqual(navigated, [`${origin}/?view=demo`]);
  assert.deepEqual(opened, ["https://example.com/paper", "http://example.com/"]);
});

test("隔离预加载：同步特殊协议导航取消，不改变同源或外链的宿主处理", () => {
  let navigate;
  runInNewContext(readFileSync(new URL("../desktop/preload.cjs", import.meta.url), "utf8"), {
    URL, location: { origin: "http://127.0.0.1:43123" },
    navigation: { addEventListener(name, listener) { assert.equal(name, "navigate"); navigate = listener; } },
  });
  for (const [url, blocked, downloadRequest = null] of [
    ["about:blank", true], ["file:///C:/secret", true], ["data:text/html,hello", true],
    ["https://user:pass@example.com/", true], ["http://127.0.0.1:43123/#lesson", false], ["https://example.com/", false],
    ["blob:http://127.0.0.1:43123/report", false, "report.json"],
    ["blob:http://127.0.0.1:43123/page", true], ["blob:https://example.com/report", true, "report.json"],
  ]) {
    let prevented = false;
    navigate({ destination: { url }, downloadRequest, preventDefault() { prevented = true; } });
    assert.equal(prevented, blocked, url);
  }
});

test("权限限制：仅应用同源剪贴板写入可用，远程框、设备与敏感权限拒绝", () => {
  const origin = "http://127.0.0.1:43123";
  const handlers = {};
  restrictPermissions({
    setPermissionCheckHandler(handler) { handlers.check = handler; },
    setPermissionRequestHandler(handler) { handlers.request = handler; },
    setDevicePermissionHandler(handler) { handlers.device = handler; },
  }, origin);
  const app = { getURL: () => `${origin}/` }, remote = { getURL: () => "https://example.com/" };
  assert.equal(handlers.check(app, "clipboard-sanitized-write", origin), true);
  for (const [contents, permission, url] of [
    [app, "clipboard-read", origin], [app, "media", origin], [app, "serial", origin],
    [app, "notifications", origin], [remote, "clipboard-sanitized-write", origin],
    [app, "clipboard-sanitized-write", "https://example.com/"], [null, "clipboard-sanitized-write", origin],
  ]) {
    assert.equal(handlers.check(contents, permission, url), false);
    let granted;
    handlers.request(contents, permission, value => { granted = value; }, { requestingUrl: url });
    assert.equal(granted, false);
  }
  let granted;
  handlers.request(app, "clipboard-sanitized-write", value => { granted = value; }, { requestingUrl: `${origin}/` });
  assert.equal(granted, true); assert.equal(handlers.device({ origin, deviceType: "serial" }), false);
});
