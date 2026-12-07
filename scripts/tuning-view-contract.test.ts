import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
import { setMaxListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { runExperiment } from "../src/core/runner";
import { runRecordedExperiment, type RecordedDataset } from "../src/core/tuning-recorded";
import { applyTuningValues, effectiveBaselineValues, type ComplementaryTuningTask, type MahonyTuningTask, type TuningTask, type TuningValues } from "../src/core/tuning-spec";
import { evaluateHoldout, selectLockedCandidate } from "../src/core/tuning-score";
import { buildTuningReport, serializeTuningReport, type TuningReport } from "../src/core/tuning-report";
import type { TuningDone, TuningRequest, TuningRunRecord } from "../src/core/tuning-protocol";
import type { TuningPanelApi } from "../src/ui/tuning-panel";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/ui/tuning-panel.ts", import.meta.url))], bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{ name: "worker-url", setup(context) {
    context.onResolve({ filter: /^virtual:worker-url\/tuning$/ }, () => ({ path: "tuning", namespace: "worker" }));
    context.onLoad({ filter: /.*/, namespace: "worker" }, () => ({ contents: 'export default "worker.js";' }));
  } }],
});
const { mountTuningPanel } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`) as {
  mountTuningPanel(options: unknown): TuningPanelApi;
};

// 仅模拟面板所需 DOM；所有数值解释、报告校验和事件处理均走生产实现。
class Element extends EventTarget {
  id = ""; value = ""; checked = false; hidden = false; disabled = false; open = false; type = ""; className = "";
  files: Array<{ text(): Promise<string> }> = [];
  children: Element[] = []; parent: Element | null = null; dataset: Record<string, string> = {};
  private text = "";
  private classes = new Set<string>();
  classList = { add: (name: string) => this.classes.add(name), remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name), toggle() {} };
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(" "); }
  set textContent(value: string) { this.text = value; this.replaceChildren(); }
  append(...items: Array<Element | string>) { for (const item of items) { const child = typeof item === "string" ? new Element() : item; if (typeof item === "string") child.textContent = item; child.parent = this; this.children.push(child); } }
  appendChild(child: Element) { this.append(child); return child; }
  replaceChildren(...children: Element[]) { for (const child of this.children) child.parent = null; this.children = []; this.append(...children); }
  descendants(): Element[] { return this.children.flatMap(child => [child, ...child.descendants()]); }
  querySelector(selector: string): Element | null {
    if (selector === '[value="physical"]') return new Element();
    return this.descendants().find(child => selector.startsWith("#") ? child.id === selector.slice(1)
      : selector.includes("tuning-ai-card") && child.className === "tuning-ai-card" && !("computed" in child.dataset)) ?? null;
  }
  createTHead() { return this.appendChild(new Element()); }
  createTBody() { return this.appendChild(new Element()); }
  insertRow() { return this.appendChild(new Element()); }
  insertCell() { return this.appendChild(new Element()); }
  hasAttribute(name: string) { return name === "data-computed" && "computed" in this.dataset; }
  get isConnected(): boolean { return Boolean(this.parent); }
  focus() {} scrollIntoView() {} showModal() { this.open = true; } close() { this.open = false; }
  click() { this.dispatchEvent(new Event("click")); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
}
const controls = { kp: { min: 0.05, max: 5, step: 0.05 }, ki: { min: 0, max: 0.5, step: 0.01 }, alpha: { min: 0.05, max: 5, step: 0.05 } };
const config = () => ({ ...defaultExperimentConfig(), durationSec: 1 });
const task = (): MahonyTuningTask => ({ schema: 1, estimator: "mahony", source: "simulation", evaluation: "physical", baseConfig: config(),
  parameters: { kp: { control: controls.kp, search: { min: 0.05, max: 5 } }, ki: { control: controls.ki, search: { min: 0, max: 0.5 } } },
  simulation: { scenarios: ["hover"], searchSeeds: [11, 12], holdoutSeeds: [13, 14] }, budget: { maxCandidates: 12 }, minImprovementDeg: 0,
});
function fixture(t: TuningTask, origins: TuningDone["search"][number]["candidate"]["origin"][] = ["grid"], validated = false): TuningDone {
  const base = effectiveBaselineValues(t); assert.ok(base.ok);
  const record = (values: TuningValues, seed: number, origin: TuningRunRecord["origin"], candidate: boolean, index: number): TuningRunRecord => {
    const c = applyTuningValues(t.baseConfig, values, t.estimator); c.seed = seed; c.scenario = t.simulation!.scenarios[0];
    const run = runExperiment(c), m = run.metrics.find(metric => metric.id === t.estimator)!;
    // 最大值之差为 -10，但逐对最差差值为 +10，防止平均或跨试次最大值掩盖退化。
    m.steadyRmse = candidate ? 3 : 4; m.p95 = index === 0 ? candidate ? 90 : 100 : candidate ? 20 : 10;
    m.max = index === 0 ? candidate ? 190 : 200 : candidate ? 30 : 20;
    return { origin, values, scenario: c.scenario, seed, run };
  };
  const baseline = t.simulation!.searchSeeds.map((seed, i) => record(base.value, seed, "baseline", false, i));
  const search = origins.map((origin, index) => {
    const values = { kp: 1.5 + index, ki: 0.1 };
    return { candidate: { proposed: values, effective: values, origin }, runs: t.simulation!.searchSeeds.map((seed, i) => record(values, seed, "search", true, i)) };
  });
  const pairs = (a: TuningRunRecord[], b: TuningRunRecord[]) => b.map((r, i) => ({ scenario: r.scenario, seed: r.seed, baseline: a[i].run, candidate: r.run }));
  const selection = selectLockedCandidate(search.map(item => ({ values: item.candidate.effective, pairs: pairs(baseline, item.runs) })), t.minImprovementDeg, t.maxErrorDeg, t.evaluation, t.estimator);
  const hb = validated ? t.simulation!.holdoutSeeds.map((seed, i) => record(base.value, seed, "holdout", false, i)) : [];
  const hc = validated ? t.simulation!.holdoutSeeds.map((seed, i) => record(selection.candidate!, seed, "holdout", true, i)) : [];
  return { buildId: "view-contract", evaluation: t.evaluation, baseline, search, selection, locked: selection.candidate,
    holdout: [...hb, ...hc], acceptance: validated ? evaluateHoldout(pairs(hb, hc), t.minImprovementDeg, t.maxErrorDeg, t.evaluation, t.estimator) : null,
    mode: validated ? "validated" : "exploratory" };
}
const reportOf = (t: TuningTask, result: TuningDone) => buildTuningReport({ createdAtIso: "2026-12-06T00:00:00Z", buildId: result.buildId, task: t, result });
const until = async (condition: () => boolean) => { for (let i = 0; i < 2000 && !condition(); i++) await setImmediate(); assert.ok(condition(), "异步事件未完成"); };

async function panel(body: (h: {
  get(id: string): Element; api: TuningPanelApi; workers: FakeWorker[]; storage: Map<string, string>;
  start(): Promise<FakeWorker>; complete(worker: FakeWorker, result?: TuningDone): TuningDone;
  import(report: TuningReport): Promise<void>; setFetch(fn: typeof fetch): void;
  export(): Promise<TuningReport>; failApply(): void;
}) => Promise<void>, expectedApplyCalls = 0) {
  let download: Blob | undefined, applyOk = true;
  const NativeURL = URL;
  const roots = new Map<string, Element>(), workers: FakeWorker[] = [], storage = new Map<string, string>();
  const get = (id: string) => { for (const root of roots.values()) { const child = root.querySelector(`#${id}`); if (child) return child; }
    if (!roots.has(id)) { const root = new Element(); root.id = id; roots.set(id, root); } return roots.get(id)!; };
  get("tuning-estimator").value = "mahony"; get("tuning-source").value = "simulation"; get("tuning-evaluation").value = "physical";
  get("tuning-history").hidden = true;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const replace = (key: string, value: unknown) => { if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, configurable: true }); };
  const NativeAbortController = AbortController;
  for (const [key, value] of Object.entries({
    document: { getElementById: get, createElement: () => new Element() }, window: new EventTarget(), location: { pathname: "/" }, crypto: webcrypto,
    navigator: { locks: { request: async (_key: string, _options: unknown, callback: () => unknown) => callback() } },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
    Worker: class extends FakeWorker { constructor() { super(); workers.push(this); } },
    URL: class extends NativeURL { static createObjectURL(blob: Blob) { download = blob; return "blob:test-report"; } static revokeObjectURL() {} },
    AbortController: class extends NativeAbortController { constructor() { super(); setMaxListeners(0, this.signal); } },
    fetch: async (url: string) => url === "/" ? new Response(null, { headers: { "x-tuning-ai": "1" } }) : Response.json(session),
  })) replace(key, value);
  const c = config();
  let applyCalls = 0;
  const api = mountTuningPanel({ baseConfig: () => structuredClone(c), controls: () => controls, buildId: () => "view-contract", stale: () => false,
    apply: () => { applyCalls++; return { ok: applyOk, error: applyOk ? undefined : "读回不一致，已回滚" }; } });
  try {
    await body({ get, api, workers, storage, setFetch: fn => replace("fetch", fn),
      failApply: () => { applyOk = false; },
      export: async () => { download = undefined; get("btn-tuning-export").click(); const blob = download as Blob | undefined; assert.ok(blob, api.state().status); return JSON.parse(await blob.text()); },
      start: async () => { const count = workers.length; get("btn-tuning-run").click(); await until(() => workers.length > count); return workers[workers.length - 1]!; },
      complete: (worker, result = fixture(worker.request!.task)) => { worker.onmessage?.({ data: { type: "done", jobId: worker.request!.jobId, result } }); return result; },
      import: async report => { const before = get("tuning-report-view"); get("tuning-report-file").files = [{ text: async () => serializeTuningReport(report) }];
        get("tuning-report-file").dispatchEvent(new Event("change")); await until(() => get("tuning-report-view") !== before || /导入失败/.test(api.state().status));
        assert.doesNotMatch(api.state().status, /导入失败/); },
    });
    assert.equal(applyCalls, expectedApplyCalls, "只能显式应用，阅读/取消不能应用参数"); assert.deepEqual(c, config(), "不能改写实时配置");
  } finally { api.dispose(); for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } }
}
class FakeWorker {
  request: Extract<TuningRequest, { type: "start" }> | null = null;
  terminated = false; onerror: (() => void) | null = null; onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage(request: Extract<TuningRequest, { type: "start" }>) { this.request = request; }
  terminate() { this.terminated = true; }
}
const session = { token: "test-session", configured: true, baseUrl: "http://localhost:8888/v1", model: "test-model", upstreamHost: "localhost:8888", revision: 1, hasKey: false, tested: false, estimators: ["mahony"] };
const rows = (table: Element) => table.children[1].children.map(row => row.children.map(cell => cell.textContent));

test("物理模式显示严格平均改善准则与逐配对最差退化；缺指标不补零", async () => panel(async h => {
  const worker = await h.start(), result = fixture(worker.request!.task);
  h.complete(worker, result);
  assert.match(h.get("tuning-criteria").textContent, /平均.*最小改善量.*严格改善.*未设硬峰值上限.*不代表全指标改善/);
  assert.match(h.get("tuning-table").textContent, /10\.0000° \/ 10\.0000°/);
  assert.equal(h.api.state().best?.kp, 1.5, "展示不得改变选参规则");
  Reflect.set(result.search[0].runs[0].run.metrics.find(m => m.id === "mahony")!, "p95", null);
  window.dispatchEvent(new Event("storage"));
  const cells = rows(h.get("tuning-table"))[0];
  assert.equal(cells[2], "—"); assert.equal(cells[4], "证据不足"); assert.match(cells[5], /证据不足/);
}));

test("全部候选缺指标时不宣称存在平均误差最低的候选", async () => panel(async h => {
  const worker = await h.start(), result = fixture(worker.request!.task);
  for (const record of result.search[0].runs) Reflect.set(record.run.metrics.find(m => m.id === "mahony")!, "p95", null);
  result.locked = null;
  result.selection = { kind: "insufficient", candidate: null, deltaMeanDeg: null, reason: "没有完整、健康的可比较结果" };
  h.complete(worker, result);
  assert.match(h.get("tuning-result").textContent, /证据不足/);
  assert.doesNotMatch(h.get("tuning-result").textContent, /平均误差最低的候选/);
}));

test("独立历史报告展开自己的基线/四种来源/留出；关闭重开不改变当前结果及应用资格", async () => panel(async h => {
  const worker = await h.start(); h.complete(worker, fixture(worker.request!.task, ["grid"], true));
  assert.equal(h.api.state().accepted, true);
  const before = h.api.state(), liveTable = h.get("tuning-table"), snapshot = liveTable.textContent;
  const t = task(); t.baseConfig.estimators.mahony.params.kp = 2;
  const report = reportOf(t, fixture(t, ["grid", "refine", "user", "ai"], true));
  for (let i = 0; i < 2; i++) {
    await h.import(report);
    const history = h.get("tuning-history"), text = history.textContent;
    assert.equal(history.hidden, false);
    assert.match(text, /基线 Kp 2 \/ Ki 0\.05.*锁定 Kp 1\.5/);
    assert.match(text, /报告内历史结论，不决定当前应用资格/);
    assert.match(text, /AI 轮次与模型：未记录/); assert.match(text, /用户应用决定：未记录/);
    assert.deepEqual(rows(h.get("tuning-history-table")).map(row => row[1]), ["本地网格", "局部细化", "用户候选", "AI · 已复算"]);
    assert.match(h.get("tuning-history-holdout-table").textContent, /4\.0000° 3\.0000° -1\.0000°/);
    assert.match(text, /留出逐配对最差 Δ.*10\.0000° \/ 10\.0000°/);
    assert.equal(h.get("tuning-table"), liveTable); assert.equal(liveTable.textContent, snapshot);
    assert.equal(h.api.state().result, before.result); assert.equal(h.api.state().accepted, before.accepted);
    assert.ok(history.descendants().filter(node => node.id).every(node => node.id === "tuning-report-view" || node.id.startsWith("tuning-history-")));
    h.get("tuning-history-close").click(); assert.equal(history.hidden, true); assert.equal(history.children.length, 0);
    assert.equal(h.api.state().result, before.result); assert.equal(h.api.state().accepted, true);
  }
}));

for (const success of [false, true]) test(`报告应用记录只在成功读回后写入（${success}），重跑清空`, async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  h.get("btn-tuning-verify").click(); await until(() => h.api.state().holdoutUsed);
  h.complete(worker, fixture(worker.request!.task, ["grid"], true));
  assert.equal((await h.export()).review?.appliedAtIso, null);
  if (!success) h.failApply();
  h.get("btn-tuning-apply").click();
  if (!success) {
    assert.match(h.api.state().status, /应用失败.*读回不一致.*已回滚/);
    assert.equal(h.get("btn-tuning-apply").hidden, false, "读回失败不能标成已应用");
  }
  const report = await h.export();
  assert.equal(typeof report.review?.appliedAtIso, success ? "string" : "object");
  if (!success) assert.equal(report.review?.appliedAtIso, null);
  await h.import(report);
  assert.match(h.get("tuning-history").textContent, success ? /历史应用记录.*已应用.*读回一致/ : /截至导出尚未成功应用/);
  const next = await h.start(); h.complete(next);
  assert.deepEqual((await h.export()).review, { schema: 1, ai: [], appliedAtIso: null });
}, 1));

test("零有效候选的假设按原轮次/模型保留，导入不会覆盖当前复盘", async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  for (let index = 1; index <= 2; index++) {
    const current = { ...session, model: `model-${index}`, revision: index };
    h.setFetch(async url => String(url) === "/" ? new Response(null, { headers: { "x-tuning-ai": "1" } }) : Response.json(current));
    h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
    h.setFetch(async () => Response.json({ ...current, suggestion: { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion",
      observations: [], hypotheses: [`假设 ${index} <script>not executable</script>`], validation: [], risks: [], candidates: [] } }));
    h.get("btn-ai-send").click(); await until(() => /未给出新的有效候选/.test(h.get("ai-status").textContent));
  }
  const report = await h.export();
  assert.deepEqual(report.review?.ai.map(item => [item.index, item.model]), [[1, "model-1"], [2, "model-2"]]);
  assert.equal(report.aiSearch!.candidatesUsed, 0);
  await h.import(report);
  assert.match(h.get("tuning-history").textContent, /假设 1 <script>not executable<\/script>/);
  const historical = reportOf(task(), fixture(task(), ["grid"], true));
  historical.review = { schema: 1, ai: [], appliedAtIso: "2026-12-05T23:59:00Z" };
  await h.import(historical);
  assert.match(h.get("tuning-history").textContent, /2026-12-05T23:59:00Z.*已应用锁定参数/);
  assert.doesNotMatch(h.get("tuning-history").textContent, /假设 1|model-1/);
  assert.deepEqual((await h.export()).review, report.review, "不同历史应用和 AI 记录不能覆盖当前复盘");
  await h.import(reportOf(task(), fixture(task())));
  assert.deepEqual((await h.export()).review, report.review, "历史报告不覆盖当前复盘记录");
}));

for (const evaluation of ["static", "diagnostic", "physical"] as const) test(`日志 ${evaluation} 报告按原模式解释，不借用当前算法/模式`, async () => panel(async h => {
  const t: ComplementaryTuningTask = { ...task(), estimator: "comp", source: "recorded-imu", evaluation, deferHoldout: true,
    parameters: { alpha: { control: controls.alpha, search: { min: 0.05, max: 5 } } },
    ...(evaluation === "static" ? { staticConfirmed: true } : evaluation === "physical" ? { truthConfirmed: true } : {}),
  };
  delete t.simulation;
  const data: RecordedDataset = { id: "recorded", sha256: "a".repeat(64), role: "search", parseComplete: true, imuCalibrated: false, hasTruth: evaluation === "physical", rejectedRows: 0,
    frames: Array.from({ length: 21 }, (_, i) => ({ tMs: i * 20, gyroDps: [0, 0, 0], accelMs2: [0, 0, -9.80665], magUt: [30, 0, 40], hasMag: true, gyroValid: true, accelValid: true,
      ...(evaluation === "physical" ? { qTrue: { w: 1, x: 0, y: 0, z: 0 } } : {}) })),
  };
  t.datasets = { search: { id: data.id, sha256: data.sha256, role: "search", frameCount: 21, durationSec: 0.4, reference: data.hasTruth ? "external" : "none", imuCalibrated: false } };
  const baseline = effectiveBaselineValues(t); assert.ok(baseline.ok);
  const values = { alpha: 0.5 };
  const rb = await runRecordedExperiment(applyTuningValues(t.baseConfig, baseline.value, "comp"), data, {}, "comp");
  const rc = await runRecordedExperiment(applyTuningValues(t.baseConfig, values, "comp"), data, {}, "comp");
  Object.assign(rb.recordedStats.behavior, { driftRmsDeg: 4, driftMaxDeg: 8, frameRateMaxDps: 12 });
  Object.assign(rc.recordedStats.behavior, { driftRmsDeg: 3, driftMaxDeg: 7, frameRateMaxDps: 14 });
  const pair = { scenario: "选参日志", seed: -1, baseline: rb, candidate: rc };
  const selection = selectLockedCandidate([{ values, pairs: [pair] }], 0, undefined, evaluation, "comp");
  const record = (run: typeof rb, values: TuningValues, origin: TuningRunRecord["origin"]): TuningRunRecord => ({ run, values, origin, scenario: "选参日志", seed: -1 });
  const result: TuningDone = { buildId: "view-contract", evaluation, baseline: [record(rb, baseline.value, "baseline")],
    search: [{ candidate: { proposed: values, effective: values, origin: "user" }, runs: [record(rc, values, "search")] }], selection, locked: selection.candidate, holdout: [], acceptance: null, mode: "exploratory" };
  await h.import(reportOf(t, result));
  const text = h.get("tuning-history").textContent;
  if (evaluation === "static") {
    assert.match(text, /静止漂移 RMS：4\.0000° → 3\.0000°/);
    assert.match(text, /最大漂移角（°） \/ 最大帧间角速率（°\/s）/);
    assert.match(text, /7\.0000° \/ 14\.0000°\/s/); assert.match(text, /-1\.0000° \/ 2\.0000°\/s/);
    assert.doesNotMatch(text, /P95|稳态 RMSE/);
  } else if (evaluation === "diagnostic") {
    assert.match(text, /没有物理真值.*不开放应用/); assert.doesNotMatch(text, /P95|稳态 RMSE|全指标改善/);
  } else assert.match(text, /稳态 RMSE.*P95 \/ 峰值（°）/);
  assert.equal(h.api.state().result, null); assert.equal(h.api.state().accepted, false);
}));

for (const failure of [false, true]) test(`本地对照${failure ? "失败" : "取消"}没有结果时不声称保留，预算仍完整`, async () => panel(async h => {
  const worker = await h.start(); if (failure) worker.onerror!(); else h.get("btn-tuning-cancel").click();
  assert.match(h.api.state().status, /尚无已完成的本地结果.*AI 摘要未发送.*剩余 2 次/);
  assert.equal(worker.terminated, true); assert.equal(h.api.state().result, null);
}));

for (const sent of [false, true]) test(`取消${sent ? "已记账发送" : "尚在会话准备"}的网络AI后保留生产Worker与剩余预算`, async () => panel(async h => {
  const worker = await h.start(); const result = h.complete(worker);
  if (!sent) h.setFetch(async () => new Promise<Response>(() => {}));
  h.get("btn-ai-request").click();
  if (sent) {
    await until(() => /已准备/.test(h.get("ai-status").textContent));
    h.setFetch(async () => new Promise<Response>(() => {}));
    h.get("btn-ai-send").click(); await until(() => h.api.state().aiRequestsUsed === 1);
  }
  h.get("btn-tuning-cancel").click();
  assert.equal(worker.terminated, false); assert.equal(h.api.state().result, result);
  assert.equal(h.api.state().aiRequestsUsed, Number(sent)); assert.equal(h.get("btn-ai-request").hidden, false);
  assert.match(h.api.state().status, sent ? /可能已转发.*剩余 1 次/ : /AI 摘要未发送.*剩余 2 次/);
  assert.equal(h.get("btn-tuning-verify").hidden, false);
  h.setFetch(async url => String(url) === "/" ? new Response(null, { headers: { "x-tuning-ai": "1" } }) : Response.json(session));
  h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
  assert.equal(h.api.state().aiRequestsUsed, Number(sent), "重新准备不能清零已用预算");
}));

for (const field of ["token", "revision"] as const) {
  for (const prepared of [false, true]) test(`回读 ${field} 变化撤销${prepared ? "旧确认并保留已复算卡片" : "未复算卡片"}，本地结果与已用次数不变`, async () => panel(async h => {
    const worker = await h.start(); h.complete(worker);
    h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
    h.setFetch(async () => Response.json({ ...session, suggestion: { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion",
      observations: [], hypotheses: [], validation: [], risks: [], candidates: [{ kp: 2, ki: 0.2 }] } }));
    h.get("btn-ai-send").click(); await until(() => /建议已返回/.test(h.get("ai-status").textContent));
    const card = h.get("ai-result").children[0];
    const compute = card.descendants().find(child => child.textContent === "复算 1 个候选")!;
    assert.ok(compute);
    if (prepared) {
      compute.click(); assert.equal(h.api.state().running, true);
      h.complete(worker, fixture(worker.request!.task, ["ai"]));
      h.setFetch(async () => Response.json(session));
      h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
      assert.equal(h.get("ai-confirm").classList.contains("hidden"), false);
      assert.equal(card.hasAttribute("data-computed"), true);
    }
    const before = h.api.state(), table = h.get("tuning-table"), text = table.textContent;
    assert.equal(before.aiRequestsUsed, 1);
    const updated = { ...session, [field]: field === "token" ? "rotated-session" : 2 };
    const requests: string[] = [];
    h.setFetch(async url => { requests.push(String(url)); return Response.json(updated); });
    const settings = h.get("tuning-ai-settings"); settings.open = true; settings.dispatchEvent(new Event("toggle"));
    await until(() => requests.length > 0 && !h.get("btn-ai-config-save").disabled);
    assert.match(h.get("ai-status").textContent, /连接配置已变化.*本地结果保留.*剩余 1 次/);
    assert.equal(h.get("ai-confirm").classList.contains("hidden"), true);
    assert.equal(h.get("btn-ai-request").hidden, false); assert.equal(h.get("btn-ai-request").disabled, false);
    assert.deepEqual(h.get("ai-result").children, prepared ? [card] : []);
    assert.equal(h.api.state().result, before.result); assert.equal(h.api.state().aiCandidatesUsed, before.aiCandidatesUsed);
    assert.equal(h.api.state().aiRequestsUsed, 1); assert.equal(h.api.state().accepted, before.accepted);
    assert.equal(h.get("tuning-table"), table); assert.equal(table.textContent, text); assert.equal(worker.terminated, false);
    h.get("btn-ai-send").click(); compute.click(); await setImmediate();
    assert.deepEqual(requests, ["/api/ai/session"], "旧确认不能发出摘要，配置回读也不能调用上游");
    assert.equal(h.api.state().running, false); assert.equal(h.api.state().aiRequestsUsed, 1);
    h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
    assert.equal(h.get("ai-confirm").classList.contains("hidden"), false);
    assert.equal(h.api.state().aiRequestsUsed, 1, "重新准备仍须显式发送且不清零预算");
  }));
}

for (const finish of ["done", "cancel", "error"] as const) test(`本地运行时首次展开设置，${finish} 解锁后自动补读一次`, async () => panel(async h => {
  const requests: Array<[string, string]> = [];
  h.setFetch(async (url, init) => {
    requests.push([init?.method ?? "GET", String(url)]);
    return String(url) === "/" ? new Response(null, { headers: { "x-tuning-ai": "1" } }) : Response.json(session);
  });
  const worker = await h.start(), settings = h.get("tuning-ai-settings");
  settings.open = true; settings.dispatchEvent(new Event("toggle"));
  assert.equal(h.get("ai-base-url").disabled, true); assert.equal(requests.length, 0);
  const result = finish === "done" ? h.complete(worker) : null;
  if (finish === "cancel") h.get("btn-tuning-cancel").click();
  if (finish === "error") worker.onerror!();
  await until(() => !h.get("ai-base-url").disabled);
  assert.deepEqual(requests, [["HEAD", "/"], ["GET", "/api/ai/session"]]);
  assert.equal(settings.open, true); assert.equal(h.get("ai-base-url").value, session.baseUrl);
  assert.equal(h.get("ai-model").value, session.model); assert.equal(h.get("btn-ai-config-save").disabled, false);
  assert.equal(h.get("btn-ai-test").disabled, false); assert.equal(h.api.state().result, result);
  assert.equal(h.api.state().aiRequestsUsed, 0);
  window.dispatchEvent(new Event("storage")); window.dispatchEvent(new Event("storage")); await setImmediate();
  assert.equal(requests.length, 2, "后续父面板刷新不得重复回读");
}));

test("AI无新有效候选后仍允许剩余一次手动请求", async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
  h.setFetch(async () => Response.json({ ...session, suggestion: { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion", observations: [], hypotheses: [], validation: [], risks: [], candidates: [] } }));
  h.get("btn-ai-send").click(); await until(() => /未给出新的有效候选/.test(h.get("ai-status").textContent));
  assert.equal(h.api.state().aiRequestsUsed, 1); assert.equal(h.get("btn-ai-request").hidden, false); assert.equal(worker.terminated, false);
}));

for (const failure of [false, true]) test(`AI复算Worker${failure ? "失败" : "取消"}后明确新任务边界`, async () => panel(async h => {
  const worker = await h.start(); const result = h.complete(worker);
  h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
  h.setFetch(async () => Response.json({ ...session, suggestion: { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion", observations: [], hypotheses: [], validation: [], risks: [], candidates: [{ kp: 2, ki: 0.2 }] } }));
  h.get("btn-ai-send").click(); await until(() => /建议已返回/.test(h.get("ai-status").textContent));
  const compute = h.get("ai-result").descendants().find(child => child.textContent === "复算 1 个候选")!; assert.ok(compute); compute.click();
  assert.equal(h.api.state().running, true);
  if (failure) worker.onerror!(); else h.get("btn-tuning-cancel").click();
  assert.match(h.api.state().status, /重新(?:运行)?本地对照/);
  assert.equal(h.api.state().result, result); assert.equal(h.api.state().aiRequestsUsed, 1);
  assert.equal(worker.terminated, true); assert.equal(h.get("btn-ai-request").hidden, true); assert.equal(h.get("btn-tuning-verify").hidden, true);
}));

for (const failure of [false, true]) test(`留出登记后${failure ? "失败" : "取消"}保留用途账本并禁止本任务重用`, async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  h.get("btn-tuning-verify").click(); await until(() => h.api.state().holdoutUsed);
  const ledger = h.storage.get("quat-tuning-seen-v1");
  if (failure) worker.onerror!(); else h.get("btn-tuning-cancel").click();
  assert.equal(h.api.state().holdoutUsed, true); assert.equal(h.storage.get("quat-tuning-seen-v1"), ledger);
  assert.match(h.api.state().status, /留出已登记使用.*不得重用.*更换独立日志或种子.*重新本地对照开启新任务/);
  assert.equal(h.get("btn-tuning-verify").hidden, true); assert.equal(h.api.state().accepted, false);
}));

test("摘要哈希完成前取消不得记为已发送或消耗请求预算", async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
  let digestStarted = false, requests = 0;
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: { subtle: { digest: async () => {
    digestStarted = true; return new Promise<ArrayBuffer>(() => {});
  } } } });
  h.setFetch(async () => { requests++; return Response.json({}); });
  h.get("btn-ai-send").click(); await until(() => digestStarted); h.get("btn-tuning-cancel").click();
  assert.equal(requests, 0); assert.equal(h.api.state().aiRequestsUsed, 0);
  assert.match(h.api.state().status, /AI 摘要未发送.*剩余 2 次/);
  assert.equal(worker.terminated, false); assert.equal(h.get("btn-ai-request").hidden, false);
}));

test("取消后的迟到AI建议不能替换当前结果或恢复建议卡", async () => panel(async h => {
  const worker = await h.start(), result = h.complete(worker);
  h.get("btn-ai-request").click(); await until(() => /已准备/.test(h.get("ai-status").textContent));
  let complete!: (response: Response) => void;
  h.setFetch(async () => new Promise<Response>(resolve => { complete = resolve; }));
  h.get("btn-ai-send").click(); await until(() => Boolean(complete)); h.get("btn-tuning-cancel").click();
  assert.deepEqual((await h.export()).review, { schema: 1, ai: [], appliedAtIso: null });
  assert.equal(h.api.state().result, result); assert.equal(worker.terminated, false);
  const next = await h.start(), nextResult = h.complete(next);
  const status = h.api.state().status;
  complete(Response.json({ ...session, suggestion: { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion", observations: [], hypotheses: ["已取消旧任务的假设"], validation: [], risks: [], candidates: [{ kp: 2, ki: 0.2 }] } }));
  await setImmediate(); await setImmediate();
  assert.equal(h.api.state().status, status); assert.equal(h.api.state().result, nextResult);
  assert.equal(h.get("ai-result").children.length, 0); assert.equal(h.api.state().aiRequestsUsed, 0); assert.equal(worker.terminated, true);
  assert.deepEqual((await h.export()).review, { schema: 1, ai: [], appliedAtIso: null }, "迟到旧假设不得写入新任务报告");
}));

for (const stored of [false, true]) test(`留出${stored ? "已写入账本但登记尚未返回" : "等待用途锁且未写入"}时取消，不承诺未消耗，也不沿用中断任务`, async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  let finish!: (value: boolean) => void;
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_key: string, _options: unknown, callback: () => boolean) => {
      const value = stored ? callback() : false;
      return new Promise<boolean>(resolve => { finish = () => resolve(value); });
    },
  } });
  h.get("btn-tuning-verify").click(); await until(() => Boolean(finish));
  const ledger = h.storage.get("quat-tuning-seen-v1");
  assert.equal(h.api.state().holdoutUsed, false);
  h.get("btn-tuning-cancel").click(); finish(false); await setImmediate();
  assert.equal(h.storage.get("quat-tuning-seen-v1"), ledger);
  assert.doesNotMatch(h.api.state().status, /留出尚未登记使用|留出未使用/, "holdoutUsed=false不是用途未消耗的证据");
  assert.match(h.api.state().status, /已用.*不可重用|不得重用/);
  assert.equal(worker.terminated, true); assert.equal(h.get("btn-tuning-verify").hidden, true, "中断复算不可继续验证");
  assert.equal(h.get("btn-ai-request").hidden, true, "中断复算不可继续追加候选");
}));

test("用途登记不可写时不能声称留出未使用，且须重新本地对照", async () => panel(async h => {
  const worker = await h.start(); h.complete(worker);
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async () => { throw new Error("storage unavailable"); } } });
  h.get("btn-tuning-verify").click(); await until(() => /调参失败/.test(h.api.state().status));
  assert.doesNotMatch(h.api.state().status, /留出尚未登记使用|留出未使用/);
  assert.match(h.api.state().status, /重新(?:运行)?本地对照/);
  assert.equal(h.get("btn-tuning-verify").hidden, true);
}));
