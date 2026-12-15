import assert from "node:assert/strict";
import { register } from "tsx/esm/api";
import { compareTrace, solveSchedule } from "./trace-contract.mjs";

const ids = ["pure", "comp", "mahony", "madg", "kalman"];
const schedule = solveSchedule(20, 500);
const frames = () => schedule.map(({ t, dt }, i) => ({
  t, dt, quats: ids.map(() => ({ w: 1, x: 0, y: 0, z: 0 })), aligned: i === 9,
  raw: { gyro: [1, 2, 3], accel: [0, 0, 9.8], mag: [30, 0, 40] },
  consumed: { accel: [0, 0, 9.8], mag: [25, 0, 40] },
}));
const events = () => ({ alignTimes: [0.02], eventCounts: { align: 1 } });
const compare = (a, b, opts = {}) => compareTrace(a, b, ids, 0.04, 20, { schedule, leftEvents: events(), rightEvents: events(), ...opts });
assert.equal(compare(frames(), frames()).ok, true);
const cases = [
  ["双方错误dt", (a, b) => { a[5].dt = b[5].dt = 900; }],
  ["双方错误排程", (a, b) => { a[5].t = b[5].t = 0.011; }],
  ["双方删内部帧", (a, b) => { a.splice(5, 1); b.splice(5, 1); }],
  ["null帧", (a) => { a[5] = null; }],
  ["缺姿态", (a) => { delete a[5].quats; }],
  ["NaN首时刻", (a) => { a[0].t = NaN; }],
  ["非单位q", (a) => { a[0].quats[0].w = 2; }],
  ["双方丢事件标记", (a, b) => { a[9].aligned = b[9].aligned = false; }],
  ["输入NaN", (a) => { a[0].raw.gyro[0] = NaN; }],
  ["消费值变化", (a) => { a[0].consumed.mag[0] = 20; }],
];
for (const [name, mutate] of cases) {
  const a = frames(); const b = frames(); mutate(a, b);
  assert.equal(compare(a, b).ok, false, name);
}
assert.equal(compare(frames(), frames(), { rightEvents: { alignTimes: [], eventCounts: {} } }).ok, false);
assert.equal(compareTrace(frames(), frames(), ids.map(() => "pure"), 0.04, 20).ok, false);
console.log(`[PASS] 独立trace判定 — 正向fixture及${cases.length + 2}类坏结构/双侧错误/事件丢失反例`);

// A7：按 main.stepSim 的顺序独立推进。500 Hz 采样、125 Hz 解算，末尾另留 3 个未解算的世界步。
register();
const { defaultExperimentConfig } = await import("../src/core/experiment-config.ts");
const { buildArchive, parseArchive } = await import("../src/core/experiment-archive.ts");
const { World } = await import("../src/core/world.ts");
const { scenarios } = await import("../src/core/scenarios.ts");
const { createEstimators } = await import("../src/estimators/index.ts");
const { SolveLoop } = await import("../src/core/solve-loop.ts");
const { DEG, qAngleBetween } = await import("../src/core/quat.ts");
const { applyTuning, RUN_H, runExperiment, runTrace } = await import("../src/core/runner.ts");
const worldSteps = 2003;
const base = defaultExperimentConfig();
base.seed = 77123;
base.imu.gyroBiasDps = 3;
base.durationSec = worldSteps * RUN_H;
base.solveRateHz = 125;
const expected = solveSchedule(worldSteps, base.solveRateHz);

function onlineFrames(cfg) {
  const world = new World(scenarios[cfg.scenario], cfg.seed);
  const ests = createEstimators();
  for (const e of ests) { applyTuning(e, cfg.estimators[e.id]); e.reset(); }
  const out = [];
  const loop = new SolveLoop({
    estimators: ests, solveRateHz: cfg.solveRateHz, magEnabled: cfg.estimators.comp.magEnabled,
    calibrate: { mag: v => v, accel: v => v }, autoCoarseAlign: cfg.autoCoarseAlign,
    onSolve: ({ t, dt, aligned, sample, accel, mag }) => out.push({
      t, dt, aligned, quats: ests.map(e => ({ ...e.q })), raw: sample, consumed: { accel, mag },
    }),
  });
  for (let i = 0; i < worldSteps; i++) {
    const feedback = cfg.closedLoop && cfg.feedbackSource !== "truth" ? ests.find(e => e.id === cfg.feedbackSource).q : undefined;
    const sample = world.step(RUN_H, cfg.imu, feedback);
    loop.step(sample, RUN_H, world.t);
  }
  return out;
}

function checkFeedback(closedLoop, feedbackSource) {
  const cfg = { ...base, closedLoop, feedbackSource };
  const online = onlineFrames(cfg);
  const archive = buildArchive(cfg, {
    elapsedSec: cfg.durationSec, dataSource: "模拟", reference: "groundTruth", finishedAtIso: "2026-11-03T00:00:00.000Z", metrics: [],
  });
  const restored = parseArchive(JSON.parse(JSON.stringify(archive)));
  assert.ok(restored.ok);
  const trace = runTrace(restored.config);
  const run = runExperiment(restored.config);
  assert.ok(Math.abs(trace.endSec - cfg.durationSec) < 1e-9);
  assert.equal(run.termination.lastSolveSec, trace.steps.at(-1).t);
  assert.ok(Math.abs(run.termination.pendingTailSec - 3 * RUN_H) < 1e-9);
  const result = compareTrace(online, trace.steps, trace.estimatorIds, run.termination.lastSolveSec, expected.length, { schedule: expected });
  const final = Math.max(...ids.map((id, k) => qAngleBetween(online.at(-1).quats[k], run.finalQuats[id]) * DEG));
  assert.ok(result.ok && result.maxStepDiff <= 0.001 && final <= 0.001,
    `closedLoop=${closedLoop} source=${feedbackSource} ${result.reason}，统计路径终态最大差 ${final}°`);
  console.log(`[PASS] A7 closedLoop=${closedLoop} source=${feedbackSource} ${result.compared} 解算帧 × 5，最大差 ${result.maxStepDiff}°`);
  return trace.steps;
}

const open = checkFeedback(false, "pure");
const closed = checkFeedback(true, "pure");
const mahony = checkFeedback(true, "mahony");
assert.deepEqual(checkFeedback(true, "truth"), open, "真值反馈应等价于关闭闭环");
for (const other of [open, mahony]) {
  const diff = qAngleBetween(closed.at(-1).quats[0], other.at(-1).quats[0]) * DEG;
  assert.ok(diff > 1, `纯积分闭环应能与关环及换源区分，实测仅差 ${diff}°`);
}
for (const scenario of ["constantAccel", "coordinatedTurn"]) {
  const cfg = { ...base, scenario, feedbackSource: "pure", closedLoop: true };
  assert.equal(runExperiment(cfg).config.closedLoop, false, `${scenario} 结果应明确禁用闭环`);
  assert.deepEqual(runTrace(cfg).steps, runTrace({ ...cfg, closedLoop: false }).steps);
}
