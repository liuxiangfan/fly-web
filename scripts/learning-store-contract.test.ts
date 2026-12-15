import assert from "node:assert/strict";
import test from "node:test";
import { loadStudyProgress, saveStudyProgress, STUDY_PROGRESS_KEY, type StudyStorage } from "../src/ui/learning-store";

// Node 24 用原生 Web Locks，Node 22 的 CI 用同名 FIFO 队列。
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
if (!globalThis.navigator?.locks) {
  const queues = new Map<string, Promise<unknown>>();
  const locks = { request(name: string, run: () => unknown) {
    const next = (queues.get(name) ?? Promise.resolve()).then(run, run);
    queues.set(name, next);
    return next;
  } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
}
test.after(() => {
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});

test("占锁期间同时提交两份同题笔记、异题笔记和进度，放锁后逐次重读", async () => {
  let raw: string | null = null;
  const accesses: string[] = [];
  const storage: StudyStorage = {
    getItem() { accesses.push("读"); return raw; },
    setItem(_, value) { accesses.push("写"); raw = value; },
  };
  const [a, b, c, d] = Array.from({ length: 4 }, () => loadStudyProgress(storage));
  a.notes.drift = "甲";
  b.notes.drift = "乙";
  c.notes.beta = "丙";
  a.completed.push("drift");
  c.completed.push("beta");
  d.completed.push("yaw");
  d.selectedId = "yaw";
  accesses.length = 0;
  let writes!: Promise<boolean[]>;
  await navigator.locks.request(STUDY_PROGRESS_KEY, async () => {
    writes = Promise.all([saveStudyProgress(a, storage, "drift"), saveStudyProgress(b, storage, "drift"),
      saveStudyProgress(c, storage, "beta"), saveStudyProgress(d, storage)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(accesses, [], "获得独占锁之前不得读写");
  });
  assert.deepEqual(await writes, [true, false, true, true]);
  assert.deepEqual(accesses, ["读", "写", "读", "读", "写", "读", "写"]);
  assert.deepEqual(loadStudyProgress(storage), { schema: "study-progress/v1", selectedId: "yaw",
    completed: ["drift", "beta", "yaw"], notes: { drift: "甲", beta: "丙" } });
});

test("学习进度和笔记可重载，且只保存版本化纯数据", async () => {
  const data = new Map<string, string>();
  const storage: StudyStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
  assert.equal(await saveStudyProgress({ schema: "study-progress/v1", selectedId: "drift-linear-10s", completed: ["drift-linear-10s"], notes: { "drift-linear-10s": "先看末帧" } }, storage), true);
  assert.deepEqual(loadStudyProgress(storage), { schema: "study-progress/v1", selectedId: "drift-linear-10s", completed: ["drift-linear-10s"], notes: { "drift-linear-10s": "先看末帧" } });
  assert.equal(data.has(STUDY_PROGRESS_KEY), true);
});

test("旧页面切题保留其他页面已写入的笔记和完成记录", async () => {
  let raw: string | null = null;
  const storage: StudyStorage = { getItem: () => raw, setItem: (_, value) => { raw = value; } };
  const a = loadStudyProgress(storage);
  const b = loadStudyProgress(storage);
  a.completed.push("drift");
  a.notes.drift = "只读末帧";
  assert.ok(await saveStudyProgress(a, storage, "drift"));
  b.selectedId = "beta";
  b.completed.push("beta");
  assert.ok(await saveStudyProgress(b, storage));
  assert.deepEqual(loadStudyProgress(storage), { schema: "study-progress/v1", selectedId: "beta", completed: ["drift", "beta"], notes: { drift: "只读末帧" } });
});

test("同题旧页面不得空保存、回写旧文或覆盖其他标签页的新笔记", async () => {
  for (const [base, draft] of [["", ""], ["", "旧页草稿"], ["原文", ""], ["原文", "原文"], ["原文", "旧页草稿"]]) {
    let raw: string | null = null;
    const storage: StudyStorage = { getItem: () => raw, setItem: (_, value) => { raw = value; } };
    const current = loadStudyProgress(storage);
    if (base) {
      current.notes.drift = base;
      assert.ok(await saveStudyProgress(current, storage, "drift"));
    }
    const stale = loadStudyProgress(storage);
    current.notes.drift = "另一页新版";
    current.completed.push("beta");
    assert.ok(await saveStudyProgress(current, storage, "drift", base));
    const saved = raw;
    stale.notes.drift = draft;
    assert.equal(await saveStudyProgress(stale, storage, "drift", base), false, `原文=${base}，草稿=${draft}`);
    assert.equal(raw, saved, "冲突时不写入任何字段");
    assert.equal(stale.notes.drift, "另一页新版");
    stale.selectedId = "yaw";
    assert.ok(await saveStudyProgress(stale, storage));
    assert.deepEqual(loadStudyProgress(storage).notes, { drift: "另一页新版" });
    assert.deepEqual(stale.completed, ["beta"]);
  }
});

test("同题读过新版后可再次编辑、主动清空，另一页旧文不能复活", async () => {
  let raw: string | null = null;
  const storage: StudyStorage = { getItem: () => raw, setItem: (_, value) => { raw = value; } };
  const here = loadStudyProgress(storage);
  here.notes.drift = "初稿";
  assert.ok(await saveStudyProgress(here, storage, "drift"));
  const there = loadStudyProgress(storage);
  here.notes.drift = "改稿";
  assert.ok(await saveStudyProgress(here, storage, "drift", "初稿"));
  here.notes.drift = "";
  assert.ok(await saveStudyProgress(here, storage, "drift", "改稿"));
  assert.equal(await saveStudyProgress(there, storage, "drift", "初稿"), false);
  assert.equal(loadStudyProgress(storage).notes.drift, "");
});

test("新笔记超额后仍可保存进度、合并其他标签页的笔记并重试", async () => {
  let raw: string | null = null;
  const storage: StudyStorage = {
    getItem: () => raw,
    setItem: (_, value) => {
      if (value.length > 256) throw new Error("quota");
      raw = value;
    },
  };
  const here = loadStudyProgress(storage);
  const other = loadStudyProgress(storage);
  here.notes.drift = "笔".repeat(300);
  assert.equal(await saveStudyProgress(here, storage, "drift"), false);
  assert.equal(raw, null);
  other.notes.beta = "比较均值";
  other.completed.push("beta");
  assert.ok(await saveStudyProgress(other, storage, "beta"));
  here.selectedId = "yaw";
  here.completed.push("yaw");
  assert.ok(await saveStudyProgress(here, storage), "切题不应重新提交超额笔记");
  assert.deepEqual(loadStudyProgress(storage), {
    schema: "study-progress/v1", selectedId: "yaw", completed: ["beta", "yaw"], notes: { beta: "比较均值" },
  });
  other.notes.beta = "新版本";
  assert.ok(await saveStudyProgress(other, storage, "beta", "比较均值"));
  here.notes.drift = "改短";
  assert.ok(await saveStudyProgress(here, storage, "drift"));
  assert.deepEqual(loadStudyProgress(storage).notes, { beta: "新版本", drift: "改短" });
  here.notes.drift = "超额".repeat(300);
  assert.equal(await saveStudyProgress(here, storage, "drift", "改短"), false);
  assert.equal(here.notes.drift, "改短", "持久化缓存仍指向上次成功保存的内容");
  assert.ok(await saveStudyProgress(here, storage));
  assert.equal(loadStudyProgress(storage).notes.drift, "改短");
});

test("读不到最新进度时不写入，下一次切题不会带上失败的笔记", async () => {
  let blocked = true;
  let raw: string | null = null;
  const storage: StudyStorage = {
    getItem() { if (blocked) throw new Error("denied"); return raw; },
    setItem(_, value) { raw = value; },
  };
  const stale = loadStudyProgress(storage);
  stale.notes.drift = "未保存";
  assert.equal(await saveStudyProgress(stale, storage, "drift"), false);
  assert.equal(raw, null);
  blocked = false;
  stale.selectedId = "beta";
  assert.ok(await saveStudyProgress(stale, storage));
  assert.equal(loadStudyProgress(storage).notes.drift ?? "", "");
});

test("损坏、旧版本和存储拒绝都安全回退，不恢复运行现场", async () => {
  const bad: StudyStorage = { getItem: () => "{bad", setItem: () => { throw new Error("quota"); } };
  assert.deepEqual(loadStudyProgress(bad).completed, []);
  assert.equal(await saveStudyProgress({ schema: "study-progress/v1", selectedId: null, completed: [], notes: {} }, bad), false);
  const old: StudyStorage = { getItem: () => JSON.stringify({ schema: "study-progress/v0", selectedId: "x", completed: ["x"], notes: {} }), setItem: () => {} };
  assert.equal(loadStudyProgress(old).selectedId, null);
  const running: StudyStorage = { getItem: () => JSON.stringify({ schema: "study-progress/v1", selectedId: "x", completed: ["x"], notes: {}, running: true }), setItem: () => {} };
  assert.equal("running" in loadStudyProgress(running), false);
});
