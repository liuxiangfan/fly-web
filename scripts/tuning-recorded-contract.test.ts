import assert from "node:assert/strict";
import test from "node:test";
import { defaultExperimentConfig, initialAttitudeOf, type ExperimentConfig } from "../src/core/experiment-config";
import { World } from "../src/core/world";
import { scenarios } from "../src/core/scenarios";
import type { ReplayFrame } from "../src/core/replay";
import { qAngleBetween, qFromEuler, DEG, type Quat, type V3 } from "../src/core/quat";
import { applyTuning, MetricAccumulator, runExperiment, runExperimentDetailed } from "../src/core/runner";
import { runRecordedExperiment, type RecordedDataset } from "../src/core/tuning-recorded";
import { assessKalmanCandidate, evaluateHoldout, metricOf, pairDelta, selectLockedCandidate } from "../src/core/tuning-score";
import { SolveLoop } from "../src/core/solve-loop";
import { KalmanEstimator, createEstimators } from "../src/estimators";
import { parseImuCsv } from "../src/core/replay";

const SHA = "a".repeat(64);
function framesOf(config: ExperimentConfig, steps: number, h = 0.002, negateTruth = false): ReplayFrame[] {
  const world = new World(scenarios[config.scenario] ?? scenarios.hover, config.seed);
  const frames: ReplayFrame[] = [];
  // 首帧是 0dt 占位；后续帧对应仿真 runner 的第 1..steps 个真实采样。
  frames.push({
    tMs: 0, gyroDps: [0, 0, 0], accelMs2: [0, 0, 9.80665], magUt: [30, 0, 40],
    hasMag: true, gyroValid: true, accelValid: true, qTrue: { ...world.q },
  });
  for (let i = 1; i <= steps; i++) {
    const sample = world.step(h, config.imu);
    const q = negateTruth ? (Object.fromEntries(Object.entries(world.q).map(([k, v]) => [k, -v])) as unknown as Quat) : world.q;
    frames.push({
      tMs: i * h * 1000, gyroDps: [...sample.gyro.map(v => v * DEG)] as [number, number, number],
      accelMs2: [...sample.accel] as [number, number, number], magUt: [...sample.mag] as [number, number, number],
      hasMag: true, gyroValid: true, accelValid: true, qTrue: { ...q },
    });
  }
  return frames;
}
function dataset(frames: ReplayFrame[], overrides: Partial<RecordedDataset> = {}): RecordedDataset {
  return { id: "log", sha256: SHA, role: "search", frames, parseComplete: true, imuCalibrated: false, hasTruth: frames.every(f => Boolean(f.qTrue)), rejectedRows: 0, ...overrides };
}
function configAt(durationSec: number): ExperimentConfig {
  const config = defaultExperimentConfig();
  config.scenario = "hover";
  config.durationSec = durationSec;
  config.solveRateHz = 500;
  config.initialAttitude = { kind: "level" };
  return config;
}

test("CSV恰达帧上限后的空行和注释不是截断，未处理数据仍拒绝评分", async () => {
  const text = ["t_s,gx,gy,gz,ax,ay,az", ...Array.from({ length: 20 }, (_, i) => `${i * 0.02},0,0,0,0,0,9.80665`)].join("\n");
  for (const tail of ["", "\n", "\n  \n# end\n"]) {
    const parsed = parseImuCsv(text + tail, 20);
    assert.equal(parsed.frames.length, 20);
    assert.equal(parsed.truncated, false);
    const run = await runRecordedExperiment(configAt(0.38), dataset(parsed.frames, { hasTruth: false, parseComplete: !parsed.truncated }));
    assert.equal(run.recordedStats.consumedFrames, 20);
  }
  for (const tail of ["\n0.4,0,0,0,0,0,9.80665", "\n# end\nbad,row"]) {
    const parsed = parseImuCsv(text + tail, 20);
    assert.equal(parsed.truncated, true);
    await assert.rejects(runRecordedExperiment(configAt(0.38), dataset(parsed.frames, { hasTruth: false, parseComplete: !parsed.truncated })), /未完整解析/);
  }
});

test("日志复算与同一仿真 runner 的 Mahony 终态一致，源帧全部消费", async () => {
  const h = 0.002, steps = 400;
  const config = configAt(steps * h);
  const frames = framesOf(config, steps, h);
  const recorded = await runRecordedExperiment(config, dataset(frames));
  const simulated = runExperiment(config);
  const recordedQ = recorded.finalQuats.mahony;
  const simulatedQ = simulated.finalQuats.mahony;
  assert.ok(qAngleBetween(recordedQ, simulatedQ) * DEG < 1e-8, `终态差 ${qAngleBetween(recordedQ, simulatedQ) * DEG}°`);
  assert.equal(recorded.termination.reason, "completed");
  assert.equal(recorded.recordedStats.frames, frames.length);
  assert.equal(recorded.recordedStats.consumedFrames, frames.length);
  assert.ok(recorded.recordedStats.maxSubstepSec <= 0.05 + 1e-12);
  assert.ok(Math.abs(recorded.recordedStats.durationSec - steps * h) < 1e-9);
  assert.equal(recorded.metrics.length, 1);
  assert.equal(recorded.metrics[0].id, "mahony");
  assert.ok(Number.isFinite(recorded.metrics[0].steadyRmse));
  assert.ok(recorded.metrics[0].rmse < 20, `短窗口 Mahony RMSE=${recorded.metrics[0].rmse}`);
});

test("实录 Madgwick 终态与同一仿真一致，静止统计只能被对应算法读取", async () => {
  const steps = 200;
  const config = configAt(steps * 0.002);
  config.estimators.madg.params.beta = 0.23;
  const input = dataset(framesOf(config, steps));
  const madg = await runRecordedExperiment(config, input, { framesPerSlice: input.frames.length }, "madg");
  const mahony = await runRecordedExperiment(config, input, { framesPerSlice: input.frames.length });
  const simulated = runExperiment(config);
  assert.deepEqual(madg.metrics.map(m => m.id), ["madg"]);
  assert.equal(madg.recordedStats.estimator, "madg");
  assert.ok(qAngleBetween(madg.finalQuats.madg, simulated.finalQuats.madg) * DEG < 1e-8);
  assert.deepEqual(madg.finalQuats, mahony.finalQuats, "只改变统计对象，不改变解算路径");
  assert.notEqual(madg.recordedStats.behavior.driftRmsDeg, mahony.recordedStats.behavior.driftRmsDeg);
  assert.equal(metricOf(madg, "static", "madg")?.steadyRmse, madg.recordedStats.behavior.driftRmsDeg);
  assert.equal(metricOf(madg, "static"), null);
  delete mahony.recordedStats.estimator;
  assert.equal(metricOf(mahony, "static", "madg"), null);
  assert.equal(metricOf(mahony, "static")?.steadyRmse, mahony.recordedStats.behavior.driftRmsDeg, "保留旧报告的 Mahony 缺省语义");
});

test("首帧0dt、30s空洞仍按 ≤50ms 子步完整积分", async () => {
  const config = configAt(30);
  const frames: ReplayFrame[] = [];
  for (let i = 0; i < 20; i++) {
    frames.push({ tMs: i < 2 ? i : 0, gyroDps: [0, 0, 0], accelMs2: [0, 0, 9.80665], magUt: [30, 0, 40], hasMag: true, gyroValid: true, accelValid: true, qTrue: { w: 1, x: 0, y: 0, z: 0 } });
  }
  frames[0].tMs = 0; frames[1].tMs = 1000; frames[2].tMs = 31000;
  for (let i = 3; i < 20; i++) frames[i].tMs = 31000 + i;
  const config30 = { ...config, durationSec: 31.02 };
  const result = await runRecordedExperiment(config30, dataset(frames));
  assert.equal(result.termination.reason, "completed");
  assert.ok(result.recordedStats.maxSubstepSec <= 0.05 + 1e-12, `最大子步 ${result.recordedStats.maxSubstepSec}`);
  assert.ok(result.recordedStats.substeps > 600);
  assert.equal(result.recordedStats.consumedFrames, frames.length);
});

test("无真值不产出物理指标；q 与 −q 同姿态；calibrated 不二次校准", async () => {
  const h = 0.002, steps = 200;
  const config = configAt(steps * h);
  const frames = framesOf(config, steps);
  const noTruth = await runRecordedExperiment(config, dataset(frames.map(({ qTrue: _qTrue, ...rest }) => rest), { hasTruth: false }));
  assert.deepEqual(noTruth.metrics, []);
  assert.equal(noTruth.recordedStats.reference, "none");
  assert.ok(Number.isFinite(noTruth.recordedStats.behavior.driftRmsDeg));
  const behavior = noTruth.recordedStats.behavior;
  assert.ok(Number.isFinite(behavior.accelAlignRmsDeg) && behavior.accelAlignMaxDeg >= behavior.accelAlignRmsDeg);
  assert.equal(behavior.accel.applied + behavior.accel.rejected + behavior.accel.invalid + behavior.accel.unobserved,
    noTruth.recordedStats.substeps);
  const positive = await runRecordedExperiment(config, dataset(frames));
  const negated = await runRecordedExperiment(config, dataset(framesOf(config, steps, h, true)));
  assert.ok(Math.abs(negated.metrics[0].rmse - positive.metrics[0].rmse) < 1e-9,
    `q 与 −q 必须给出同一姿态误差：${positive.metrics[0].rmse}° vs ${negated.metrics[0].rmse}°`);

  const withCal = { ...config, magCalibrationApplied: true, magCalibration: { kind: "diag" as const, offset: [0, -50, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number], field: 50, residual: 0, count: 120 } };
  const raw = await runRecordedExperiment(withCal, dataset(frames, { imuCalibrated: false }));
  const calibrated = await runRecordedExperiment(withCal, dataset(frames, { imuCalibrated: true }));
  assert.ok(qAngleBetween(raw.finalQuats.mahony, calibrated.finalQuats.mahony) * DEG > 1, "raw 应应用配置校准，calibrated 必须旁路");
});

test("缺磁帧不进入硬铁校准，也不会变成有效磁场", async () => {
  const config = configAt(0.4);
  config.magCalibrationApplied = true;
  config.magCalibration = { kind: "diag", offset: [0, -50, 0], scale: [1, 1, 1], field: 50, residual: 0, count: 120 };
  const frames = framesOf(config, 200).map(({ magUt: _mag, ...frame }) => ({ ...frame, hasMag: false, magUt: [0, 0, 0] as [number, number, number] }));
  const noCal = { ...config, magCalibrationApplied: false };
  const withCal = await runRecordedExperiment(config, dataset(frames));
  const withoutCal = await runRecordedExperiment(noCal, dataset(frames));
  assert.ok(qAngleBetween(withCal.finalQuats.mahony, withoutCal.finalQuats.mahony) * DEG < 1e-12,
    "缺磁帧不能因为硬铁偏移被改造成有效磁场");
  assert.equal(withCal.recordedStats.behavior.mag.applied, 0, "缺磁帧不得计为磁观测采用");
});

test("部分真值、非有限数、短日志、未完整解析与坏哈希均拒绝", async () => {
  const config = configAt(1);
  const frames = framesOf(config, 200);
  const partial = dataset(frames, { hasTruth: true });
  delete partial.frames[10].qTrue;
  await assert.rejects(runRecordedExperiment(config, partial), /真值只覆盖部分帧/);
  const nan = dataset(frames);
  (nan.frames[3].accelMs2 as unknown as number[])[1] = NaN;
  await assert.rejects(runRecordedExperiment(config, nan), /非有限/);
  await assert.rejects(runRecordedExperiment(config, dataset(frames.slice(0, 19))), /至少需要 20 帧/);
  await assert.rejects(runRecordedExperiment(config, dataset(frames, { parseComplete: false })), /未完整解析/);
  await assert.rejects(runRecordedExperiment(config, dataset(frames, { sha256: "xyz" })), /SHA-256/);
});

test("解析上限必须显式报告截断，不能把交付帧冒充完整文件", () => {
  const lines = ["t_ms,gx,gy,gz,ax,ay,az,mx,my,mz"];
  for (let i = 0; i < 30; i++) lines.push(`${i * 5},0,0,0,0,0,9.8,30,0,40`);
  const truncated = parseImuCsv(lines.join("\n"), 20);
  assert.equal(truncated.error, undefined);
  assert.equal(truncated.frames.length, 20);
  assert.equal(truncated.truncated, true);
  const complete = parseImuCsv(lines.join("\n"), 100);
  assert.equal(complete.truncated, false);
  const emptyTruth = parseImuCsv(["t_ms,gx,gy,gz,ax,ay,az,truth_qw,truth_qx,truth_qy,truth_qz",
    ...Array.from({ length: 20 }, (_, i) => `${i * 5},0,0,0,0,0,9.8,,,,`)].join("\n"), 100);
  assert.equal(emptyTruth.hasTruth, false, "空真值格不得变成 0° 真值");
});

test("CSV 空白、注释、合法表头及无表头数字行不计为拒收样本", () => {
  const rows = Array.from({ length: 25 }, (_, i) => `${i * 0.02},0,0,0,0,0,-9.80665,30,0,40`);
  for (const header of [[], ["t_s,gx,gy,gz,ax,ay,az,mx,my,mz"]]) {
    const parsed = parseImuCsv(["", "# imu=raw", ...header, ...rows.slice(0, 10), "  ", "  # comment", ...rows.slice(10), ""].join("\n"));
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.frames.length, 25);
    assert.equal(parsed.invalidRows, 0);
    assert.equal(parsed.imuCalibrated, false);
    assert.equal(parsed.truncated, false);
  }
});

for (const [label, badRow] of [
  ["短行", "broken,row"],
  ["NaN 时间", "NaN,0,0,0,0,0,-9.80665,30,0,40,1,0,0,0"],
  ["缺失时间", ",0,0,0,0,0,-9.80665,30,0,40,1,0,0,0"],
] as const) {
  test(`CSV ${label}计入拒收，真实复算不能进入物理评分`, async () => {
    const config = configAt(0.4);
    config.autoCoarseAlign = false;
    const lines = ["t_ms,gx,gy,gz,ax,ay,az,mx,my,mz,truth_qw,truth_qx,truth_qy,truth_qz",
      ...Array.from({ length: 21 }, (_, i) => `${i * 20},0,0,0,0,0,-9.80665,30,0,40,1,0,0,0`)];
    const clean = parseImuCsv(lines.join("\n"));
    lines.splice(11, 0, "", "  # comment", badRow);
    const parsed = parseImuCsv(lines.join("\n"));
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.frames, clean.frames, "坏行不进入估计器，也不改写有效帧");
    assert.equal(parsed.invalidRows, 1, "坏数据行必须报告拒收，不能仅计 skipped");
    assert.equal(parsed.hasTruth, true);
    assert.equal(parsed.truncated, false);
    for (const estimator of ["mahony", "madg", "comp", "kalman"] as const) {
      const run = await runRecordedExperiment(config, dataset(parsed.frames, {
        parseComplete: !parsed.truncated, imuCalibrated: parsed.imuCalibrated,
        hasTruth: parsed.hasTruth, rejectedRows: parsed.invalidRows,
      }), { framesPerSlice: parsed.frames.length }, estimator);
      const complete = await runRecordedExperiment(config, dataset(clean.frames), { framesPerSlice: clean.frames.length }, estimator);
      assert.ok(metricOf(complete, "physical", estimator), `${estimator} 完整对照应可物理评分`);
      assert.equal(run.termination.reason, "completed");
      assert.equal(run.recordedStats.consumedFrames, 21);
      assert.equal(run.recordedStats.rejectedRows, 1);
      assert.deepEqual(run.metrics, complete.metrics, "物理误差有限且与完整对照一致，拒收证据仍须阻止评分");
      assert.equal(metricOf(run, "physical", estimator), null);
      const pair = { scenario: "bad-csv", seed: -1, baseline: complete, candidate: run };
      assert.equal(pairDelta(pair, "physical", estimator).delta, null);
      assert.equal(evaluateHoldout([pair], 0, undefined, "physical", estimator).kind, "insufficient");
    }
  });
}

test("CSV 只缺一帧参考时，丢弃整段参考但保留全部 IMU 诊断帧", async () => {
  const parsed = parseImuCsv(["t_ms,gx,gy,gz,ax,ay,az,truth_qw,truth_qx,truth_qy,truth_qz",
    ...Array.from({ length: 25 }, (_, i) => `${i * 5},0,0,0,0,0,9.80665,${i === 10 ? "" : "1"},0,0,0`)].join("\n"));
  assert.equal(parsed.hasTruth, false);
  assert.equal(parsed.frames.length, 25);
  assert.ok(parsed.frames.every(frame => frame.qTrue === undefined));
  assert.ok(parsed.notes.some(note => note.includes("24/25")));
  const result = await runRecordedExperiment(configAt(1), dataset(parsed.frames));
  assert.equal(result.recordedStats.consumedFrames, 25);
  assert.deepEqual(result.metrics, []);
  assert.ok(Number.isFinite(result.recordedStats.behavior.accelAlignRmsDeg));
});

test("取消返回 cancelled 且不冒充完成", async () => {
  const frames = framesOf(configAt(2), 400);
  let seen = 0;
  const result = await runRecordedExperiment(configAt(2), dataset(frames), {
    framesPerSlice: 2,
    onProgress: () => { seen++; },
    shouldCancel: () => seen >= 2,
  });
  assert.equal(result.termination.reason, "cancelled");
  assert.equal(result.metrics[0].steadyMode, "early-stop");
  assert.ok(result.recordedStats.consumedFrames < result.recordedStats.frames);
});

function close(actual: number | undefined, expected: number, label: string, tolerance = 1e-9): void {
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)),
    `${label}: ${actual} vs ${expected}`);
}
function productionFinal(config: ExperimentConfig, frames: ReplayFrame[]) {
  const estimators = createEstimators();
  for (const e of estimators) {
    applyTuning(e, config.estimators[e.id as keyof typeof config.estimators]);
    e.reset(initialAttitudeOf(config));
  }
  const loop = new SolveLoop({
    estimators, solveRateHz: 0, calibrate: { mag: v => v, accel: v => v },
    magEnabled: config.estimators.comp.magEnabled, autoCoarseAlign: config.autoCoarseAlign !== false,
  });
  let previousT = 0;
  for (const frame of frames) {
    const t = (frame.tMs - frames[0].tMs) / 1000;
    loop.applyFrame({
      gyro: frame.gyroDps.map(v => v * Math.PI / 180) as V3,
      accel: frame.accelMs2, mag: frame.hasMag ? frame.magUt : [0, 0, 0],
    }, t - previousT, t);
    previousT = t;
  }
  return Object.fromEntries(estimators.map(e => [e.id, { ...e.q }]));
}

for (const estimator of ["comp", "kalman"] as const) for (const steadyFromSec of [null, 0.128]) {
  test(`${estimator} 同轨迹与生产/仿真终态等价，${steadyFromSec === null ? "末段40%" : "显式"}窗口统计匹配`, async () => {
    const steps = 320;
    const config = configAt(steps * 0.002);
    config.scenario = "composite";
    config.autoCoarseAlign = false;
    config.steadyFromSec = steadyFromSec;
    config.estimators.comp.params.alpha = 1.75;
    config.estimators.kalman.params = { gyroNoiseDps: 0.34, obsNoise: 0.08 };
    config.estimators.kalman.kalmanResetCov = true;
    const input = dataset(framesOf(config, steps));
    const recorded = await runRecordedExperiment(config, input, { framesPerSlice: input.frames.length }, estimator);
    const simulated = runExperimentDetailed(config, { trackNumericalHealth: true });
    assert.deepEqual(recorded.finalQuats, productionFinal(config, input.frames));
    for (const id of Object.keys(recorded.finalQuats) as (keyof typeof recorded.finalQuats)[]) {
      assert.ok(qAngleBetween(recorded.finalQuats[id], simulated.finalQuats[id]) * DEG < 1e-8, id);
    }
    assert.deepEqual(recorded.metrics.map(m => m.id), [estimator]);
    assert.equal(recorded.recordedStats.firstSolveSec, 0.002);
    assert.equal(recorded.recordedStats.substeps, steps);
    const a = recorded.metrics[0], b = simulated.metrics.find(m => m.id === estimator)!;
    assert.equal(a.n, b.n);
    assert.equal(a.steadyMode, "exact");
    for (const key of ["mean", "rmse", "max", "p50", "p95", "steadyRmse", "steadyFromSec", "tiltRmse", "yawRmse", "tiltSo3Rmse", "yawSo3Rmse"] as const) {
      close(a[key], b[key]!, key);
    }
    assert.equal(a.gateRejects, b.gateRejects);
    assert.ok(metricOf(recorded, "physical", estimator));
    if (estimator === "comp") {
      const series = simulated.series.find(s => s.id === estimator)!;
      const steady = series.errDeg.filter((_, i) => series.t[i] >= b.steadyFromSec!);
      const mean = steady.reduce((sum, v) => sum + v, 0) / steady.length;
      const exactStd = Math.sqrt(steady.reduce((sum, v) => sum + (v - mean) ** 2, 0) / steady.length);
      close(a.steadyErrorStdDeg, exactStd, "逐样本精确方差");
      close(a.steadyErrorStdDeg, b.steadyErrorStdDeg!, "sim同窗口标准差");
    } else {
      for (const key of ["neesAttCount", "nisAccelCount", "nisMagCount", "steadyNeesAttCount", "steadyNisAccelCount", "steadyNisMagCount", "nisAccelRejectedCount", "nisMagRejectedCount"] as const) assert.equal(a[key], b[key], key);
      for (const key of ["neesThetaMean", "steadyNeesAttMean", "nisAccelMean", "nisMagMean", "steadyNisAccelMean", "steadyNisMagMean", "accelAcceptPct"] as const) close(a[key], b[key]!, key);
      assert.equal(a.numericalHealthChecked, true);
      assert.equal(a.numericalFaults, 0);
      assert.equal(a.covarianceResets, 0, "正常 GPGᵀ 不算异常恢复");
      assert.equal(a.neesBiasCount, 0);
      assert.equal(a.steadyNeesBiasCount, 0);
      assert.ok(Number.isNaN(a.neesBiasMean));
      assert.ok(Number.isNaN(a.steadyNeesBiasMean));
      assert.ok(b.neesBiasCount! > 0, "仿真仍计算真实bias NEES");
    }
  });
}

test("comp 低频日志首个区间逐子步插值，稳态窗口使用日志时长", async () => {
  const config = configAt(20);
  config.autoCoarseAlign = false;
  const frames: ReplayFrame[] = Array.from({ length: 20 }, (_, i) => ({
    tMs: i * 200, gyroDps: [0, 0, 0], accelMs2: [0, 0, 9.80665], magUt: [30, 0, 40],
    hasMag: true, gyroValid: true, accelValid: true, qTrue: qFromEuler(0, 0, i * 0.08),
  }));
  // 关闭观测修正，生产 comp 恒为单位姿态；期望误差由独立的线性 yaw 真值给出。
  config.estimators.comp.magEnabled = false;
  const run = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: 20 }, "comp");
  const first = run.recordedStats.firstSolveSec!;
  const cut = first + (3.8 - first) * 0.6;
  const errors: number[] = [], steady: number[] = [];
  for (let i = 1; i < frames.length; i++) {
    const start = frames[i - 1].tMs / 1000, end = frames[i].tMs / 1000;
    const n = Math.ceil((end - start) / 0.05);
    for (let j = 1; j <= n; j++) {
      const t = j === n ? end : start + (end - start) * j / n;
      const err = t * 0.4 * DEG;
      errors.push(err);
      if (t >= cut) steady.push(err);
    }
  }
  close(run.metrics[0].mean, errors.reduce((a, b) => a + b, 0) / errors.length, "首个长间隔不能使用未来参考");
  close(run.metrics[0].steadyFromSec, cut, "日志时长稳态切点");
  close(run.metrics[0].steadyRmse, Math.sqrt(steady.reduce((a, b) => a + b * b, 0) / steady.length), "日志稳态RMSE");
  const mean = steady.reduce((a, b) => a + b, 0) / steady.length;
  close(run.metrics[0].steadyErrorStdDeg, Math.sqrt(steady.reduce((a, b) => a + (b - mean) ** 2, 0) / steady.length), "日志稳态方差");
});

test("Kalman 无真值只留NIS/健康诊断行，n0/NaN不冒充物理误差或bias真值", async () => {
  const config = configAt(20);
  config.autoCoarseAlign = false;
  const frames = framesOf(config, 200);
  const truth = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
  const noTruth = await runRecordedExperiment(config, dataset(frames.map(({ qTrue: _q, ...frame }) => frame)), { framesPerSlice: frames.length }, "kalman");
  assert.equal(noTruth.recordedStats.reference, "none");
  assert.equal(noTruth.recordedStats.behavior.truthSamples, 0);
  assert.equal(noTruth.metrics.length, 1);
  const m = noTruth.metrics[0], expected = truth.metrics[0];
  assert.equal(m.n, 0);
  for (const key of ["mean", "rmse", "steadyRmse", "max", "p50", "p95", "tiltRmse", "yawRmse", "neesThetaMean", "neesBiasMean", "steadyNeesAttMean", "steadyNeesBiasMean"] as const) assert.ok(Number.isNaN(m[key]), key);
  for (const key of ["neesAttCount", "neesBiasCount", "steadyNeesAttCount", "steadyNeesBiasCount"] as const) assert.equal(m[key], 0, key);
  for (const key of ["nisAccelMean", "nisAccelCount", "nisMagMean", "nisMagCount", "steadyNisAccelMean", "steadyNisAccelCount", "steadyNisMagMean", "steadyNisMagCount", "nisAccelRejectedCount", "nisMagRejectedCount", "numericalFaults", "numericalHealthChecked", "accelAcceptPct", "steadyFromSec"] as const) assert.equal(m[key], expected[key], key);
  assert.equal(m.numericalHealthChecked, true);
  assert.equal(m.numericalFaults, 0);
  assert.deepEqual(noTruth.finalQuats, truth.finalQuats);
  assert.equal(metricOf(noTruth, "physical", "kalman"), null);
  assert.ok(metricOf(noTruth, "static", "kalman"));
  assert.equal(metricOf(noTruth, "diagnostic", "kalman"), null);
  const forged = structuredClone(noTruth);
  forged.metrics = structuredClone(truth.metrics);
  assert.equal(metricOf(forged, "physical", "kalman"), null, "有误差行也不能覆盖无外部真值声明");
});

test("Kalman 缺磁没有假NIS，启磁物理证据不足，显式禁磁可按姿态真值评分", async () => {
  const config = configAt(0.4);
  config.autoCoarseAlign = false;
  config.magCalibrationApplied = true;
  config.magCalibration = { kind: "diag", offset: [0, -50, 0], scale: [1, 1, 1], field: 50, residual: 0, count: 120 };
  const frames = framesOf(config, 200).map(frame => ({ ...frame, hasMag: false, magUt: [0, 0, 0] as V3 }));
  const run = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
  const m = run.metrics[0];
  assert.equal(m.nisMagCount, 0);
  assert.equal(m.steadyNisMagCount, 0);
  assert.ok(Number.isNaN(m.nisMagMean));
  assert.ok(Number.isNaN(m.steadyNisMagMean));
  assert.equal(m.nisMagRejectedCount, 0);
  assert.equal(m.numericalFaults, 0);
  assert.equal(m.numericalHealthChecked, true);
  assert.equal(run.recordedStats.behavior.mag.applied, 0);
  assert.equal(metricOf(run, "physical", "kalman"), null);
  assert.match(assessKalmanCandidate([{ scenario: "log", seed: -1, baseline: run, candidate: run }]).evidenceProblem!, /磁观测/);
  const withoutCal = await runRecordedExperiment({ ...config, magCalibrationApplied: false }, dataset(frames), { framesPerSlice: frames.length }, "kalman");
  assert.deepEqual(run.finalQuats, withoutCal.finalQuats);
  config.estimators.kalman.magEnabled = false;
  const disabled = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
  assert.ok(metricOf(disabled, "physical", "kalman"));
});

test("Kalman 门控拒绝仍收门控前NIS；invalid观测不计拒绝/故障", async () => {
  const config = configAt(0.4);
  config.autoCoarseAlign = false;
  const frames: ReplayFrame[] = Array.from({ length: 21 }, (_, i) => ({
    tMs: i * 20, gyroDps: [0, 0, 0],
    accelMs2: i % 2 ? [0, 0, -9.80665] : [0, 0, 0],
    magUt: i % 2 ? [-30, 0, -40] : [0, 0, 0],
    hasMag: i % 2 === 1, gyroValid: true, accelValid: true,
    qTrue: { w: 1, x: 0, y: 0, z: 0 },
  }));
  const run = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
  const m = run.metrics[0];
  assert.equal(m.nisAccelCount, 10);
  assert.equal(m.nisMagCount, 10);
  assert.equal(m.nisAccelRejectedCount, 10);
  assert.equal(m.nisMagRejectedCount, 10);
  assert.ok(m.nisAccelMean! > 0 && m.nisMagMean! > 0);
  assert.equal(run.recordedStats.behavior.accel.rejected, 10);
  assert.equal(run.recordedStats.behavior.accel.invalid, 10);
  assert.equal(m.numericalFaults, 0);
});

for (const estimator of ["comp", "kalman"] as const) {
  test(`${estimator} 拒收/少消费源帧不能物理排名，完整无bias真值的日志仍可验收`, async () => {
    const config = configAt(0.4);
    config.autoCoarseAlign = false;
    const frames = framesOf(config, 200);
    const baseline = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, estimator);
    const candidate = structuredClone(baseline);
    candidate.metrics[0].steadyRmse *= 0.5;
    const pair = { scenario: "log", seed: -1, baseline, candidate };
    assert.ok(pairDelta(pair, "physical", estimator).delta! < 0);
    assert.equal(evaluateHoldout([pair], 0, undefined, "physical", estimator).kind, "locked");
    for (const corrupt of [
      (r: typeof candidate) => { r.recordedStats.consumedFrames--; },
      (r: typeof candidate) => { r.recordedStats.droppedFrames++; },
      (r: typeof candidate) => { r.recordedStats.rejectedRows++; },
      (r: typeof candidate) => { r.recordedStats.behavior.truthSamples--; },
      (r: typeof candidate) => { r.window.endSec -= 0.01; },
    ]) {
      const partial = structuredClone(candidate);
      corrupt(partial);
      assert.equal(metricOf(partial, "physical", estimator), null);
      assert.equal(pairDelta({ ...pair, candidate: partial }, "physical", estimator).delta, null);
      assert.equal(evaluateHoldout([{ ...pair, candidate: partial }], 0, undefined, "physical", estimator).kind, "insufficient");
    }
  });

  test(`${estimator} static只能局部行为排序，diagnostic不锁参，两者均不能应用`, async () => {
    const config = configAt(0.4);
    config.autoCoarseAlign = false;
    const frames = framesOf(config, 200).map(({ qTrue: _q, ...frame }) => frame);
    const baseline = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, estimator);
    const candidate = structuredClone(baseline);
    candidate.recordedStats.behavior.driftRmsDeg *= 0.5;
    const pair = { scenario: "static-log", seed: -1, baseline, candidate };
    const values = estimator === "comp" ? { alpha: 1.5 } : { gyroNoiseDps: 0.34, obsNoise: 0.08 };
    const candidates = [{ values, pairs: [pair] }];
    assert.equal(selectLockedCandidate(candidates, 0, undefined, "static", estimator).kind, "locked");
    assert.equal(selectLockedCandidate(candidates, 0, undefined, "physical", estimator).kind, "insufficient");
    assert.equal(selectLockedCandidate(candidates, 0, undefined, "diagnostic", estimator).kind, "diagnostic");
    assert.equal(evaluateHoldout([pair], 0, undefined, "static", estimator).kind, "insufficient");
    assert.equal(evaluateHoldout([pair], 0, undefined, "diagnostic", estimator).kind, "diagnostic");
    if (estimator === "kalman") {
      candidate.metrics[0].numericalFaults = 1;
      assert.equal(metricOf(candidate, "static", estimator), null);
      assert.equal(selectLockedCandidate(candidates, 0, undefined, "static", estimator).kind, "insufficient");
    }
  });

  test(`${estimator} 早取消/末片取消均无验收；长空洞取消不吞半帧`, async () => {
    const config = configAt(0.4);
    config.autoCoarseAlign = false;
    const frames = framesOf(config, 200);
    for (const stopAfter of [0, 3, frames.length]) {
      let seen = 0;
      const run = await runRecordedExperiment(config, dataset(frames), {
        framesPerSlice: frames.length,
        onProgress: done => { seen = done; },
        shouldCancel: () => seen >= stopAfter,
      }, estimator);
      assert.equal(run.termination.reason, "cancelled");
      assert.equal(run.metrics[0].steadyMode, "early-stop");
      assert.equal(run.recordedStats.consumedFrames, stopAfter);
      assert.equal(metricOf(run, "physical", estimator), null);
      assert.equal(metricOf(run, "static", estimator), null);
      if (stopAfter === 0) {
        assert.equal(run.recordedStats.firstSolveSec, null);
        assert.equal(run.metrics[0].n, 0);
        if (estimator === "kalman") assert.equal(run.metrics[0].numericalHealthChecked, false);
      }
    }
    const gap = frames.slice(0, 20).map((frame, i) => ({ ...frame, tMs: i === 0 ? 0 : 30000 + i }));
    let cancel = false;
    setTimeout(() => { cancel = true; }, 0);
    const partial = await runRecordedExperiment(config, dataset(gap), { shouldCancel: () => cancel, framesPerSlice: gap.length }, estimator);
    assert.equal(partial.termination.reason, "cancelled");
    assert.equal(partial.recordedStats.consumedFrames, 1, "仅0dt首帧完整消费，长间隔仍未完成");
    assert.ok(partial.termination.endSec > 0 && partial.termination.endSec < 30);
    assert.equal(partial.termination.lastSolveSec, partial.termination.endSec);
    assert.equal(partial.recordedStats.behavior.truthSamples, partial.recordedStats.substeps);
    assert.equal(metricOf(partial, "physical", estimator), null);
  });
}

test("Kalman 粗对准前锁存同一步完整P故障，后续恢复健康也不能物理评分", async () => {
  const config = configAt(5);
  config.autoCoarseAlign = true;
  const frames: ReplayFrame[] = Array.from({ length: 251 }, (_, i) => ({
    tMs: i * 20, gyroDps: [0, 0, 0], accelMs2: [0, 0, -9.80665], magUt: [30, 0, 40],
    hasMag: true, gyroValid: true, accelValid: true, qTrue: { w: 1, x: 0, y: 0, z: 0 },
  }));
  const clean = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
  assert.equal(clean.metrics[0].numericalFaults, 0, "正常粗对准不能算数值故障");
  assert.equal(clean.metrics[0].covarianceResets, 0);
  assert.ok(metricOf(clean, "physical", "kalman"));
  const original = KalmanEstimator.prototype.update;
  let updates = 0, injectedFaults = 0, laterFaults = 0;
  KalmanEstimator.prototype.update = function (gyro, accel, mag, dt): void {
    updates++;
    if (updates === 150) {
      const p = (this as unknown as { P: number[] }).P;
      p[3] = p[18] = 2 * Math.sqrt(p[0] * p[21]);
    }
    original.call(this, gyro, accel, mag, dt);
    if (updates === 150) injectedFaults = this.numericalFaults;
    if (updates > 150) laterFaults += this.numericalFaults;
  };
  try {
    const run = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
    assert.equal(updates, 250);
    assert.equal(run.recordedStats.consumedFrames, 251);
    assert.equal(run.recordedStats.substeps, 250);
    assert.equal(run.recordedStats.alignmentCount, 1);
    assert.equal(run.events.find(event => event.type === "align")?.t, 3);
    assert.ok(injectedFaults > 0, "跨块不定必须被完整6×6检查发现");
    assert.equal(laterFaults, 0, "粗对准后的真实状态已恢复健康");
    assert.equal(run.metrics[0].numericalFaults, injectedFaults, "清零前的故障只锁存一次，不漏报也不重复累计");
    assert.equal(run.metrics[0].numericalHealthChecked, true);
    assert.equal(run.metrics[0].covarianceResets, 0);
    assert.deepEqual(run.finalQuats, clean.finalQuats, "故障锁存不改变粗对准后的姿态");
    assert.equal(metricOf(run, "physical", "kalman"), null);
    assert.equal(metricOf(run, "static", "kalman"), null);
    const pair = { scenario: "align-fault", seed: -1, baseline: clean, candidate: run };
    assert.equal(pairDelta(pair, "physical", "kalman").delta, null);
    assert.equal(evaluateHoldout([pair], 0, undefined, "physical", "kalman").kind, "insufficient");
  } finally { KalmanEstimator.prototype.update = original; }
});

test("recorded Kalman完整6x6健康检查保留跨块不定的故障；static也拒绝", async () => {
  const original = KalmanEstimator.prototype.update;
  let checksEnabled = 0;
  KalmanEstimator.prototype.update = function (gyro, accel, mag, dt): void {
    if (this.trackNumericalHealth) checksEnabled++;
    const p = (this as unknown as { P: number[] }).P;
    p[3] = p[18] = 2 * Math.sqrt(p[0] * p[21]);
    original.call(this, gyro, accel, mag, dt);
  };
  try {
    const config = configAt(0.1);
    config.autoCoarseAlign = false;
    const frames = framesOf(config, 50).map(frame => ({ ...frame, accelMs2: [0, 0, 0] as V3, hasMag: false }));
    const run = await runRecordedExperiment(config, dataset(frames), { framesPerSlice: frames.length }, "kalman");
    assert.equal(checksEnabled, run.recordedStats.substeps);
    assert.equal(run.metrics[0].numericalHealthChecked, true);
    assert.ok(run.metrics[0].numericalFaults! >= run.recordedStats.substeps);
    assert.equal(run.metrics[0].covarianceResets, 0);
    assert.equal(metricOf(run, "physical", "kalman"), null);
    assert.equal(metricOf(run, "static", "kalman"), null);
  } finally { KalmanEstimator.prototype.update = original; }
});

test("sim原健康/磁样本/biasNEES守门保留，recorded豁免不能泄漏到仿真", () => {
  const config = configAt(0.4);
  config.autoCoarseAlign = false;
  const run = runExperiment(config, { trackNumericalHealth: true });
  assert.ok(metricOf(run, "physical", "kalman"));
  for (const corrupt of [
    (m: typeof run.metrics[number]) => { m.numericalHealthChecked = false; },
    (m: typeof run.metrics[number]) => { m.numericalFaults = 1; },
    (m: typeof run.metrics[number]) => { m.covarianceResets = 1; },
    (m: typeof run.metrics[number]) => { m.steadyNisMagCount = 0; m.steadyNisMagMean = NaN; },
    (m: typeof run.metrics[number]) => { m.steadyNeesBiasCount = 0; m.steadyNeesBiasMean = NaN; },
    (m: typeof run.metrics[number]) => { m.steadyNeesAttCount = 0; m.steadyNeesAttMean = NaN; },
  ]) {
    const bad = structuredClone(run);
    corrupt(bad.metrics.find(m => m.id === "kalman")!);
    assert.equal(metricOf(bad, "physical", "kalman"), null);
  }
});

test("共用累计器observe不产生假误差，诊断与comp方差在截断后仍用精确窗口", () => {
  const acc = new MetricAccumulator({ plannedEndSec: 10, steadyFromSec: 5, capOverride: 1, trackSteadySpread: true });
  const k = new KalmanEstimator(); k.trackNumericalHealth = true;
  for (const [t, error] of [[1, 100], [4, 200], [5, 2], [7, 4], [10, 6]]) acc.add(error, qFromEuler(0, 0, 0), t);
  const metric = acc.summary(createEstimators().find(e => e.id === "comp")!);
  assert.equal(metric.percentileApprox, true);
  close(metric.steadyErrorStdDeg, Math.sqrt(8 / 3), "截断后真实稳态方差");
  const diagnostics = new MetricAccumulator({ plannedEndSec: 10 });
  diagnostics.observe(1); diagnostics.addNis(100, undefined, 1);
  diagnostics.observe(7); diagnostics.addNis(4, undefined, 7);
  const m = diagnostics.summary(k);
  assert.equal(m.n, 0);
  assert.ok(Number.isNaN(m.rmse));
  assert.equal(m.nisAccelCount, 2);
  assert.equal(m.steadyNisAccelCount, 1);
  assert.equal(m.steadyNisAccelMean, 4);
  close(m.steadyFromSec, 6.4, "无真值同窗口");
  assert.equal(m.numericalHealthChecked, true);
});
