import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { buildArchive } from "../src/core/experiment-archive";
import { parseImuCsv } from "../src/core/replay";
import { compareSettings, parseHistory, rerunMetrics } from "../src/core/experiment-history";
import { openHistory, replayLabel } from "../src/ui/experiment-history";
import { validateExperimentReport } from "../src/core/experiment-report";

const cfg = defaultExperimentConfig();
cfg.seed = 24301;
cfg.durationSec = 4.006;
cfg.solveRateHz = 125;
cfg.closedLoop = true;
cfg.feedbackSource = "pure";
const metrics = await rerunMetrics(cfg, () => false);
assert.equal(metrics.length, 5);
assert.ok(metrics.every(m => m.n === 100 && Number.isFinite(m.rmse)));
const archive = buildArchive(cfg, { elapsedSec: cfg.durationSec, dataSource: "模拟", reference: "groundTruth",
  finishedAtIso: new Date().toISOString(), metrics });
const record = { archive, build: "candidate", note: "第一轮", log: "" };
const second = structuredClone(record);
second.archive.config.estimators.mahony.params.kp = 3.25;
second.note = "第二轮";
const [a, b] = parseHistory(JSON.stringify([record, second]));
assert.equal(b.note, "第二轮");
assert.equal(a.archive.restore, "config-only");
assert.deepEqual(await rerunMetrics(a.archive.config, () => false), a.archive.run.metrics);
assert.deepEqual(compareSettings(a.archive.config, b.archive.config), [["estimators.mahony.params.kp", String(cfg.estimators.mahony.params.kp), "3.25"]]);
await assert.rejects(rerunMetrics(cfg, () => true), /取消/);
assert.deepEqual(parseHistory(null), []);
for (const bad of ["", "null", "{}", "[{}]", JSON.stringify([{...record, note: 2}]),
  JSON.stringify([{ ...record, archive: { ...archive, restore: "full" } }]),
  JSON.stringify([{ ...record, archive: { ...archive, run: undefined } }])]) assert.throws(() => parseHistory(bad));
const rows = ["t_ms,gx,gy,gz,ax,ay,az", ...Array.from({length: 23}, (_, i) => `${1000 + i * 10},1,0,0,0,0,9.8`)];
const cut = parseImuCsv([...rows, "# comment", "", "bad"].join("\n"), 20);
assert.equal(cut.frames.length, 20);
assert.equal(cut.discarded, 4);
assert.equal(cut.truncated, true);
assert.equal(cut.frames[19].tMs, 1190);
assert.equal(parseImuCsv([...rows, "", "# comment"].join("\n"), 23).discarded, 0);
for (const fields of [{ ab: 1 }, { abAligned: 1 }, { replay: "?" }, { steps: [] }, { steps: { a: 0 } }]) {
  assert.throws(() => parseHistory(JSON.stringify([{ ...record, ...fields }])));
}

// 对准可能落在两个解算步之间，按对准事件记 B；校准只统计实际消费的子步。
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
assert.match(main, /function onAlignDefault\(\): void \{\s*abAligned \|\|= abState.on;/);
assert.match(main, /onAlign: onAlignDefault,\s*onSolve: onSolveDefault/);
assert.match(main, /if \(replayActive\(\)\) \{\s*replayModes.add\(replayState.applyCalibration\)/);
assert.match(main, /solveLoop.reset\(\);\s*abAligned = false;\s*replayModes.clear\(\);\s*lastReplayBypass = undefined;/);
assert.match(main, /ab: abState.on, abAligned,\s*replay: replayActive\(\) \? replayLabel\(replayState.imuCalibrated, replayModes\)/);

// #13、#18：隔离主入口，执行真实解算回调、历史快照和换源清理，避免用手拼档案掩盖配置错误。
const functions = ["replayActive", "calibrationBypassed", "currentExperimentConfig", "buildArchive", "onSolveDefault", "stopReplayData"];
const code = [
  main.slice(main.indexOf("let abAligned ="), main.indexOf("function resetSim(")),
  ...functions.map(name => main.match(new RegExp(`^function ${name}\\([^]*?^}`, "m"))![0]),
  `({ ${main.match(/snapshot: \(\) => \(\{ archive: buildArchive\([^]*?(?=\s*restore: config =>)/)![0]}
    currentExperimentConfig, onSolveDefault, stopReplayData })`,
].join("\n");
const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const applied = (c: typeof cfg) => [c.magCalibrationApplied, c.accelCalibrationApplied];
for (const initial of [true, false]) {
  const replayState = { frames: [1], fileName: "raw.csv", imuCalibrated: false, applyCalibration: initial };
  const api = runInNewContext(js, {
    replayState, replayLabel, replayTruth: { at: () => null }, replayPlayer: { clear() {} }, updateReplayStatus() {},
    state: { real: true, source: cfg.feedbackSource }, abState: { on: false }, BUILD_IDENTITY: { buildId: "test" },
    lastSolveInput: {}, solveRunId: 1, stepIns() {}, logAcc: 0, LOG_DT: 1, diagnosticsApi: null,
    experimentConfig: cfg, defaultExperimentConfig, scenarioSelect: { value: cfg.scenario }, imuParams: cfg.imu,
    solveState: { hz: 125 }, solveLoop: { reset() {}, autoCoarseAlign: true }, steadyFromSec: null,
    world: { manual: { rollDeg: 0, pitchDeg: 0, yawDeg: 0 } }, currentMagCalModel: () => "diag",
    magCalState: { applied: true, cal: { offset: [1, 0, 0], scale: [1, 1, 1], field: 50, residual: 0, count: 20, kind: "diag" } },
    accelCalState: { applied: true, cal: { M: [1, 0, 0, 0, 1, 0, 0, 0, 1], bias: [0.01, 0, 0],
      rmse: [0, 0, 0], count: 6, faces: ["+x", "-x", "+y", "-y", "+z", "-z"] } },
    ests: metrics, tuningOf: ({ id }: { id: keyof typeof cfg.estimators }) => cfg.estimators[id],
    metricsA: metrics.map(m => ({ summary: () => m })), buildArchiveObject: buildArchive,
    dataSourceLabel: () => replayState.frames.length ? "离线回放" : "真实串口", currentReferenceKind: () => "mahony",
    $: () => ({}), document: { getElementById: () => null },
  });
  const solve = () => api.onSolveDefault({ sample: { gyro: [], accel: [], mag: [] }, accel: [], mag: [], t: 1, dt: 0.01 });
  const snapshot = () => parseHistory(JSON.stringify([{ ...api.snapshot(), note: "" }]))[0];
  solve();
  replayState.applyCalibration = !initial; // 暂停或播完后只改开关，未再解算。
  const paused = snapshot();
  assert.equal(paused.log, "raw.csv");
  assert.equal(paused.replay, initial ? "按当前校准" : "旁路校准");
  assert.deepEqual(applied(paused.archive.config), [initial, initial], "历史应保留实际消费的校准模式");
  assert.deepEqual(applied(api.currentExperimentConfig(10)), [!initial, !initial], "调参仍用实时开关");
  solve();
  replayState.applyCalibration = initial;
  const mixed = snapshot();
  assert.equal(mixed.replay, "中途切换校准");
  assert.deepEqual(applied(mixed.archive.config), [!initial, !initial]);
  api.stopReplayData();
  assert.equal(replayState.fileName, "");
  const serial = snapshot();
  assert.equal(serial.log, "真实串口"); assert.equal(serial.replay, "");
  assert.deepEqual(applied(serial.archive.config), [true, true]);
}
assert.match(main, /sourceIntent = "serial";[^{}]*if \(replayActive\(\)\) \{\s*stopReplayData\(\);/);

// 只替代 DOM、存储和锁，走真实的打开、保存、切换、恢复与导出处理器。
const ui: Record<string, any> = {};
const cells: { textContent: string }[] = [];
const row = { append() {}, insertCell() { const cell = { textContent: "" }; cells.push(cell); return cell; } };
const section = () => ({ insertRow: () => row });
const dialog = ui["history-dialog"] = { open: false as boolean, showModal() { this.open = true; }, close() { this.open = false; } };
ui["history-table"] = { replaceChildren() { cells.length = 0; }, createTHead: section, createTBody: section };
const slider = ui["mahony-kp"] = { id: "mahony-kp", step: "0.001", min: "0.05", max: "5", value: "1.123" };
const box = { value: slider.step };
const get = (id: string) => ui[id] ??= { id, value: "", step: "1", replaceChildren() {}, add() {} };
const browser: { experimentStore?: Window["experimentStore"] } = {};
let saved: string | null = null, file = "", error = "";
const locks = { request: async (_: string, fn: () => unknown) => fn() };
const nav = { userAgent: "Chrome/123", locks: locks as typeof locks | undefined };
for (const [key, value] of Object.entries({
  window: browser, navigator: nav, document: { getElementById: get, createElement: () => ({}), querySelector: () => box },
  Option: class {}, confirm: () => true, location: { port: "8787" }, __DESKTOP__: true,
  localStorage: { getItem: () => saved, setItem: (_: string, json: string) => { saved = json; } },
})) Object.defineProperty(globalThis, key, { configurable: true, value });
let draft = { ...record, ab: true, abAligned: false, replay: "" };
const open = () => openHistory({
  snapshot: () => draft, download: text => { file = text; },
  restore: () => { assert.equal(slider.step, "0.001"); assert.equal(box.value, slider.step); return error; },
});
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const save = get("history-save"), status = get("history-status"), note = get("history-note"), run = get("history-run");
open(); await tick(); assert.equal(save.disabled, false);
note.value = "新笔记"; await save.onclick();
const [stored] = parseHistory(saved);
assert.equal(stored.steps?.[slider.id], 0.001);
// #12：A 单独对准后才打开 B，保存时即使开启自动粗对准，也可以重跑 A。
assert.equal(stored.ab, true); assert.equal(stored.abAligned, false);
assert.equal(run.disabled, false, "已明确本轮没有共同粗对准");
assert.doesNotMatch(status.textContent, /A\/B.*粗对准/);
get("history-export").onclick(); assert.equal(validateExperimentReport(JSON.parse(file)).fromHistory, true);
slider.step = box.value = "0.05"; error = "无法恢复"; get("history-restore").onclick();
assert.equal(status.textContent, error); assert.equal(slider.step, "0.05"); assert.equal(box.value, slider.step);
error = ""; get("history-restore").onclick(); assert.equal(dialog.open, false); assert.equal(slider.step, "0.001");
// #12：模拟 3.6 s 关 B、4 s 保存时的快照。当前开关和本轮共同对准是两件事。
draft = { ...draft, ab: false, abAligned: true, archive: structuredClone(archive) };
draft.archive.config.seed = 8;
draft.archive.config.durationSec = draft.archive.run.elapsedSec = 4;
open(); await tick(); await save.onclick(); dialog.close(); open(); await tick();
assert.equal(parseHistory(saved)[0].ab, false);
assert.equal(run.disabled, true); assert.match(status.textContent, /A\/B.*粗对准/);
assert.ok(cells.some(c => c.textContent.includes("关闭 · 本轮曾共同粗对准")));
get("history-export").onclick(); assert.match(file, /无法独立重跑 A/);
draft.abAligned = false; await save.onclick(); assert.equal(run.disabled, false);

// #13：实际消费过两种模式，即使切回初值，历史和导出都要保留切换事实。
const modes = new Set([true]);
assert.equal(replayLabel(false, modes), "按当前校准");
modes.add(false); modes.add(true);
draft = { ...draft, replay: replayLabel(false, modes), log: "raw.csv" };
await save.onclick(); assert.equal(parseHistory(saved)[0].replay, "中途切换校准");
assert.ok(cells.some(c => c.textContent.includes("回放按帧 · 中途切换校准")));
get("history-export").onclick(); assert.match(file, /中途切换校准.*最后一次解算/);
modes.clear(); modes.add(false);
assert.equal(replayLabel(null, modes), "旁路校准"); assert.equal(replayLabel(true, modes), "已校准");
dialog.close();
const replayJson = JSON.stringify([{ ...record, replay: "旁路校准", log: "a.csv" }]);
saved = replayJson; nav.locks = undefined; open(); await tick();
assert.equal(save.disabled, true); assert.match(status.textContent, /只读/); assert.equal(run.disabled, true);
assert.match(cells.map(c => c.textContent).join(""), /回放按帧.*旁路校准/);
await save.onclick(); assert.equal(saved, replayJson); dialog.close();
nav.locks = locks;
// 旧记录缺 abAligned，只有开启 A/B 且未关闭自动粗对准时才保守禁用。
const legacy = { ...stored, abAligned: undefined };
saved = JSON.stringify([legacy]);
open(); await tick(); assert.equal(run.disabled, true); assert.match(status.textContent, /A\/B.*粗对准/); dialog.close();
saved = JSON.stringify([{ ...legacy, archive: { ...archive, config: { ...cfg, autoCoarseAlign: false } } }]);
open(); await tick(); assert.equal(run.disabled, false, "关闭自动粗对准时 A 组可以单独重跑"); dialog.close();
nav.userAgent = "Electron/40"; open(); await tick();
assert.equal(save.disabled, true); assert.match(status.textContent, /存储桥/); dialog.close();

let finish!: (s: string) => void, fail!: (e: Error) => void;
const pending = () => new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
browser.experimentStore = { read: pending, append: pending };
open(); const oldFail = fail; dialog.close(); open();
oldFail(new Error("旧读取失败")); await tick(); assert.match(status.textContent, /正在读取/);
finish(JSON.stringify([record])); await tick(); assert.equal(save.disabled, false);
const saving = save.onclick(), oldSave = finish;
dialog.close(); open(); note.value = "保留新草稿";
oldSave(replayJson); await saving;
assert.equal(save.disabled, true); assert.equal(note.value, "保留新草稿"); assert.match(status.textContent, /正在读取/);
finish(JSON.stringify([record])); await tick();
const running = run.onclick(); dialog.close(); open(); finish(replayJson); await running; await tick();
assert.equal(run.disabled, true); assert.match(status.textContent, /外部数据/);
console.log("[PASS] 实验历史往返、闭环重跑、坏档、步距事务、A/B、回放、无锁、桌面桥与重开隔离");
