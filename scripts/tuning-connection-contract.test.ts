import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { mountTuningConnection, type AiSession } from "../src/ui/tuning-connection";

const ids = ["tuning-ai-settings", "ai-connection-status", "ai-base-url", "ai-api-key", "ai-model", "ai-clear-key",
  "btn-ai-config-save", "btn-ai-test", "btn-ai-test-cancel", "ai-profile-controls", "ai-model-controls", "ai-storage-status",
  "ai-profile", "ai-profile-name", "ai-models", "ai-model-select", "btn-ai-profile-new", "btn-ai-profile-delete", "btn-ai-config-cancel"] as const;
const fields = ["ai-base-url", "ai-api-key", "ai-model", "ai-clear-key"] as const;
const profileFields = ["ai-profile-name", "ai-models"] as const;
const profileControls = ["ai-profile", ...profileFields, "ai-model-select", "btn-ai-profile-new", "btn-ai-profile-delete", "btn-ai-config-cancel"] as const;
type Id = typeof ids[number];
type Connection = ReturnType<typeof mountTuningConnection>;
const fakeKey = "contract-fixture-not-a-real-key";
const pathname = "/attitude/";

class Element extends EventTarget {
  value = ""; textContent = ""; placeholder = "";
  checked = false; hidden = false; disabled = false; open = false;
  children: Element[] = [];
  focus() {}
  replaceChildren(...children: Element[]) { this.children = children; }
  set innerHTML(_value: string) { assert.fail("服务器文本不得写入 innerHTML"); }
  click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  let settled = false;
  const promise = new Promise<T>((yes, no) => {
    resolve = value => { if (!settled) { settled = true; yes(value); } };
    reject = reason => { if (!settled) { settled = true; no(reason); } };
  });
  return { promise, resolve, reject };
}

function session(overrides: Partial<AiSession> = {}): AiSession {
  return { baseUrl: "https://old.example/v1", model: "old-model", hasKey: true,
    token: "contract-session-1", configured: true, tested: false, revision: 1,
    upstreamHost: "old.example", estimators: ["mahony", "madgwick", "complementary", "eskf"], ...overrides };
}
const nextSession = () => session({ baseUrl: "https://new.example/v1", model: "new-model",
  token: "contract-session-2", revision: 2, upstreamHost: "new.example" });
const profiles = [
  { id: "service-a", name: "服务 A", baseUrl: "https://old.example/v1", model: "old-model", models: ["old-model", "fast-model"], hasKey: true },
  { id: "service-b", name: "服务 B", baseUrl: "https://new.example/v1", model: "new-model", models: ["new-model"], hasKey: false },
];
function profileSession(overrides: Partial<AiSession> = {}): AiSession {
  const value = session({ profiles: structuredClone(profiles), activeProfileId: "service-a", persistence: "encrypted",
    capabilities: { settings: true, test: true, profiles: true }, ...overrides });
  const active = value.profiles!.find(item => item.id === value.activeProfileId);
  return { ...value, baseUrl: active?.baseUrl ?? "", model: active?.model ?? "", hasKey: active?.hasKey ?? false,
    upstreamHost: active ? new URL(active.baseUrl).host : "", configured: Boolean(active) };
}

function harness() {
  const elements = new Map(ids.map(id => [id, new Element()]));
  const get = (id: Id) => elements.get(id)!;
  get("btn-ai-test-cancel").hidden = true;
  const pending: Array<{ reject(reason: unknown): void }> = [];
  const requests: Array<ReturnType<typeof request>> = [];
  const storageWrites: unknown[] = [];
  const confirmations: string[] = [], confirmAnswers: boolean[] = [];
  const storage = { getItem: () => null,
    setItem: (...args: unknown[]) => { storageWrites.push(args); },
    removeItem: (...args: unknown[]) => { storageWrites.push(args); },
    clear: () => { storageWrites.push("clear"); } };
  function request(input: RequestInfo | URL, init: RequestInit = {}) {
    const result = deferred<Response>(); pending.push(result);
    return { url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers),
      body: init.body, signal: init.signal, ...result,
      reply(value: unknown, status = 200, headers?: HeadersInit) {
        result.resolve(new Response(value === undefined ? null : JSON.stringify(value), { status, headers }));
      },
      holdBody(status = 200) {
        const body = deferred<unknown>(); pending.push(body);
        result.resolve({ ok: status >= 200 && status < 300, status, json: () => body.promise } as Response);
        return body;
      },
    };
  }
  // Deliberately do not auto-reject on abort: response/json may already have been queued.
  const replacements = { document: { getElementById: (id: string) => {
    assert.ok(elements.has(id as Id), `未知 DOM 元素 ${id}`); return get(id as Id);
  }, createElement: (tag: string) => { assert.equal(tag, "option"); return new Element(); } },
  window: { confirm: (message: string) => { confirmations.push(message); return confirmAnswers.shift() ?? false; } },
  location: { pathname }, localStorage: storage, sessionStorage: storage,
  fetch: (input: RequestInfo | URL, init?: RequestInit) => {
    const value = request(input, init); requests.push(value); return value.promise;
  } };
  const before = Object.fromEntries(Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const lifetimes: AbortController[] = [];
  function mount() {
    const lifetime = new AbortController(); lifetimes.push(lifetime);
    const state = { locked: false, changed: 0, refreshes: [] as Array<{ busy: boolean; dirty: boolean }> };
    let api: Connection;
    api = mountTuningConnection({ signal: lifetime.signal, locked: () => state.locked,
      changed: () => { state.changed++; }, refresh: () => {
        state.refreshes.push({ busy: api.busy(), dirty: api.dirty() });
        api.refresh(); // Same parent-to-connection refresh cycle as tuning-panel.
      } });
    return { api, lifetime, state };
  }
  const first = mount();
  const input = (id: typeof fields[number] | typeof profileFields[number], value: string | boolean) => {
    if (typeof value === "boolean") get(id).checked = value; else get(id).value = value;
    get(id).dispatchEvent(new Event("input"));
  };
  const select = (id: "ai-profile" | "ai-model-select", value: string) => {
    get(id).value = value; get(id).dispatchEvent(new Event("change"));
  };
  const open = () => { get("tuning-ai-settings").open = true; get("tuning-ai-settings").dispatchEvent(new Event("toggle")); };
  const close = () => { get("tuning-ai-settings").open = false; get("tuning-ai-settings").dispatchEvent(new Event("toggle")); };
  const at = (index: number) => { assert.ok(requests[index], `缺少请求 ${index}`); return requests[index]; };
  const snapshot = () => Object.fromEntries([...elements].map(([id, node]) => [id, {
    value: node.value, textContent: node.textContent, placeholder: node.placeholder,
    checked: node.checked, hidden: node.hidden, disabled: node.disabled,
  }]));
  async function load(value = session()) {
    const start = requests.length; open();
    assert.equal(at(start).method, "HEAD");
    at(start).reply(undefined, 200, { "x-tuning-ai": "1" }); await setImmediate();
    assert.equal(at(start + 1).url, "/api/ai/session");
    at(start + 1).reply(value); await setImmediate();
  }
  return { ...first, get, input, select, open, close, at, requests, storageWrites, confirmations, confirmAnswers, mount, load, snapshot,
    async cleanup() {
      for (const lifetime of lifetimes) lifetime.abort();
      for (const value of pending) value.reject(new DOMException("测试清理", "AbortError"));
      await setImmediate();
      for (const [key, descriptor] of Object.entries(before)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
      }
    } };
}

type Harness = ReturnType<typeof harness>;
function contract(name: string, body: (h: Harness) => Promise<void>) {
  test(name, { timeout: 5000, concurrency: false }, async () => {
    const h = harness();
    try { await body(h); }
    finally { await h.cleanup(); }
  });
}
function assertPost(request: Harness["requests"][number], action: "config" | "test" | "profiles", body: unknown, token = session().token) {
  assert.equal(request.url, `/api/ai/${action}`);
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("content-type"), "application/json");
  assert.equal(request.headers.get("x-tuning-session"), token);
  assert.deepEqual(JSON.parse(String(request.body)), body);
  assert.ok(request.signal instanceof AbortSignal);
}
function assertBusy(h: Harness, busy: boolean) {
  assert.equal(h.api.busy(), busy);
  assert.equal(h.state.refreshes[h.state.refreshes.length - 1]?.busy, busy, "父面板必须收到相同 busy 状态");
  if (busy) for (const id of [...fields, ...profileControls, "btn-ai-config-save", "btn-ai-test"] as const) {
    assert.equal(h.get(id).disabled, true, `${id} 在请求期间须禁用`);
  }
}

contract("旧 session 隐藏多服务控件，伪造新控件事件仍不改变单配置路径", async h => {
  await h.load();
  for (const id of ["ai-profile-controls", "ai-model-controls", "ai-storage-status"] as const) assert.equal(h.get(id).hidden, true);
  for (const id of profileControls) assert.equal(h.get(id).disabled, true);
  h.input("ai-profile-name", "伪造名称"); h.input("ai-models", "伪造模型");
  h.select("ai-profile", "service-b"); h.select("ai-model-select", "fast-model");
  for (const id of ["btn-ai-profile-new", "btn-ai-profile-delete", "btn-ai-config-cancel"] as const) h.get(id).dispatchEvent(new Event("click"));
  assert.equal(h.requests.length, 2); assert.equal(h.state.changed, 0); assert.equal(h.api.dirty(), false);
  assert.deepEqual(h.confirmations, []);
});

contract("命名服务回读只填非敏感字段，模型下拉不自动请求", async h => {
  await h.load(profileSession());
  assert.equal(h.get("ai-profile-controls").hidden, false); assert.equal(h.get("ai-model-controls").hidden, false);
  assert.deepEqual(h.get("ai-profile").children.map(item => [item.value, item.textContent]), profiles.map(item => [item.id, item.name]));
  assert.equal(h.get("ai-profile").value, "service-a"); assert.equal(h.get("ai-profile-name").value, "服务 A");
  assert.equal(h.get("ai-models").value, "old-model\nfast-model"); assert.equal(h.get("ai-model-select").value, "old-model");
  assert.deepEqual(h.get("ai-model-select").children.map(item => item.value), ["", "old-model", "fast-model"]);
  assert.equal(h.get("ai-api-key").value, ""); assert.equal(h.requests.length, 2);
  assert.equal(h.get("btn-ai-profile-new").disabled, false); assert.equal(h.get("btn-ai-profile-delete").disabled, false);
  assert.deepEqual(h.storageWrites, []);
});

for (const [persistence, expected] of [
  ["encrypted", /本机加密保存.*重启后保留/], ["session", /仅本次运行/], ["unavailable", /本机加密保存不可用.*磁盘不可写/],
] as const) contract(`持久化 ${persistence} 由 session 决定且错误保留为纯文本`, async h => {
  const unsafe = '<img src=x onerror="bad()">磁盘不可写';
  await h.load(profileSession({ persistence, storageError: unsafe }));
  assert.equal(h.get("ai-storage-status").hidden, false); assert.match(h.get("ai-storage-status").textContent, expected);
  assert.doesNotMatch(h.get("ai-storage-status").textContent, /重启.*清空/);
  if (persistence === "unavailable") assert.ok(h.get("ai-storage-status").textContent.includes(unsafe));
  else assert.ok(!h.get("ai-storage-status").textContent.includes(unsafe));
});

contract("服务器提供的服务名、模型和失败提示只写 textContent", async h => {
  const unsafe = '<script>bad()</script>';
  await h.load(profileSession({ profiles: [{ ...profiles[0], name: unsafe, model: unsafe, models: [unsafe] }] }));
  assert.equal(h.get("ai-profile").children[0].textContent, unsafe);
  assert.equal(h.get("ai-model-select").children[1].textContent, unsafe);
  assert.ok(h.get("ai-connection-status").textContent.includes(unsafe));
  h.get("btn-ai-config-save").click(); h.at(2).reply({ message: unsafe }, 400); await setImmediate();
  assert.equal(h.get("ai-connection-status").textContent, unsafe);
});

contract("新建为空草稿、取消恢复原服务；新建保存不继承原服务 Key", async h => {
  await h.load(profileSession());
  h.get("btn-ai-profile-new").click();
  for (const id of ["ai-profile-name", "ai-base-url", "ai-api-key", "ai-model", "ai-models"] as const) assert.equal(h.get(id).value, "");
  assert.equal(h.get("ai-clear-key").checked, false); assert.doesNotMatch(h.get("ai-api-key").placeholder, /保留已存/);
  assert.equal(h.get("ai-profile").value, ""); assert.equal(h.api.dirty(), true); assert.equal(h.get("btn-ai-config-save").disabled, true);
  assert.equal(h.get("btn-ai-config-cancel").hidden, false); assert.equal(h.requests.length, 2);
  h.input("ai-api-key", fakeKey); h.get("btn-ai-config-cancel").click();
  assert.equal(h.get("ai-profile").value, "service-a"); assert.equal(h.get("ai-api-key").value, "");
  assert.equal(h.get("ai-base-url").value, profiles[0].baseUrl); assert.equal(h.api.dirty(), false);
  h.get("btn-ai-profile-new").click();
  h.input("ai-profile-name", "  新服务  "); h.input("ai-base-url", " https://third.example/v1 "); h.input("ai-model", "third-model");
  h.get("btn-ai-config-save").click();
  assertPost(h.at(2), "config", { profileId: null, name: "新服务", baseUrl: "https://third.example/v1", model: "third-model", models: [] });
  const created = { id: "service-c", name: "新服务", baseUrl: "https://third.example/v1", model: "third-model", models: [], hasKey: false };
  h.at(2).reply(profileSession({ profiles: [...profiles, created], activeProfileId: created.id, token: "created-token", revision: 2 })); await setImmediate();
  assert.equal(h.get("ai-profile").value, created.id); assert.equal(h.api.dirty(), false);
  assert.equal(h.get("ai-api-key").value, ""); assert.deepEqual(h.storageWrites, []); assert.equal(h.requests.length, 3);
});

contract("改名保存更新原 profileId、省略 Key 并使用轮换 token 显式测试", async h => {
  await h.load(profileSession({ tested: true }));
  h.input("ai-profile-name", "改名后"); h.get("btn-ai-config-save").click();
  assertPost(h.at(2), "config", { profileId: "service-a", name: "改名后", baseUrl: profiles[0].baseUrl,
    model: profiles[0].model, models: profiles[0].models });
  h.at(2).reply(profileSession({ profiles: [{ ...profiles[0], name: "改名后" }, profiles[1]], token: "rename-token", revision: 2 })); await setImmediate();
  assert.equal(h.get("ai-profile").value, "service-a"); assert.equal(h.get("ai-profile").children[0].textContent, "改名后");
  assert.equal(h.api.dirty(), false); assert.equal(h.state.changed, 2);
  assert.match(h.get("ai-connection-status").textContent, /未测试/); assert.equal(h.requests.length, 3);
  h.get("btn-ai-test").click(); assertPost(h.at(3), "test", {}, "rename-token");
  h.at(3).reply({ ok: true, model: profiles[0].model, upstreamHost: "old.example", revision: 2 }); await setImmediate();
});

contract("模型下拉同步手填且仅编辑草稿；列表去空行去重，允许列表外手填", async h => {
  await h.load(profileSession({ tested: true }));
  h.select("ai-model-select", "fast-model");
  assert.equal(h.get("ai-model").value, "fast-model"); assert.equal(h.api.dirty(), true); assert.equal(h.state.changed, 1);
  assert.equal(h.get("btn-ai-test").disabled, true); assert.equal(h.requests.length, 2);
  h.input("ai-models", " fast-model \r\n\nother-model\nfast-model\n");
  assert.deepEqual(h.get("ai-model-select").children.map(item => item.value), ["", "fast-model", "other-model"]);
  h.input("ai-model", "manual-model"); assert.equal(h.get("ai-model-select").value, "");
  h.get("btn-ai-config-save").click();
  assertPost(h.at(2), "config", { profileId: "service-a", name: "服务 A", baseUrl: profiles[0].baseUrl,
    model: "manual-model", models: ["fast-model", "other-model"] });
  h.at(2).reply(profileSession({ profiles: [{ ...profiles[0], model: "manual-model", models: ["fast-model", "other-model"] }, profiles[1]],
    token: "model-token", revision: 2 })); await setImmediate();
  assert.equal(h.requests.length, 3); assert.equal(h.get("ai-model-select").value, "");
});

contract("未保存草稿禁用服务切换、新建和删除，取消编辑后恢复", async h => {
  await h.load(profileSession()); h.input("ai-profile-name", "未保存名称"); h.input("ai-api-key", fakeKey);
  assert.match(h.get("ai-connection-status").textContent, /切换服务前请保存或取消编辑/);
  for (const id of ["ai-profile", "btn-ai-profile-new", "btn-ai-profile-delete"] as const) assert.equal(h.get(id).disabled, true);
  h.select("ai-profile", "service-b");
  h.get("btn-ai-profile-new").dispatchEvent(new Event("click")); h.get("btn-ai-profile-delete").dispatchEvent(new Event("click"));
  assert.equal(h.get("ai-profile").value, "service-a"); assert.equal(h.get("ai-profile-name").value, "未保存名称");
  assert.equal(h.requests.length, 2); assert.deepEqual(h.confirmations, []);
  h.get("btn-ai-config-cancel").click();
  assert.equal(h.get("ai-profile-name").value, "服务 A"); assert.equal(h.get("ai-api-key").value, ""); assert.equal(h.api.dirty(), false);
  assert.equal(h.get("ai-profile").disabled, false); assert.equal(h.get("btn-ai-config-cancel").hidden, true);
});

contract("切换携带 token、回读目标自己的 Key 状态并通知 changed；后续更新只指定目标", async h => {
  await h.load(profileSession({ tested: true })); h.select("ai-profile", "service-b"); assertBusy(h, true);
  assertPost(h.at(2), "profiles", { action: "select", id: "service-b" });
  h.at(2).reply(profileSession({ activeProfileId: "service-b", token: "selected-token", revision: 2 })); await setImmediate();
  assert.equal(h.state.changed, 1); assert.equal(h.get("ai-profile").value, "service-b");
  assert.equal(h.get("ai-base-url").value, profiles[1].baseUrl); assert.equal(h.get("ai-models").value, "new-model");
  assert.equal(h.get("ai-api-key").value, ""); assert.doesNotMatch(h.get("ai-api-key").placeholder, /保留已存/);
  assert.match(h.get("ai-connection-status").textContent, /未测试/); assert.equal(h.requests.length, 3);
  h.input("ai-model", "b-new-model"); h.get("btn-ai-config-save").click();
  assertPost(h.at(3), "config", { profileId: "service-b", name: "服务 B", baseUrl: profiles[1].baseUrl,
    model: "b-new-model", models: profiles[1].models }, "selected-token");
  h.at(3).reply(profileSession({ profiles: [profiles[0], { ...profiles[1], model: "b-new-model" }],
    activeProfileId: "service-b", token: "saved-b-token", revision: 3 })); await setImmediate();
  assert.equal(h.state.changed, 3); assert.equal(h.requests.length, 4); assert.deepEqual(h.storageWrites, []);
});

contract("删除明确确认一次；取消不发请求，删空后可直接新增", async h => {
  await h.load(profileSession({ profiles: [profiles[0]] }));
  h.get("btn-ai-profile-delete").click(); assert.equal(h.requests.length, 2); assert.equal(h.confirmations.length, 1);
  assert.match(h.confirmations[0], /删除服务“服务 A”.*已存 Key.*无法撤销/);
  h.confirmAnswers.push(true); h.get("btn-ai-profile-delete").click();
  assert.equal(h.confirmations.length, 2); assertPost(h.at(2), "profiles", { action: "delete", id: "service-a" }); assertBusy(h, true);
  h.at(2).reply(profileSession({ profiles: [], activeProfileId: null, token: "empty-token", revision: 2 })); await setImmediate();
  assert.equal(h.state.changed, 1); assert.equal(h.get("ai-profile").value, ""); assert.equal(h.get("btn-ai-profile-delete").disabled, true);
  assert.equal(h.get("btn-ai-profile-new").disabled, false); assert.equal(h.get("ai-profile-name").value, "");
  assert.equal(h.get("ai-base-url").value, ""); assert.equal(h.get("btn-ai-test").disabled, true);
  h.input("ai-profile-name", "第一组"); h.input("ai-base-url", profiles[1].baseUrl); h.input("ai-model", profiles[1].model);
  h.get("btn-ai-config-save").click();
  assertPost(h.at(3), "config", { profileId: null, name: "第一组", baseUrl: profiles[1].baseUrl, model: profiles[1].model, models: [] }, "empty-token");
  h.at(3).reply(profileSession({ profiles: [{ ...profiles[1], name: "第一组" }], activeProfileId: "service-b", revision: 3 })); await setImmediate();
});

contract("重名或持久化错误保留草稿且不自动重试，可取消编辑", async h => {
  await h.load(profileSession()); h.input("ai-profile-name", "服务 B"); h.input("ai-api-key", fakeKey);
  h.get("btn-ai-config-save").click();
  h.at(2).reply({ error: "config", message: "服务名称已存在，请使用其他名称。" }, 400); await setImmediate();
  assert.equal(h.api.dirty(), true); assert.equal(h.get("ai-api-key").value, fakeKey); assert.match(h.get("ai-connection-status").textContent, /名称已存在/);
  assert.equal(h.get("ai-profile").disabled, true); assert.equal(h.requests.length, 3);
  h.input("ai-profile-name", "新的名称"); h.get("btn-ai-config-save").click();
  h.at(3).reply({ error: "storage", message: "本机加密配置写入失败。" }, 503); await setImmediate();
  assert.equal(h.api.dirty(), true); assert.match(h.get("ai-connection-status").textContent, /写入失败/); assert.equal(h.requests.length, 4);
  h.get("btn-ai-config-cancel").click(); assert.equal(h.get("ai-api-key").value, ""); assert.equal(h.get("ai-profile-name").value, "服务 A");
});

for (const action of ["select", "delete"] as const) contract(`${action} 失败保留原服务，成功前禁止并行 mutation`, async h => {
  await h.load(profileSession());
  if (action === "select") h.select("ai-profile", "service-b");
  else { h.confirmAnswers.push(true); h.get("btn-ai-profile-delete").click(); }
  assertBusy(h, true);
  const changed = h.state.changed, confirmed = h.confirmations.length;
  for (const id of [...fields, ...profileFields]) h.get(id).dispatchEvent(new Event("input"));
  h.select("ai-profile", "service-b"); h.select("ai-model-select", "fast-model");
  for (const id of ["btn-ai-profile-new", "btn-ai-profile-delete", "btn-ai-config-cancel", "btn-ai-config-save", "btn-ai-test"] as const) h.get(id).dispatchEvent(new Event("click"));
  assert.equal(h.state.changed, changed); assert.equal(h.requests.length, 3); assert.equal(h.confirmations.length, confirmed);
  h.at(2).reply({ error: "profile", message: "服务已被其他页面移除，请重新展开设置。" }, 404); await setImmediate();
  assert.equal(h.get("ai-profile").value, "service-a"); assert.equal(h.get("ai-profile-name").value, "服务 A");
  assert.equal(h.requests.length, 3); assertBusy(h, false); assert.equal(h.api.dirty(), false);
});

for (const pending of [false, true]) contract(`${pending ? "等待补读" : "父面板锁定"} 禁用所有配置控件，伪造事件无副作用`, async h => {
  await h.load(profileSession()); h.state.locked = true;
  if (pending) h.open();
  h.api.refresh();
  for (const id of [...fields, ...profileControls, "btn-ai-config-save", "btn-ai-test"] as const) assert.equal(h.get(id).disabled, true);
  if (pending) h.state.locked = false; // 尚未 refresh 补读，pending 自身仍必须阻止操作。
  for (const id of [...fields, ...profileFields]) h.get(id).dispatchEvent(new Event("input"));
  h.select("ai-profile", "service-b"); h.select("ai-model-select", "fast-model");
  for (const id of ["btn-ai-profile-new", "btn-ai-profile-delete", "btn-ai-config-cancel", "btn-ai-config-save", "btn-ai-test"] as const) h.get(id).dispatchEvent(new Event("click"));
  assert.equal(h.requests.length, 2); assert.equal(h.state.changed, 0); assert.equal(h.api.dirty(), false); assert.deepEqual(h.confirmations, []);
  h.state.locked = false; h.api.refresh();
  if (pending) { assert.equal(h.requests.length, 3); h.at(2).reply(profileSession()); await setImmediate(); }
  else assert.equal(h.requests.length, 2);
});

contract("20 组/20 模型和名称、模型长度限制阻止无效保存，不截断模型 ID", async h => {
  const many = Array.from({ length: 20 }, (_, index) => ({ ...profiles[0], id: `id-${index}`, name: `服务 ${index}` }));
  await h.load(profileSession({ profiles: many, activeProfileId: "id-0" }));
  assert.equal(h.get("btn-ai-profile-new").disabled, true); h.get("btn-ai-profile-new").dispatchEvent(new Event("click"));
  assert.equal(h.api.dirty(), false);
  h.input("ai-models", Array.from({ length: 21 }, (_, index) => `model-${index}`).join("\n"));
  assert.equal(h.get("btn-ai-config-save").disabled, true); assert.match(h.get("ai-connection-status").textContent, /最多 20 个/);
  h.get("btn-ai-config-save").dispatchEvent(new Event("click")); assert.equal(h.requests.length, 2);
  h.input("ai-models", "x".repeat(201)); assert.equal(h.get("btn-ai-config-save").disabled, true);
  h.input("ai-models", "x".repeat(200)); assert.equal(h.get("btn-ai-config-save").disabled, false);
  h.input("ai-profile-name", "n".repeat(81)); assert.equal(h.get("btn-ai-config-save").disabled, true);
  h.input("ai-profile-name", "n".repeat(80)); assert.equal(h.get("btn-ai-config-save").disabled, false);
  h.input("ai-model", "m".repeat(201)); assert.equal(h.get("btn-ai-config-save").disabled, true);
  h.input("ai-model", "m".repeat(200)); assert.equal(h.get("btn-ai-config-save").disabled, false);
  assert.equal(h.requests.length, 2);
});

contract("配置过期回读切换活动服务时，原草稿仍更新自己的 profileId 和 Key", async h => {
  await h.load(profileSession()); h.input("ai-model", "draft-a-model"); h.input("ai-api-key", fakeKey);
  h.get("btn-ai-config-save").click();
  h.at(2).reply({ error: "session", message: "配置已变化，请确认后重试。" }, 409); await setImmediate();
  h.at(3).reply(profileSession({ activeProfileId: "service-b", token: "remote-b-token", revision: 2 })); await setImmediate();
  assert.equal(h.get("ai-profile").value, "service-a"); assert.equal(h.get("ai-model").value, "draft-a-model");
  assert.equal(h.get("ai-profile-name").value, "服务 A"); assert.equal(h.get("ai-api-key").value, fakeKey);
  assert.equal(h.api.dirty(), true); assert.equal(h.requests.length, 4);
  h.get("btn-ai-config-save").click();
  assertPost(h.at(4), "config", { profileId: "service-a", name: "服务 A", baseUrl: profiles[0].baseUrl,
    model: "draft-a-model", models: profiles[0].models, apiKey: fakeKey }, "remote-b-token");
  h.at(4).reply(profileSession({ profiles: [{ ...profiles[0], model: "draft-a-model" }, profiles[1]], token: "saved-a-token", revision: 3 })); await setImmediate();
  assert.equal(h.get("ai-api-key").value, ""); assert.equal(h.get("ai-profile").value, "service-a");
});

for (const action of ["select", "delete"] as const) contract(`dispose 后迟到 ${action} 不修改新实例或回调`, async h => {
  await h.load(profileSession());
  if (action === "select") h.select("ai-profile", "service-b");
  else { h.confirmAnswers.push(true); h.get("btn-ai-profile-delete").click(); }
  const late = h.at(2).holdBody(); await setImmediate(); h.lifetime.abort(); assert.equal(h.at(2).signal?.aborted, true);
  const current = h.mount(); await h.load(profileSession());
  const before = h.snapshot(), changes = h.state.changed, currentChanges = current.state.changed;
  late.resolve(profileSession({ profiles: [], activeProfileId: null, token: "late-token", revision: 2 })); await setImmediate();
  assert.deepEqual(h.snapshot(), before); assert.equal(h.state.changed, changes); assert.equal(current.state.changed, currentChanges);
});

contract("挂载不发请求；无代理标记的静态 HEAD 只展示本机入口", async h => {
  assert.equal(h.requests.length, 0);
  h.open(); assertBusy(h, true);
  const probe = h.at(0);
  assert.equal(probe.url, pathname); assert.equal(probe.method, "HEAD");
  assert.equal(probe.body, undefined);
  probe.reply(undefined); await setImmediate();
  assert.equal(h.requests.length, 1, "静态站点不能请求 /api/ai/* 或上游");
  assert.match(h.get("ai-connection-status").textContent, /npm run tuning:serve/);
  assert.match(h.get("ai-connection-status").textContent, /重新打开桌面程序/);
  for (const id of [...fields, "btn-ai-config-save", "btn-ai-test"] as const) assert.equal(h.get(id).disabled, true);
  assertBusy(h, false);
});

contract("首次展开仅 HEAD + GET session；配置回读不触发上游或回填 Key", async h => {
  await h.load();
  assert.deepEqual(h.requests.map(r => [r.method, r.url]), [["HEAD", pathname], ["GET", "/api/ai/session"]]);
  assert.ok(h.requests.every(r => r.body === undefined));
  assert.equal(h.get("ai-base-url").value, session().baseUrl);
  assert.equal(h.get("ai-model").value, session().model);
  assert.equal(h.get("ai-api-key").value, "");
  assert.match(h.get("ai-api-key").placeholder, /留空保留/);
  assert.match(h.get("ai-connection-status").textContent, /已配置，未测试/);
  assert.equal(h.get("btn-ai-test").disabled, false);
  assert.equal(h.api.dirty(), false); assert.equal(h.state.changed, 0);
  assert.deepEqual(h.storageWrites, []); assertBusy(h, false);
  h.close(); h.open();
  assert.equal(h.at(2).method, "GET", "同一代理已确认后只重读会话");
  h.at(2).reply(session()); await setImmediate();
  assert.equal(h.requests.length, 3); assert.equal(h.state.changed, 0, "相同会话回读不能撤销确认");
});

for (const field of ["token", "revision"] as const) {
  for (const direct of [false, true]) contract(`${direct ? "直接 readSession" : "重新展开"} 回读仅 ${field} 变化也通知父面板一次`, async h => {
    await h.load();
    const value = session({ [field]: nextSession()[field] });
    const reading = direct ? h.api.readSession(new AbortController().signal) : (h.close(), h.open());
    h.at(2).reply(value); await reading; await setImmediate();
    assert.equal(h.state.changed, 1);
    assert.equal(h.api.dirty(), false);
    const same = h.api.readSession(new AbortController().signal);
    h.at(3).reply({ ...value, tested: true }); await same;
    assert.equal(h.state.changed, 1, "身份未变的回读/测试状态变化不重复通知");
    h.get("btn-ai-test").click();
    assertPost(h.at(4), "test", {}, value.token);
    h.at(4).reply({ ok: true, model: value.model, upstreamHost: value.upstreamHost }); await setImmediate();
    assert.equal(h.state.changed, 1);
  });
}

contract("尚未配置也能填三字段；保存使测试结论失效、旋转会话且清空 Key", async h => {
  await h.load(session({ configured: false, hasKey: false, baseUrl: "", model: "" }));
  assert.equal(h.get("btn-ai-test").disabled, true);
  assert.equal(h.get("btn-ai-config-save").disabled, true);
  h.input("ai-base-url", "  https://new.example/v1  ");
  h.input("ai-model", "  new-model  "); h.input("ai-api-key", fakeKey);
  assert.equal(h.requests.length, 2, "输入不能保存或触发模型请求");
  assert.equal(h.api.dirty(), true); assert.equal(h.state.changed, 3);
  h.get("btn-ai-config-save").click(); assertBusy(h, true);
  assertPost(h.at(2), "config", { baseUrl: nextSession().baseUrl, model: "new-model", apiKey: fakeKey });
  h.at(2).reply(nextSession()); await setImmediate();
  assert.equal(h.get("ai-api-key").value, ""); assert.equal(h.get("ai-clear-key").checked, false);
  assert.equal(h.get("ai-base-url").value, nextSession().baseUrl);
  assert.equal(h.get("ai-model").value, "new-model");
  assert.match(h.get("ai-connection-status").textContent, /已配置，未测试/);
  assert.equal(h.api.dirty(), false); assert.equal(h.state.changed, 4);
  assert.deepEqual(h.storageWrites, []);
  assert.equal(JSON.stringify(h.snapshot()).includes(fakeKey), false, "Key 不能留在输入框、提示或状态中");
  assert.equal(h.requests.length, 3, "保存配置不隐式测试或发送实验数据");
  h.get("btn-ai-test").click();
  assertPost(h.at(3), "test", {}, nextSession().token);
  h.at(3).reply({ ok: true, model: "new-model", upstreamHost: "new.example" }); await setImmediate();
  assert.match(h.get("ai-connection-status").textContent, /测试通过/); assertBusy(h, false);
});

contract("Key 留空时省略 apiKey 保留已有密钥；不通过空串隐式清除", async h => {
  await h.load(); h.input("ai-model", "new-model");
  h.get("btn-ai-config-save").click();
  assertPost(h.at(2), "config", { baseUrl: session().baseUrl, model: "new-model" });
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(String(h.at(2).body)), "apiKey"), false);
  h.at(2).reply(session({ model: "new-model", revision: 2 })); await setImmediate();
  assert.equal(h.get("ai-api-key").value, "");
  assert.match(h.get("ai-api-key").placeholder, /留空保留/);
  assert.deepEqual(h.storageWrites, []);
});

contract("勾选清除以 apiKey 空串覆盖已输入内容；成功后清除选择并允许无 Key 测试", async h => {
  await h.load(); h.input("ai-api-key", fakeKey); h.input("ai-clear-key", true);
  assert.equal(h.get("ai-api-key").disabled, true);
  h.get("btn-ai-config-save").click();
  assertPost(h.at(2), "config", { baseUrl: session().baseUrl, model: session().model, apiKey: "" });
  h.at(2).reply(session({ hasKey: false, revision: 2 })); await setImmediate();
  assert.equal(h.get("ai-api-key").value, ""); assert.equal(h.get("ai-clear-key").checked, false);
  assert.equal(h.get("ai-api-key").disabled, false);
  assert.match(h.get("ai-api-key").placeholder, /无需鉴权可留空/);
  assert.equal(h.get("btn-ai-test").disabled, false, "无 Key 的兼容本机服务仍可显式测试");
  assert.deepEqual(h.storageWrites, []);
});

for (const id of fields) contract(`${id} 变更后 dirty 阻止测试且通知父面板撤销旧确认`, async h => {
  await h.load(session({ tested: true }));
  h.input(id, id === "ai-clear-key" ? true : "changed-value");
  assert.equal(h.api.dirty(), true); assert.equal(h.state.changed, 1);
  assert.equal(h.state.refreshes[h.state.refreshes.length - 1]?.dirty, true);
  assert.equal(h.get("btn-ai-test").disabled, true);
  assert.match(h.get("ai-connection-status").textContent, /请保存后测试/);
  h.get("btn-ai-test").dispatchEvent(new Event("click")); await setImmediate();
  assert.equal(h.requests.length, 2, "即使派发 click 也不能用未保存配置测试");
});

contract("关闭设置或 dispose 清空未提交 Key；不会自动保存或写浏览器存储", async h => {
  await h.load(); h.input("ai-api-key", fakeKey); h.close();
  assert.equal(h.get("ai-api-key").value, "");
  h.open(); h.at(2).reply(session()); await setImmediate();
  h.input("ai-api-key", fakeKey); h.lifetime.abort();
  assert.equal(h.get("ai-api-key").value, "");
  h.get("btn-ai-config-save").dispatchEvent(new Event("click"));
  h.get("btn-ai-test").dispatchEvent(new Event("click")); h.open(); await setImmediate();
  assert.equal(h.requests.length, 3, "dispose 必须移除事件监听器");
  assert.deepEqual(h.storageWrites, []);
});

contract("关闭后重开保留地址/模型草稿、清除未提交 Key；旧 tested 不能覆盖 dirty 提示", async h => {
  await h.load(session({ tested: true }));
  h.input("ai-base-url", nextSession().baseUrl); h.input("ai-model", "new-model");
  h.input("ai-api-key", fakeKey); h.close();
  assert.equal(h.get("ai-api-key").value, "");
  h.open(); h.at(2).reply(session({ tested: true })); await setImmediate();
  assert.equal(h.get("ai-base-url").value, nextSession().baseUrl);
  assert.equal(h.get("ai-model").value, "new-model"); assert.equal(h.api.dirty(), true);
  assert.match(h.get("ai-connection-status").textContent, /请保存后测试/);
  assert.doesNotMatch(h.get("ai-connection-status").textContent, /测试通过/);
  assert.equal(h.get("btn-ai-test").disabled, true);
  h.get("btn-ai-config-save").click();
  assertPost(h.at(3), "config", { baseUrl: nextSession().baseUrl, model: "new-model" });
  h.at(3).reply(nextSession()); await setImmediate();
  assert.equal(h.api.dirty(), false); assert.deepEqual(h.storageWrites, []);
});

contract("保存失败保留草稿与 dirty；可修正后再次保存，不误报测试通过", async h => {
  await h.load(session({ tested: true })); h.input("ai-model", "invalid-model");
  h.get("btn-ai-config-save").click();
  h.at(2).reply({ error: "config", message: "模型名称不合法，请修改后重试。" }, 400); await setImmediate();
  assert.equal(h.api.dirty(), true); assert.equal(h.get("ai-model").value, "invalid-model");
  assert.match(h.get("ai-connection-status").textContent, /模型名称不合法/);
  assert.equal(h.get("btn-ai-test").disabled, true); assertBusy(h, false);
  h.input("ai-model", "new-model"); h.get("btn-ai-config-save").click();
  h.at(3).reply(nextSession()); await setImmediate();
  assert.equal(h.api.dirty(), false); assert.equal(h.get("btn-ai-test").disabled, false);
  assert.match(h.get("ai-connection-status").textContent, /已配置，未测试/);
});

for (const [status, error, message] of [
  [401, "auth", "鉴权失败，请检查 API Key。"], [403, "auth", "服务拒绝访问，请检查权限。"],
  [404, "model", "模型不可用，请更换模型。"], [429, "rate_limit", "请求限流，请稍后重试。"],
  [504, "timeout", "连接超时，可显式重新测试。"], [502, "upstream", "上游故障，请稍后重试。"],
  [422, "protocol", "响应结构不兼容，请检查兼容接口。"],
] as const) contract(`显式测试仅 POST {}；${status}/${error} 失败后可再次测试`, async h => {
  await h.load(session({ tested: true }));
  h.get("btn-ai-test").click(); assertBusy(h, true);
  assert.equal(h.get("btn-ai-test-cancel").hidden, false);
  assertPost(h.at(2), "test", {});
  h.at(2).reply({ error, message }, status); await setImmediate();
  assert.equal(h.get("ai-connection-status").textContent, message);
  assert.equal(h.get("btn-ai-test").disabled, false);
  assert.equal(h.get("btn-ai-test-cancel").hidden, true);
  assert.equal(h.state.changed, 0); assert.equal(h.requests.length, 3, "失败不能自动重试");
  assertBusy(h, false);
  h.get("btn-ai-test").click(); assertPost(h.at(3), "test", {});
  h.at(3).reply({ ok: true, model: session().model, upstreamHost: session().upstreamHost }); await setImmediate();
  assert.match(h.get("ai-connection-status").textContent, /测试通过/);
  assert.match(h.get("ai-connection-status").textContent, /仍须本地复算/);
  assert.equal(h.requests.length, 4); assertBusy(h, false);
});

contract("网络失败结束 busy 并允许显式重试，不自动发出新请求", async h => {
  await h.load(); h.get("btn-ai-test").click();
  h.at(2).reject(new TypeError("本机代理连接中断")); await setImmediate();
  assert.match(h.get("ai-connection-status").textContent, /本机代理连接中断/);
  assert.equal(h.get("btn-ai-test").disabled, false); assertBusy(h, false);
  assert.equal(h.requests.length, 3);
  h.get("btn-ai-test").click(); assertPost(h.at(3), "test", {});
  h.at(3).reply({ ok: true, model: session().model, upstreamHost: session().upstreamHost }); await setImmediate();
  assertBusy(h, false);
});

for (const action of ["config", "test"] as const) contract(`${action} 会话过期只刷新配置；显式重试使用新 token`, async h => {
  await h.load();
  if (action === "config") h.input("ai-model", "draft-model");
  const button = action === "config" ? "btn-ai-config-save" : "btn-ai-test";
  h.get(button).click();
  h.at(2).reply({ error: "session", message: "配置已在其他页面更改，请确认后重试。" }, 409);
  await setImmediate();
  assert.equal(h.at(3).url, "/api/ai/session"); assert.equal(h.at(3).method, "GET");
  h.at(3).reply(nextSession()); await setImmediate();
  assert.equal(h.state.changed, action === "config" ? 2 : 1, "过期会话回读也须通知父面板");
  assert.equal(h.requests.length, 4, "刷新 token 不能自动重发配置或上游测试");
  assert.match(h.get("ai-connection-status").textContent, /请确认后重试/); assertBusy(h, false);
  if (action === "config") {
    assert.equal(h.api.dirty(), true); assert.equal(h.get("ai-model").value, "draft-model");
  }
  h.get(button).click();
  assertPost(h.at(4), action, action === "test" ? {} : { baseUrl: session().baseUrl, model: "draft-model" }, nextSession().token);
  h.at(4).reply(action === "test" ? { ok: true, model: "new-model", upstreamHost: "new.example" } : nextSession());
  await setImmediate(); assertBusy(h, false);
});

contract("测试响应不是 JSON 时释放 busy，允许再次显式请求", async h => {
  await h.load(); h.get("btn-ai-test").click();
  h.at(2).resolve(new Response("not-json", { status: 502 })); await setImmediate();
  assert.equal(h.get("btn-ai-test").disabled, false); assertBusy(h, false);
  assert.doesNotMatch(h.get("ai-connection-status").textContent, /正在测试|测试通过/);
  assert.equal(h.requests.length, 3);
  h.get("btn-ai-test").click(); assertPost(h.at(3), "test", {});
  h.at(3).reply({ ok: true, model: session().model, upstreamHost: session().upstreamHost }); await setImmediate();
  assertBusy(h, false);
});

for (const loaded of [false, true]) contract(`${loaded ? "已读过配置" : "首次展开"} 被父面板锁定阻止后，解锁 refresh 只补读一次`, async h => {
  if (loaded) await h.load();
  const start = h.requests.length;
  h.state.locked = true; h.api.refresh(); h.open(); h.api.refresh();
  assert.equal(h.requests.length, start);
  h.state.locked = false; h.api.refresh();
  assert.equal(h.requests.length, start + 1); assertBusy(h, true);
  for (let i = 0; i < 3; i++) h.api.refresh();
  assert.equal(h.requests.length, start + 1, "父子 refresh 重入不得重复补读");
  if (!loaded) {
    assert.equal(h.at(start).method, "HEAD");
    h.at(start).reply(undefined, 200, { "x-tuning-ai": "1" }); await setImmediate();
  }
  const reading = h.at(loaded ? start : start + 1);
  assert.equal(reading.url, "/api/ai/session"); reading.reply(session()); await setImmediate();
  assertBusy(h, false);
  for (const id of [...fields, "btn-ai-config-save", "btn-ai-test"] as const) assert.equal(h.get(id).disabled, false);
  for (let i = 0; i < 3; i++) h.api.refresh();
  assert.equal(h.requests.length, start + (loaded ? 1 : 2));
});

contract("锁定期间没有展开请求时，refresh 不能自行读取", async h => {
  h.state.locked = true; h.api.refresh();
  h.get("tuning-ai-settings").open = true; // 无 toggle，不存在被阻止的读取。
  h.state.locked = false; h.api.refresh(); h.api.refresh();
  assert.equal(h.requests.length, 0);
});

for (const dispose of [false, true]) contract(`${dispose ? "dispose" : "关闭设置"} 取消被阻止的展开读取，解锁不能补发`, async h => {
  h.state.locked = true; h.open();
  if (dispose) h.lifetime.abort(); else h.close();
  h.state.locked = false; h.api.refresh(); h.api.refresh(); await setImmediate();
  assert.equal(h.requests.length, 0);
  if (dispose) h.mount();
  await h.load();
  assert.equal(h.requests.length, 2, "下一次显式展开仍能正常读取");
});

for (const failure of ["static", "network", "session"] as const) contract(`补读 ${failure} 失败后不因 refresh 自动重试`, async h => {
  h.state.locked = true; h.open(); h.state.locked = false; h.api.refresh();
  assert.equal(h.requests.length, 1);
  if (failure === "network") h.at(0).reject(new TypeError("代理离线"));
  else h.at(0).reply(undefined, 200, failure === "session" ? { "x-tuning-ai": "1" } : {});
  await setImmediate();
  if (failure === "session") { h.at(1).reply({}, 503); await setImmediate(); }
  assertBusy(h, false);
  const count = h.requests.length;
  for (let i = 0; i < 3; i++) h.api.refresh();
  assert.equal(h.requests.length, count, "补读失败不能形成请求循环");
});

contract("父面板 locked 与连接 read/config/test busy 双向联动，阻止重复或并行请求", async h => {
  await h.load();
  h.state.locked = true; h.api.refresh();
  for (const id of [...fields, "btn-ai-config-save", "btn-ai-test"] as const) assert.equal(h.get(id).disabled, true);
  h.get("btn-ai-config-save").dispatchEvent(new Event("click"));
  h.get("btn-ai-test").dispatchEvent(new Event("click"));
  assert.equal(h.requests.length, 2);
  h.state.locked = false; h.api.refresh();
  assert.equal(h.requests.length, 2, "被阻止的保存/测试不能排队补发");
  for (const action of ["read", "config", "test"] as const) {
    const start: number = h.requests.length;
    if (action === "read") h.open();
    else h.get(action === "config" ? "btn-ai-config-save" : "btn-ai-test").click();
    assertBusy(h, true);
    h.get("btn-ai-config-save").dispatchEvent(new Event("click"));
    h.get("btn-ai-test").dispatchEvent(new Event("click")); h.open();
    assert.equal(h.requests.length, start + 1, "busy 时须拒绝重复点击和展开");
    h.at(start).reply(action === "test" ? { ok: true, model: session().model, upstreamHost: session().upstreamHost } : session());
    await setImmediate(); assertBusy(h, false);
  }
});

contract("取消测试传播 AbortSignal、提示可能产生用量，之后可显式再测", async h => {
  await h.load(); h.get("btn-ai-test").click();
  h.get("btn-ai-test-cancel").click();
  assert.equal(h.at(2).signal?.aborted, true);
  h.at(2).reject(new DOMException("已取消", "AbortError")); await setImmediate();
  assert.match(h.get("ai-connection-status").textContent, /取消/);
  assert.match(h.get("ai-connection-status").textContent, /可能已产生用量/);
  assert.equal(h.get("btn-ai-test").disabled, false); assertBusy(h, false);
  h.get("btn-ai-test").click(); assertPost(h.at(3), "test", {});
  h.at(3).reply({ ok: true, model: session().model, upstreamHost: session().upstreamHost }); await setImmediate();
  assert.match(h.get("ai-connection-status").textContent, /测试通过/);
});

contract("取消测试后迟到成功不能报通过或保留测试中状态，仍可重试", async h => {
  await h.load(); h.get("btn-ai-test").click();
  const late = h.at(2).holdBody(); await setImmediate();
  h.get("btn-ai-test-cancel").click();
  assert.equal(h.at(2).signal?.aborted, true);
  late.resolve({ ok: true, model: session().model, upstreamHost: session().upstreamHost }); await setImmediate();
  assertBusy(h, false);
  assert.match(h.get("ai-connection-status").textContent, /已取消/, "迟到成功也须展示取消状态，不能一直显示测试中");
  assert.doesNotMatch(h.get("ai-connection-status").textContent, /测试通过|正在测试/);
  h.get("btn-ai-test").click(); assertPost(h.at(3), "test", {});
  h.at(3).reply({ ok: true, model: session().model, upstreamHost: session().upstreamHost }); await setImmediate();
});

contract("外部取消 readSession 后旧 JSON 不覆盖新读取的配置与状态", async h => {
  await h.load();
  const old = new AbortController();
  const oldRead = h.api.readSession(old.signal);
  const rejected = assert.rejects(oldRead, { name: "AbortError" });
  const late = h.at(2).holdBody(); await setImmediate(); old.abort();
  const currentRead = h.api.readSession(new AbortController().signal);
  h.at(3).reply(nextSession()); await currentRead;
  const current = h.snapshot();
  late.resolve(session()); await rejected;
  assert.deepEqual(h.snapshot(), current, "旧读取取消后不能回写 base/model/状态/禁用属性");
});

contract("dispose 后迟到 HEAD 不再启动 GET session 或修改新实例", async h => {
  h.open(); const oldHead = h.at(0); h.lifetime.abort();
  const current = h.mount();
  h.open(); h.at(1).reply(undefined, 200, { "x-tuning-ai": "1" }); await setImmediate();
  h.at(2).reply(nextSession()); await setImmediate();
  const before = h.snapshot(), refreshes = current.state.refreshes.length;
  oldHead.reply(undefined, 200, { "x-tuning-ai": "1" }); await setImmediate();
  assert.equal(h.requests.length, 3, "dispose 后的 HEAD 结果不能派生新 API 请求");
  assert.deepEqual(h.snapshot(), before); assert.equal(current.state.refreshes.length, refreshes);
});

for (const action of ["read", "config", "test"] as const) {
  for (const outcome of ["success", "error"] as const) {
    contract(`dispose 取消 ${action}；迟到 ${outcome} 不覆盖新实例正在测试的 UI 或回调`, async h => {
      await h.load();
      if (action === "read") h.open();
      else {
        if (action === "config") h.input("ai-model", "abandoned-model");
        h.get(action === "config" ? "btn-ai-config-save" : "btn-ai-test").click();
      }
      const oldRequest = h.at(2);
      // Session reads reject HTTP errors before parsing JSON; delay that response itself.
      const late = action === "read" && outcome === "error"
        ? { resolve: (value: unknown) => oldRequest.reply(value, 502) }
        : oldRequest.holdBody(outcome === "error" ? 502 : 200);
      await setImmediate();
      h.lifetime.abort(); assert.equal(oldRequest.signal?.aborted, true);
      const current = h.mount();
      h.open(); h.at(3).reply(undefined, 200, { "x-tuning-ai": "1" }); await setImmediate();
      h.at(4).reply(nextSession()); await setImmediate();
      h.get("btn-ai-test").click(); assertPost(h.at(5), "test", {}, nextSession().token);
      assert.equal(current.api.busy(), true);
      const before = h.snapshot();
      const callbacks = { changed: h.state.changed, refreshes: h.state.refreshes.length,
        currentChanged: current.state.changed, currentRefreshes: current.state.refreshes.length };
      late.resolve(outcome === "error" ? { error: "upstream", message: "旧请求失败" }
        : action === "test" ? { ok: true, model: "abandoned-model", upstreamHost: "old.example" } : session());
      await setImmediate();
      assert.deepEqual(h.snapshot(), before, "旧实例 finally 不能隐藏新测试取消按钮或重新启用配置字段");
      assert.deepEqual({ changed: h.state.changed, refreshes: h.state.refreshes.length,
        currentChanged: current.state.changed, currentRefreshes: current.state.refreshes.length }, callbacks,
      "dispose 后不能再调用 changed/refresh");
      assert.equal(current.api.busy(), true);
      h.at(5).reply({ ok: true, model: "new-model", upstreamHost: "new.example" }); await setImmediate();
      assert.equal(current.api.busy(), false);
      assert.match(h.get("ai-connection-status").textContent, /测试通过.*new-model/);
    });
  }
}
