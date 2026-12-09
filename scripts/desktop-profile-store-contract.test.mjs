import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { createProfileStore } from "../desktop/profile-store.mjs";
import { startDesktopHost } from "../desktop/host.mjs";
import { PROFILE_STORAGE_ERROR } from "./tuning-ai-server.mjs";
import { testArtifactTempDir, cleanupArtifactDir } from "./test-artifacts.mjs";

const stateOf = () => ({ activeProfileId: "beta", profiles: [
  { id: "alpha", name: "Alpha", baseUrl: "https://alpha.invalid/v1", model: "a", models: ["a", "a-next"], apiKey: "fictional-alpha-secret" },
  { id: "beta", name: "Beta", baseUrl: "https://beta.invalid/v1", model: "b-custom", models: ["b"], apiKey: "fictional-beta-secret" },
] });

{
  const taskDir = testArtifactTempDir("contracts", "desktop-profile-store-");
  after(() => cleanupArtifactDir(taskDir));
  const dist = join(taskDir, "dist-desktop");
  await fs.mkdir(dist);
  await fs.writeFile(join(dist, "index.html"), "<!doctype html><title>Local workbench</title>");
  await fs.writeFile(join(dist, "build-provenance.json"), JSON.stringify({ target: "desktop" }));
  const cryptoKey = randomBytes(32);
  // 故障注入使用实际 AEAD 密文；API 形状严格匹配 Electron 45 的异步类型。
  const safeStorage = {
    async isAsyncEncryptionAvailable() { return true; },
    getSelectedStorageBackend() { return "gnome_libsecret"; },
    async encryptStringAsync(text) {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", cryptoKey, iv);
      const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    async decryptStringAsync(bytes) {
      const cipher = createDecipheriv("aes-256-gcm", cryptoKey, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return { result: Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"), shouldReEncrypt: false };
    },
  };
  const fileAt = name => join(taskDir, name, "ai-profiles.enc");
  const auth = host => ({ "x-quat-desktop-auth": host.desktopApiToken });
  const readSession = async host => {
    const response = await fetch(`${host.origin}/api/ai/session`, { headers: auth(host) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const mutate = (host, session, path, payload) => fetch(`${host.origin}/api/ai/${path}`, {
    method: "POST", headers: { ...auth(host), origin: host.origin, "content-type": "application/json", "x-tuning-session": session.token },
    body: JSON.stringify(payload),
  });
  const assertUnavailable = async (host, filePath, original) => {
    assert.equal((await fetch(host.origin)).status, 200);
    const session = await readSession(host);
    assert.equal(session.persistence, "unavailable"); assert.equal(session.storageError, PROFILE_STORAGE_ERROR);
    assert.equal(session.configured, false); assert.deepEqual(session.profiles, []);
    const failed = await mutate(host, session, "config", { name: "new", baseUrl: "https://never-contact.invalid/v1", model: "new", apiKey: "do-not-write" });
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: "storage_unavailable", message: PROFILE_STORAGE_ERROR, forwarded: false });
    assert.deepEqual(await readSession(host), session);
    assert.deepEqual(await fs.readFile(filePath), original);
  };

  test("加密存储：异步 API 对象返回、只写密文，重新实例化恢复两组 Key 与当前项", async () => {
    const filePath = fileAt("roundtrip");
    const first = createProfileStore({ filePath, safeStorage });
    assert.deepEqual(await first.load(), { profiles: [], activeProfileId: null });
    assert.equal(first.persistence, "encrypted"); assert.equal(first.storageError, undefined);
    await first.save(stateOf());
    const bytes = await fs.readFile(filePath);
    for (const text of ["fictional-alpha-secret", "fictional-beta-secret", "https://alpha.invalid", "profiles"]) {
      assert.equal(bytes.includes(Buffer.from(text)), false);
    }
    assert.deepEqual(await fs.readdir(join(taskDir, "roundtrip")), ["ai-profiles.enc"]);
    const second = createProfileStore({ filePath, safeStorage });
    assert.deepEqual(await second.load(), stateOf());
    assert.equal(second.persistence, "encrypted");
    assert.deepEqual(await fs.readFile(filePath), bytes, "读取不暗中重写密文");
  });

  test("宿主重启：await load 后提供完整会话，选择/删除落盘，退出保留密文但不保留 token/test", async t => {
    const filePath = fileAt("host-restart");
    const initialStore = createProfileStore({ filePath, safeStorage });
    await initialStore.load(); await initialStore.save(stateOf());
    const first = await startDesktopHost(dist, { store: createProfileStore({ filePath, safeStorage }) });
    t.after(() => first.close());
    const initial = await readSession(first);
    assert.equal(initial.activeProfileId, "beta"); assert.equal(initial.hasKey, true); assert.equal(initial.persistence, "encrypted");
    assert.equal(initial.profiles.length, 2); assert.doesNotMatch(JSON.stringify(initial), /fictional-|apiKey/);
    const selectedResponse = await mutate(first, initial, "profiles", { action: "select", id: "alpha" });
    assert.equal(selectedResponse.status, 200);
    const selected = await selectedResponse.json();
    assert.notEqual(selected.token, initial.token); assert.equal(selected.tested, false);
    await first.close();
    const bytes = await fs.readFile(filePath);
    const second = await startDesktopHost(dist, { store: createProfileStore({ filePath, safeStorage }) });
    t.after(() => second.close());
    const restored = await readSession(second);
    assert.equal(restored.activeProfileId, "alpha"); assert.equal(restored.hasKey, true);
    assert.equal(restored.tested, false); assert.equal(restored.revision, 0); assert.notEqual(restored.token, selected.token);
    assert.deepEqual(await fs.readFile(filePath), bytes);
    const deleted = await mutate(second, restored, "profiles", { action: "delete", id: "alpha" });
    assert.equal(deleted.status, 200); assert.equal((await deleted.json()).activeProfileId, "beta");
    await second.close();
    const reader = createProfileStore({ filePath, safeStorage });
    assert.deepEqual(await reader.load(), { activeProfileId: "beta", profiles: [stateOf().profiles[1]] });
  });

  test("宿主启动：延迟读取必须等待，读取抛错/非法载荷仍能打开工作台且禁止写入", async t => {
    let release, entered, resolved = false;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const launching = startDesktopHost(dist, { store: { persistence: "encrypted", async load() { entered(); await gate; return stateOf(); } } });
    launching.then(() => { resolved = true; });
    await started; await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolved, false);
    release(); const host = await launching; t.after(() => host.close());
    assert.equal((await readSession(host)).activeProfileId, "beta");
    for (const load of [async () => { throw new Error("private-user-path fictional-secret"); }, async () => ({ profiles: [], activeProfileId: "bad" })]) {
      const failed = await startDesktopHost(dist, { store: { persistence: "encrypted", load } });
      t.after(() => failed.close());
      assert.equal((await fetch(failed.origin)).status, 200);
      const session = await readSession(failed);
      assert.equal(session.persistence, "unavailable"); assert.equal(session.storageError, PROFILE_STORAGE_ERROR);
      assert.doesNotMatch(JSON.stringify(session), /private-user-path|fictional-secret/);
    }
  });

  test("坏密文/坏 JSON/schema/重复名称/无效活动项：本地工作台可开，原件逐字节保留并锁住保存", async t => {
    const duplicate = stateOf(); duplicate.profiles[1].name = " ALPHA ";
    const badKey = stateOf(); badKey.profiles[0].apiKey = "invalid\nheader";
    const documents = [
      Buffer.from("corrupt ciphertext fictional-secret"),
      await safeStorage.encryptStringAsync("not-json"),
      ...[{ schema: 2, ...stateOf() }, { schema: 1, ...stateOf(), extra: true },
        { schema: 1, ...stateOf(), activeProfileId: "missing" }, { schema: 1, ...duplicate }, { schema: 1, ...badKey }]
        .map(value => JSON.stringify(value)),
    ];
    for (const [index, value] of documents.entries()) {
      const original = Buffer.isBuffer(value) ? value : await safeStorage.encryptStringAsync(value);
      const filePath = fileAt(`corrupt-${index}`);
      await fs.mkdir(join(taskDir, `corrupt-${index}`)); await fs.writeFile(filePath, original);
      const store = createProfileStore({ filePath, safeStorage });
      const host = await startDesktopHost(dist, { store }); t.after(() => host.close());
      await assertUnavailable(host, filePath, original);
      await assert.rejects(store.save(stateOf()), { message: PROFILE_STORAGE_ERROR });
      assert.deepEqual(await fs.readdir(join(taskDir, `corrupt-${index}`)), ["ai-profiles.enc"]);
    }
  });

  test("加密不可用或读取失败：无明文回退、无原件覆盖，错误不暴露异常路径", async t => {
    for (const [index, options] of [
      { safeStorage: { ...safeStorage, async isAsyncEncryptionAvailable() { return false; } } },
      { safeStorage: { ...safeStorage, async isAsyncEncryptionAvailable() { throw new Error("private-path fictional-secret"); } } },
      { safeStorage, io: { ...fs, async readFile() { throw new Error("private-path fictional-secret"); } } },
    ].entries()) {
      const filePath = fileAt(`unavailable-${index}`), original = Buffer.from("retain original");
      await fs.mkdir(join(taskDir, `unavailable-${index}`)); await fs.writeFile(filePath, original);
      const store = createProfileStore({ filePath, ...options });
      const host = await startDesktopHost(dist, { store }); t.after(() => host.close());
      await assertUnavailable(host, filePath, original);
      await assert.rejects(store.save(stateOf()), { message: PROFILE_STORAGE_ERROR });
    }
  });

  test("保存原子性：加密/部分写入/rename失败只返回固定错误，原密文及解密配置不变且不遗留明文", async () => {
    for (const stage of ["encrypt", "write", "rename"]) {
      const filePath = fileAt(`failure-${stage}`), initial = createProfileStore({ filePath, safeStorage });
      await initial.load(); await initial.save(stateOf());
      const original = await fs.readFile(filePath);
      let failing = true;
      const fault = () => { throw new Error("private-path fictional-alpha-secret"); };
      const io = { ...fs,
        async writeFile(path, bytes, options) {
          assert.equal(Buffer.isBuffer(bytes), true); assert.equal(options.flag, "wx"); assert.equal(options.flush, true);
          assert.equal(bytes.includes(Buffer.from("fictional-alpha-secret")), false);
          if (failing && stage === "write") { await fs.writeFile(path, bytes.subarray(0, 7), options); fault(); }
          return fs.writeFile(path, bytes, options);
        },
        async rename(from, to) { if (failing && stage === "rename") fault(); return fs.rename(from, to); },
      };
      const store = createProfileStore({ filePath, io, safeStorage: { ...safeStorage,
        async encryptStringAsync(text) { if (failing && stage === "encrypt") fault(); return safeStorage.encryptStringAsync(text); },
      } });
      assert.deepEqual(await store.load(), stateOf());
      const changed = stateOf(); changed.activeProfileId = "alpha"; changed.profiles[0].apiKey = "replacement-secret";
      await assert.rejects(store.save(changed), { message: PROFILE_STORAGE_ERROR });
      assert.deepEqual(await fs.readFile(filePath), original);
      assert.deepEqual(await fs.readdir(join(taskDir, `failure-${stage}`)), ["ai-profiles.enc"]);
      assert.deepEqual(await createProfileStore({ filePath, safeStorage }).load(), stateOf());
      failing = false;
      await store.save(changed); assert.equal(store.storageError, undefined);
      assert.deepEqual(await createProfileStore({ filePath, safeStorage }).load(), changed);
    }
  });

  test("密文512KiB上限：保存和读取使用同一上限，超限保存不改内存/原件，超限原件不覆盖", async t => {
    const filePath = fileAt("oversize-save");
    const seed = createProfileStore({ filePath, safeStorage });
    await seed.load(); await seed.save(stateOf());
    const original = await fs.readFile(filePath);
    let oversized = true;
    const host = await startDesktopHost(dist, { store: createProfileStore({ filePath, safeStorage: { ...safeStorage,
      async encryptStringAsync(text) { return oversized ? Buffer.alloc(512 * 1024 + 1, 9) : safeStorage.encryptStringAsync(text); },
    } }) });
    t.after(() => host.close());
    const before = await readSession(host);
    const failed = await mutate(host, before, "profiles", { action: "select", id: "alpha" });
    assert.equal(failed.status, 503); assert.equal((await failed.json()).error, "storage_failed");
    const { storageError, ...after } = await readSession(host);
    assert.equal(storageError, PROFILE_STORAGE_ERROR); assert.deepEqual(after, before);
    assert.deepEqual(await fs.readFile(filePath), original);
    assert.deepEqual(await fs.readdir(join(taskDir, "oversize-save")), ["ai-profiles.enc"]);
    oversized = false;
    assert.equal((await mutate(host, before, "profiles", { action: "select", id: "alpha" })).status, 200);
    assert.equal((await createProfileStore({ filePath, safeStorage }).load()).activeProfileId, "alpha");
    const oversizedPath = fileAt("oversize-load"), bytes = Buffer.alloc(512 * 1024 + 1, 8);
    await fs.mkdir(join(taskDir, "oversize-load")); await fs.writeFile(oversizedPath, bytes);
    const unavailable = await startDesktopHost(dist, { store: createProfileStore({ filePath: oversizedPath, safeStorage }) });
    t.after(() => unavailable.close());
    await assertUnavailable(unavailable, oversizedPath, bytes);
  });

  test("存储并发：同一实例保存中的第二次写入拒绝，首份密文不会被晚到请求覆盖", async () => {
    const filePath = fileAt("store-busy");
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const store = createProfileStore({ filePath, safeStorage: { ...safeStorage,
      async encryptStringAsync(text) { entered(); await gate; return safeStorage.encryptStringAsync(text); },
    } });
    await store.load();
    const saving = store.save(stateOf()); await started;
    const changed = stateOf(); changed.activeProfileId = "alpha";
    await assert.rejects(store.save(changed), { message: PROFILE_STORAGE_ERROR });
    release(); await saving;
    assert.deepEqual(await createProfileStore({ filePath, safeStorage }).load(), stateOf());
  });

  test("关闭竞态：保存尚未落盘即退出，宿主等待原子保存且不删除密文或重新开端口", async () => {
    const filePath = fileAt("shutdown");
    let entered, release, closed = false;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const store = createProfileStore({ filePath, safeStorage: { ...safeStorage,
      async encryptStringAsync(text) { entered(); await gate; return safeStorage.encryptStringAsync(text); },
    } });
    const host = await startDesktopHost(dist, { store });
    try {
      const initial = await readSession(host);
      const sending = mutate(host, initial, "config", { baseUrl: "https://never-contact.invalid/v1", model: "saved", apiKey: "fictional-secret" }).catch(() => null);
      await started;
      const closing = host.close(); closing.then(() => { closed = true; });
      await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
      assert.equal(host.server.listening, false);
      release(); await closing; await sending;
      const state = await createProfileStore({ filePath, safeStorage }).load();
      assert.equal(state.profiles[0].apiKey, "fictional-secret");
      assert.equal(host.server.listening, false); await assert.rejects(fetch(host.origin));
    } finally { release(); await host.close(); }
  });

}
