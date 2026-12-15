/**
 * B 阶段「工作模式 / 教材往返 / 曲线时间窗」契约（Node，无浏览器）：
 *  1. 三个模式与面板目标对齐；默认显示完整工作台，学习模式能走完引导；
 *  2. 教材实验链接指向真实实验，返回按钮默认隐藏；
 *  3. RollingChart 放大到 10 s 只改显示窗，环形缓冲与样本数不变，恢复 30 s 后窗口还原。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { createEstimators } from "../src/estimators";
import { EXPERIMENTS } from "../src/ui/experiments";
import { RollingChart } from "../src/ui/chart";
import { mountWorkspaceTools, WORKSPACE_PANELS } from "../src/ui/workspace-ui";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const workspace = readFileSync(new URL("../src/ui/workspace-ui.ts", import.meta.url), "utf8");

const panelIds = [...html.matchAll(/id="sec-([a-z]+)"/g)].map(match => match[1]);

test("工作模式只引用真实面板，默认保留完整工作台", () => {
  const group = html.match(/<div class="workspace-switch"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(group, "缺少工作模式分组");
  const names = [...group![1].matchAll(/data-workspace="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(names, ["learn", "experiment", "analyze"]);
  for (const name of names) assert.match(group![1], new RegExp(`data-workspace="${name}"[^>]*aria-pressed="false"`));
  assert.ok(group![1].includes("完整工作台"));
  assert.doesNotMatch(main, /setWorkspace\("experiment", false\)/);
  assert.ok(panelIds.length >= 13);
  const known = new Set(panelIds);
  const modes = WORKSPACE_PANELS;
  for (const [mode, ids] of Object.entries(modes)) {
    assert.equal(new Set(ids).size, ids.length, `${mode} 的面板目标不能重复`);
    for (const id of ids) assert.ok(known.has(id), `${mode} 引用了不存在的面板 ${id}`);
  }
  assert.deepEqual(Object.keys(modes), ["learn", "experiment", "analyze"]);
  const steps = JSON.parse(readFileSync(new URL("../public/data/tour.json", import.meta.url), "utf8"));
  for (const { panel } of steps) if (panel) assert.ok(modes.learn.includes(panel), `学习模式下无法查看课程分区 ${panel}`);
  assert.ok(modes.experiment.includes("challenge"), "实验模式必须能在调参后直接结算挑战");
  assert.ok(modes.experiment.includes("magcal"), "实验模式必须可达磁力计校准");
});

test("教材实验链接与返回入口有真实目标和初始隐藏态", () => {
  const link = html.match(/<a href="([^"]+)" data-doc-experiment="(\w+)">([^<]+)<\/a>/);
  assert.ok(link, "缺少教材实验链接");
  const [, href, id] = link;
  assert.ok(EXPERIMENTS.some(spec => spec.id === id), `${id} 不是真实实验`);
  assert.ok(documentId(html, href.slice(1)), `${href} 所在元素不在文档内`);
  assert.match(html, /<button id="btn-doc-return"[^>]*class="btn hidden"/);
  assert.match(workspace, /docExperimentReturn = source;/);
  assert.match(workspace, /void deps\.catalogsReady\.then/);
  assert.doesNotMatch(main, /next === "analyze"[\s\S]{0,240}setReviewCapture\(true\)/);
  assert.match(main, /import\("\.\/ui\/workspace-ui"\)/);
});

test("教材第 10 题：装载拒绝时原地提示，成功后才切换并保留实验视图", async t => {
  const host = globalThis as any;
  const previous = host.document;
  t.after(() => { if (previous === undefined) delete host.document; else host.document = previous; });
  const actions: string[] = [];
  const dataset = { workspace: "learn" };
  const button = {
    addEventListener() {}, classList: { remove: () => actions.push("显示返回") }, focus: () => actions.push("聚焦"),
  };
  host.document = {
    body: { dataset }, querySelectorAll: () => [],
    getElementById: (id: string) => id === "btn-doc-return" || id === "workspace-note" ? button : null,
  };
  const link = { getBoundingClientRect: () => ({ top: 42 }), closest: () => null } as unknown as HTMLElement;
  let reject = true;
  const tools = mountWorkspaceTools({
    catalogsReady: Promise.resolve(), charts: [], docTrail: [], courseStep: () => undefined,
    setSectionOpen() {}, async ensureDiagnostics() {}, showDocPage() {}, getDocPage: () => "labs", docScroller: () => link,
    async applyExperimentById(id) {
      await Promise.resolve();
      actions.push(id);
      if (reject) throw new Error("步距无法还原 imu-gyro-bias");
      return EXPERIMENTS.find(spec => spec.id === id)!.view;
    },
    toast: msg => actions.push(msg), setDocsOpen: open => actions.push(`教材${open}`), showView: view => actions.push(view),
  });
  async function open(id: string) {
    actions.length = 0;
    tools.openExperiment(id, link, "labs");
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  await open("gyroSaturation");
  assert.deepEqual(actions, ["gyroSaturation", "步距无法还原 imu-gyro-bias"]);
  assert.equal(dataset.workspace, "learn");
  reject = false;
  await open("gyroSaturation");
  assert.deepEqual(actions, ["gyroSaturation", "教材false", "attitude", "显示返回", "聚焦"]);
  assert.equal(dataset.workspace, "experiment");
  await open("proj");
  assert.deepEqual(actions, ["proj", "教材false", "quat", "显示返回", "聚焦"]);
});

function documentId(text: string, id: string): string | undefined {
  const at = text.indexOf(`id="${id}"`);
  return at >= 0 ? text.slice(Math.max(0, at - 260), at + 80) : undefined;
}

function chartCanvas(t: TestContext) {
  const host = globalThis as any;
  const previousWindow = host.window;
  const previousObserver = host.ResizeObserver;
  host.window = host;
  let resize: () => void;
  host.ResizeObserver = class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
  };
  t.after(() => {
    if (previousWindow === undefined) delete host.window; else host.window = previousWindow;
    if (previousObserver === undefined) delete host.ResizeObserver; else host.ResizeObserver = previousObserver;
  });
  const bStrokes: number[][] = [];
  let dashed = false;
  let paths: number[][] = [];
  const noop = () => undefined;
  const ctx = {
    setTransform: noop, clearRect: noop, fillText: noop,
    setLineDash(dash: number[]) { dashed = dash.join() === "5,3"; },
    beginPath() { paths = []; },
    moveTo(x: number) { paths.push([x]); },
    lineTo(x: number) { paths[paths.length - 1].push(x); },
    stroke() { if (dashed) bStrokes.push(...paths.filter(xs => xs.length > 1)); },
  };
  const canvas = { clientWidth: 400, clientHeight: 160, getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { canvas, bStrokes, resize: () => resize() };
}

test("暂停折叠时缩放不消耗重绘，原尺寸展开后按新窗口只画一次", t => {
  const { canvas, bStrokes, resize } = chartCanvas(t);
  const chart = new RollingChart(canvas, [{ label: "B", color: "#aaa", dash: [5, 3] }]);
  for (const time of [0, 20, 25, 30]) chart.push(time, [time]);
  resize();
  const before = chart.size.draws;
  const digest = chart.contentDigest();
  bStrokes.length = 0;
  Object.assign(canvas, { clientHeight: 0 });
  resize();
  chart.setWindowSec(10);
  assert.equal(chart.size.draws, before);
  Object.assign(canvas, { clientHeight: 160 });
  resize();
  assert.deepEqual(bStrokes, [[44, 218, 392]]);
  chart.render();
  assert.equal(chart.size.draws, before + 1);
  assert.equal(chart.contentDigest(), digest);
});

test("10 / 30 s 窗口按绘图区边缘和中点取时，切窗保留历史样本和摘要", t => {
  const { canvas } = chartCanvas(t);
  const chart = new RollingChart(canvas, [{ label: "A", color: "#fff" }, { label: "B", color: "#aaa" }]);
  for (let i = 1; i <= 30 * 25; i++) chart.push(i / 25, [i, NaN]);
  const before = chart.size;
  const digest = chart.contentDigest();
  for (const seconds of [10, 30]) {
    chart.setWindowSec(seconds);
    assert.deepEqual(chart.timeRange(), { t0: 30 - seconds, t1: 30 });
    assert.deepEqual([0, 44, 218, 392, 400].map(x => chart.timeAtX(x, canvas.clientWidth)),
      [30 - seconds, 30 - seconds, 30 - seconds / 2, 30, 30]);
    assert.equal(chart.size.count, before.count);
    assert.equal(chart.size.cap, before.cap);
    assert.deepEqual(chart.sampleAt(1), { t: 1, values: [25, NaN] });
    assert.equal(chart.contentDigest(), digest);
  }
});

test("B 组关闭时摘要有限、可重复，能区分缺失、零和 A 组数值变化", t => {
  const { canvas } = chartCanvas(t);
  const chart = new RollingChart(canvas, [{ label: "A", color: "#fff" }, { label: "B", color: "#aaa" }]);
  chart.setVisible([true, false]);
  function digest(a: number, b: number) {
    chart.clear();
    chart.push(1, [a, b]);
    return chart.contentDigest();
  }
  const missing = digest(1, NaN);
  assert.ok(Number.isFinite(missing));
  assert.equal(digest(1, NaN), missing);
  assert.notEqual(digest(1, 0), missing);
  assert.notEqual(digest(2, NaN), missing);
});

test("B 组开启后实际绘制各条虚线，缩放和显隐不改动曲线内容", t => {
  const { canvas, bStrokes } = chartCanvas(t);
  const a = createEstimators();
  const b = a.filter(e => e.id !== "pure").map(e => ({ label: `${e.label} ·B`, color: e.color, dash: [5, 3] }));
  const chart = new RollingChart(canvas, [...a, ...b]);
  const mask = (on: boolean) => [...a.map(() => true), ...b.map(() => on)];
  chart.setVisible(mask(false));
  chart.push(0, [...a.map(() => 1), ...b.map(() => NaN)]);
  for (const time of [20, 25, 30]) chart.push(time, [...a.map(() => 1), ...b.map((_, i) => time + i)]);
  chart.render();
  assert.deepEqual(bStrokes, []);
  const digest = chart.contentDigest();
  assert.ok(Number.isFinite(digest));
  chart.setWindowSec(10);
  chart.setVisible(mask(true));
  assert.equal(bStrokes.length, 4);
  for (const xs of bStrokes) assert.deepEqual(xs, [44, 218, 392]);
  chart.setWindowSec(30);
  assert.equal(bStrokes.length, 8);
  assert.equal(chart.contentDigest(), digest);
});

test("在线分叉重开 B 组后，虚线不跨越关闭期间的缺测样本", t => {
  const { canvas, bStrokes } = chartCanvas(t);
  const chart = new RollingChart(canvas, [{ label: "A", color: "#fff" }, { label: "B", color: "#aaa", dash: [5, 3] }]);
  chart.push(10, [1, 2]);
  chart.push(15, [1, 3]);
  chart.push(20, [1, NaN]);
  chart.push(25, [1, 4]);
  chart.push(30, [1, 5]);
  chart.render();
  assert.deepEqual(bStrokes, [[160, 218], [334, 392]]);
});

test("时间窗按钮和图例隐藏都有非颜色状态", () => {
  assert.match(html, /<button[^>]+id="btn-chart-zoom"[^>]*aria-pressed="false"/);
  assert.match(workspace, /button\.setAttribute\("aria-pressed", String\(zoomed\)\);/);
  assert.match(main, /chip\.setAttribute\("aria-pressed", String\(on\)\);/);
  assert.match(main, /chip\.title = on \?/);
});
