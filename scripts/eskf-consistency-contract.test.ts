/** ESKF 统计口径：直接驱动生产累计器，数值反例不改滤波/Q/R。 */
import assert from "node:assert/strict";
import { KalmanEstimator, PureGyroEstimator } from "../src/estimators";
import { MetricAccumulator, runExperiment, runExperimentAsync, type EstimatorRunMetrics } from "../src/core/runner";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { G_ACC, MAG_WORLD_NED } from "../src/core/imu";
import { qFromEuler, qId, type V3 } from "../src/core/quat";
import { buildComparisonReport, serializeComparisonReport, type ComparisonSide } from "../src/core/comparison-report";
import { validateComparisonReport } from "../src/core/comparison-report-validation";

let passed = 0, failed = 0;
async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error instanceof Error ? error.stack : error}`); }
}
const ZERO: V3 = [0, 0, 0];
const GRAVITY: V3 = [0, 0, G_ACC];
const summary = (acc: MetricAccumulator): EstimatorRunMetrics => acc.summary(new KalmanEstimator());
const at = (acc: MetricAccumulator, t = 1): void => acc.add(0, qId(), t);

await test("姿态有效、bias NaN：独立分母且不补零", () => {
  const acc = new MetricAccumulator();
  at(acc);
  acc.addNees(6, NaN);
  acc.addNees(2, 8);
  const m = summary(acc);
  assert.equal(m.neesAttCount, 2);
  assert.equal(m.neesThetaMean, 4);
  assert.equal(m.neesBiasCount, 1);
  assert.equal(m.neesBiasMean, 8);
  assert.equal(m.numericalFaults, 1);
});

await test("姿态 NaN、bias 有效：bias 独立保留且空姿态不输出零均值", () => {
  const acc = new MetricAccumulator();
  at(acc);
  acc.addNees(NaN, 9);
  const m = summary(acc);
  assert.equal(m.neesAttCount, 0);
  assert.ok(Number.isNaN(m.neesThetaMean));
  assert.equal(m.neesBiasCount, 1);
  assert.equal(m.neesBiasMean, 9);
  assert.equal(m.numericalFaults, 1);
});

await test("NIS 有效、NEES 无效：NIS 独立输出，零值是有效样本", () => {
  const acc = new MetricAccumulator();
  at(acc);
  acc.addNees(NaN, Infinity);
  acc.addNis(0, 12);
  const m = summary(acc);
  assert.equal(m.neesAttCount, 0);
  assert.equal(m.neesBiasCount, 0);
  assert.equal(m.nisAccelCount, 1);
  assert.equal(m.nisAccelMean, 0);
  assert.equal(m.nisMagCount, 1);
  assert.equal(m.nisMagMean, 12);
  assert.equal(m.numericalFaults, 2);
});

await test("无真值时 undefined NEES 不记故障，也不阻止 NIS 计数", () => {
  const acc = new MetricAccumulator();
  at(acc);
  acc.addNees(undefined, undefined);
  acc.addNis(2, undefined);
  const m = summary(acc);
  assert.equal(m.neesAttCount, 0);
  assert.equal(m.neesBiasCount, 0);
  assert.equal(m.nisAccelCount, 1);
  assert.equal(m.nisAccelMean, 2);
  assert.equal(m.nisMagCount, 0);
  assert.ok(Number.isNaN(m.nisMagMean));
  assert.equal(m.numericalFaults, 0);
});

await test("四路有限负二次型均不计有效；非有限 NIS 是故障", () => {
  const acc = new MetricAccumulator();
  at(acc);
  acc.addNees(-1, -2);
  acc.addNis(-3, -4);
  acc.addNis(NaN, Infinity);
  acc.addNees(0, 0);
  acc.addNis(0, 0);
  const m = summary(acc);
  for (const key of ["neesAttCount", "neesBiasCount", "nisAccelCount", "nisMagCount"] as const) assert.equal(m[key], 1, key);
  for (const key of ["neesThetaMean", "neesBiasMean", "nisAccelMean", "nisMagMean"] as const) assert.equal(m[key], 0, key);
  assert.equal(m.numericalFaults, 6);
});

await test("启动样本不进入末段 40% 稳态，边界包含且不受序列截断影响", () => {
  const acc = new MetricAccumulator({ plannedEndSec: 11, capOverride: 1 });
  for (const [t, v] of [[1, 100], [6.999, 200], [7, 2], [8, 4]]) {
    at(acc, t);
    acc.addNees(v, v * 2);
    acc.addNis(v * 3, v * 4);
  }
  const m = summary(acc);
  assert.equal(m.steadyFromSec, 7);
  assert.equal(m.percentileApprox, true);
  assert.equal(m.neesThetaMean, 76.5);
  assert.equal(m.neesBiasMean, 153);
  for (const key of ["neesAttCount", "neesBiasCount", "nisAccelCount", "nisMagCount"] as const) assert.equal(m[key], 4, key);
  for (const key of ["steadyNeesAttCount", "steadyNeesBiasCount", "steadyNisAccelCount", "steadyNisMagCount"] as const) assert.equal(m[key], 2, key);
  assert.equal(m.steadyNeesAttMean, 3);
  assert.equal(m.steadyNeesBiasMean, 6);
  assert.equal(m.steadyNisAccelMean, 9);
  assert.equal(m.steadyNisMagMean, 12);
});

await test("显式稳态切点复用现有窗口，各稳态分母也独立", () => {
  const acc = new MetricAccumulator({ plannedEndSec: 10, steadyFromSec: 3 });
  at(acc, 1); acc.addNees(100, 100); acc.addNis(100, 100);
  at(acc, 3); acc.addNees(2, NaN); acc.addNis(4, undefined);
  at(acc, 4); acc.addNees(NaN, 6); acc.addNis(undefined, 8);
  const m = summary(acc);
  assert.equal(m.steadyFromSec, 3);
  for (const key of ["steadyNeesAttCount", "steadyNeesBiasCount", "steadyNisAccelCount", "steadyNisMagCount"] as const) assert.equal(m[key], 1, key);
  assert.equal(m.steadyNeesAttMean, 2);
  assert.equal(m.steadyNeesBiasMean, 6);
  assert.equal(m.steadyNisAccelMean, 4);
  assert.equal(m.steadyNisMagMean, 8);
});

await test("提前停止不把启动样本搬入稳态，无样本保持 NaN/0", () => {
  const acc = new MetricAccumulator({ plannedEndSec: 10 });
  at(acc, 1); acc.addNees(3, 4); acc.addNis(5, 6);
  const m = acc.summary(new KalmanEstimator(), null, false);
  assert.equal(m.steadyMode, "early-stop");
  assert.ok(Math.abs(m.steadyFromSec! - 6.4) < 1e-12);
  for (const key of ["steadyNeesAttCount", "steadyNeesBiasCount", "steadyNisAccelCount", "steadyNisMagCount"] as const) assert.equal(m[key], 0, key);
  for (const key of ["steadyNeesAttMean", "steadyNeesBiasMean", "steadyNisAccelMean", "steadyNisMagMean"] as const) assert.ok(Number.isNaN(m[key]), key);
});

await test("真实门控拒绝保留门控前 NIS，两个拒绝计数均独立", () => {
  const k = new KalmanEstimator();
  k.magEnabled = true;
  k.update(ZERO, [0, 0, -G_ACC], MAG_WORLD_NED.map(v => -v) as V3, 0);
  assert.equal(k.telemetry.accelState, "rejected");
  assert.equal(k.telemetry.magState, "rejected");
  const acc = new MetricAccumulator(); at(acc);
  acc.addNis(k.telemetry.detail.nisAccel, k.telemetry.detail.nisMag, 1, k.telemetry);
  const m = summary(acc);
  assert.equal(m.nisAccelCount, 1);
  assert.equal(m.nisMagCount, 1);
  assert.equal(m.nisAccelMean, k.telemetry.detail.nisAccel);
  assert.equal(m.nisMagMean, k.telemetry.detail.nisMag);
  assert.equal(m.nisAccelRejectedCount, 1);
  assert.equal(m.nisMagRejectedCount, 1);
  assert.equal(m.numericalFaults, 0);
});

await test("磁 disabled、观测 invalid/未评估均不计 NIS、不计拒绝、不计故障", () => {
  const k = new KalmanEstimator();
  k.update(ZERO, GRAVITY, MAG_WORLD_NED, 0.002);
  assert.equal(k.telemetry.magState, "disabled");
  const acc = new MetricAccumulator(); at(acc);
  acc.addNis(k.telemetry.detail.nisAccel, k.telemetry.detail.nisMag, 1, k.telemetry);
  acc.addNis(10, 20, 1, { accelState: "invalid", magState: "disabled" });
  k.magEnabled = true;
  k.update(ZERO, ZERO, ZERO, 0.002);
  acc.addNis(k.telemetry.detail.nisAccel, k.telemetry.detail.nisMag, 1, k.telemetry);
  acc.addNis(NaN, Infinity, 1, { accelState: "unrecorded", magState: "not-applicable" });
  const m = summary(acc);
  assert.equal(m.nisAccelCount, 1);
  assert.equal(m.nisMagCount, 0);
  assert.ok(Number.isNaN(m.nisMagMean));
  assert.equal(m.nisAccelRejectedCount, 0);
  assert.equal(m.nisMagRejectedCount, 0);
  assert.equal(m.numericalFaults, 0);
});

await test("求解退化不是门控拒绝；被拒样本的异常 NIS 单独记故障", () => {
  const acc = new MetricAccumulator(); at(acc);
  acc.addNis(2, 3, 1, { accelState: "accepted-not-applied", magState: "accepted-not-applied" });
  acc.addNis(NaN, -1, 1, { accelState: "rejected", magState: "rejected" });
  const m = summary(acc);
  assert.equal(m.nisAccelCount, 1);
  assert.equal(m.nisMagCount, 1);
  assert.equal(m.nisAccelRejectedCount, 1);
  assert.equal(m.nisMagRejectedCount, 1);
  assert.equal(m.numericalFaults, 2);
});

// 故障注入只用于测试：不为生产新增改写 bias/P 的公开入口。
const mutableState = (k: KalmanEstimator): { bias: V3; P: number[] } =>
  k as unknown as { bias: V3; P: number[] };

await test("真实有限负 NEES 不计有效，也不以零值掩盖", () => {
  const k = new KalmanEstimator();
  mutableState(k).P[0] = -1;
  const nees = k.neesAgainst(qFromEuler(0.1, 0, 0), ZERO);
  assert.ok(Number.isFinite(nees.theta) && nees.theta < 0);
  const acc = new MetricAccumulator(); at(acc); acc.addNees(nees.theta, nees.bias);
  const m = summary(acc);
  assert.equal(m.neesAttCount, 0);
  assert.ok(Number.isNaN(m.neesThetaMean));
  assert.equal(m.neesBiasCount, 1);
  assert.equal(m.numericalFaults, 1);
});

await test("真实有限负 NIS 不计有效，即使滤波器门控接受也必须记故障", () => {
  const k = new KalmanEstimator();
  for (const i of [0, 7, 14]) mutableState(k).P[i] = -10;
  k.update(ZERO, [G_ACC * 0.01, 0, G_ACC * Math.sqrt(1 - 0.01 ** 2)], MAG_WORLD_NED, 0);
  assert.ok(Number.isFinite(k.telemetry.detail.nisAccel) && k.telemetry.detail.nisAccel < 0);
  const acc = new MetricAccumulator(); at(acc);
  acc.addNis(k.telemetry.detail.nisAccel, k.telemetry.detail.nisMag, 1, k.telemetry);
  const m = summary(acc);
  assert.equal(m.nisAccelCount, 0);
  assert.ok(Number.isNaN(m.nisAccelMean));
  assert.equal(m.numericalFaults, 1);
});

await test("健康检查覆盖 q 非有限/异常范数、bias 非有限、完整 P 非有限/非对称/非正定", () => {
  const cases: Array<[string, (k: KalmanEstimator) => void]> = [
    ["q NaN", k => { k.q.w = NaN; }],
    ["q 零范数", k => { k.q.w = 0; }],
    ["q 非单位范数", k => { k.q.w = 2; }],
    ["bias NaN", k => { mutableState(k).bias[0] = NaN; }],
    ["P 非对角 Infinity", k => { mutableState(k).P[1] = Infinity; }],
    ["P 非对称", k => { mutableState(k).P[1] = 1e-4; }],
    ["P 奇异", k => { mutableState(k).P[35] = 0; }],
    ["P 跨块不定", k => {
      const p = mutableState(k).P;
      p[3] = p[18] = 2 * Math.sqrt(p[0] * p[21]);
    }],
  ];
  for (const [name, inject] of cases) {
    const k = new KalmanEstimator(); k.trackNumericalHealth = true;
    inject(k);
    k.update(ZERO, ZERO, ZERO, 0);
    assert.ok(k.numericalFaults > 0, name);
  }
});

await test("完整 P 跨块不定：两路 NEES 与姿态误差均可为零，但安全检查仍失败", () => {
  const k = new KalmanEstimator(); k.trackNumericalHealth = true;
  const p = mutableState(k).P;
  p[3] = p[18] = 2 * Math.sqrt(p[0] * p[21]);
  k.update(ZERO, ZERO, ZERO, 0);
  const nees = k.neesAgainst(qId(), ZERO);
  assert.deepEqual(nees, { theta: 0, bias: 0 });
  const acc = new MetricAccumulator(); at(acc);
  acc.addNees(nees.theta, nees.bias);
  acc.numericalFaults += k.numericalFaults;
  const m = summary(acc);
  assert.equal(m.rmse, 0);
  assert.equal(m.neesThetaMean, 0);
  assert.equal(m.neesBiasMean, 0);
  assert.ok(m.numericalFaults! > 0);
  assert.equal(m.covarianceResets, 0);
});

await test("健康检查不改 q/bias/P/遥测，正常 GPGᵀ 不算异常恢复", () => {
  const plain = new KalmanEstimator(), tracked = new KalmanEstimator();
  for (const k of [plain, tracked]) {
    k.magEnabled = true; k.resetCovOnInject = true;
    k.reset(qFromEuler(0.1, -0.05, 0.2));
  }
  tracked.trackNumericalHealth = true;
  for (let i = 0; i < 20; i++) {
    for (const k of [plain, tracked]) k.update([0.01, -0.02, 0.03], GRAVITY, MAG_WORLD_NED, 0.002);
    assert.deepEqual(tracked.q, plain.q);
    assert.deepEqual(tracked.getCovariance(), plain.getCovariance());
    assert.deepEqual(tracked.telemetry, plain.telemetry);
    assert.deepEqual(tracked.neesAgainst(qId(), ZERO), plain.neesAgainst(qId(), ZERO));
    assert.equal(tracked.numericalFaults, 0);
  }
  const config = defaultExperimentConfig();
  config.durationSec = 0.2; config.autoCoarseAlign = false;
  config.estimators.kalman.kalmanResetCov = true;
  const m = runExperiment(config, { trackNumericalHealth: true }).metrics.find(m => m.id === "kalman")!;
  assert.equal(m.numericalFaults, 0);
  assert.equal(m.covarianceResets, 0);
});

await test("同步/异步结果逐位一致，检查开关只影响故障观测且不向其他算法加字段", async () => {
  const config = defaultExperimentConfig();
  config.durationSec = 0.32; config.solveRateHz = 50; config.steadyFromSec = 0.16;
  config.autoCoarseAlign = false;
  config.estimators.kalman.kalmanResetCov = true;
  for (const enabled of [false, true]) {
    config.estimators.kalman.magEnabled = enabled;
    const sync = runExperiment(config, { trackNumericalHealth: true });
    const asyncResult = await runExperimentAsync(config, { trackNumericalHealth: true, stepsPerSlice: 7, maxSliceMs: 2 });
    assert.deepEqual(asyncResult, sync);
    const untracked = runExperiment(config);
    const untrackedKalman = untracked.metrics.find(m => m.id === "kalman")!;
    assert.equal(untrackedKalman.numericalHealthChecked, false);
    const k = sync.metrics.find(m => m.id === "kalman")!;
    assert.equal(k.numericalHealthChecked, true);
    untrackedKalman.numericalHealthChecked = true;
    assert.deepEqual(untracked, sync, "正常运行开关只改变检查是否执行的标记");
    assert.ok(k.steadyNeesAttCount! > 0 && k.steadyNisAccelCount! > 0);
    assert.equal(k.nisMagCount, enabled ? k.n : 0);
    assert.equal(k.nisMagRejectedCount, 0);
    assert.equal(k.numericalFaults, 0);
    for (const m of sync.metrics.filter(m => m.id !== "kalman")) {
      for (const key of ["neesAttCount", "steadyNeesAttMean", "nisAccelCount", "numericalFaults", "numericalHealthChecked", "covarianceResets"]) assert.equal(key in m, false, `${m.id}.${key}`);
    }
  }
  assert.equal("neesAttCount" in new MetricAccumulator().summary(new PureGyroEstimator()), false);
});

await test("启用健康检查但没有样本时不能标记为已执行", () => {
  const k = new KalmanEstimator(); k.trackNumericalHealth = true;
  const m = new MetricAccumulator().summary(k);
  assert.equal(m.n, 0);
  assert.equal(m.numericalHealthChecked, false);
  assert.equal(m.numericalFaults, 0);
});

await test("runner 保留被归一化消除的异常输入，故障统计同步/异步逐位一致", async () => {
  const original = KalmanEstimator.prototype.update;
  KalmanEstimator.prototype.update = function (gyro, accel, mag, dt): void {
    this.q = { w: this.q.w * 2, x: this.q.x * 2, y: this.q.y * 2, z: this.q.z * 2 };
    original.call(this, gyro, accel, mag, dt);
  };
  try {
    const config = defaultExperimentConfig();
    config.durationSec = 0.06; config.autoCoarseAlign = false;
    const sync = runExperiment(config, { trackNumericalHealth: true });
    const asyncResult = await runExperimentAsync(config, { trackNumericalHealth: true, stepsPerSlice: 5 });
    assert.deepEqual(asyncResult, sync);
    const k = sync.metrics.find(m => m.id === "kalman")!;
    assert.ok(Number.isFinite(k.rmse));
    assert.ok(k.numericalFaults! >= k.n && k.n > 0);
    assert.equal(k.covarianceResets, 0);
  } finally { KalmanEstimator.prototype.update = original; }
});

await test("仿真粗对准清零前锁存当步P故障，正常对准不误计", () => {
  const config = defaultExperimentConfig();
  Object.assign(config, { scenario: "manual", durationSec: 4, solveRateHz: 500, autoCoarseAlign: true,
    initialAttitude: { kind: "fixed-axis", axis: [1, 0, 0], angleDeg: 180 }, manualTargetDeg: [0, 0, 0] });
  for (const key of Object.keys(config.imu) as Array<keyof typeof config.imu>) config.imu[key] = 0;
  const clean = runExperiment(config, { trackNumericalHealth: true });
  assert.equal(clean.metrics.find(m => m.id === "kalman")!.numericalFaults, 0);
  const align = clean.events.find(e => e.type === "align");
  assert.ok(align, "夹具必须真正触发粗对准");
  const original = KalmanEstimator.prototype.update;
  let elapsed = 0, injected = 0, later = 0;
  KalmanEstimator.prototype.update = function (gyro, accel, mag, dt): void {
    elapsed += dt;
    const inject = Math.abs(elapsed - align.t) < 1e-9;
    if (inject) {
      const p = mutableState(this).P;
      p[3] = p[18] = 2 * Math.sqrt(p[0] * p[21]);
    }
    original.call(this, gyro, accel, mag, dt);
    if (inject) injected = this.numericalFaults;
    else if (elapsed > align.t) later += this.numericalFaults;
  };
  try {
    const result = runExperiment(config, { trackNumericalHealth: true });
    assert.ok(injected > 0);
    assert.equal(later, 0);
    assert.equal(result.metrics.find(m => m.id === "kalman")!.numericalFaults, injected, "只锁存一次，不能漏计或重复累计");
    assert.deepEqual(result.finalQuats, clean.finalQuats);
  } finally { KalmanEstimator.prototype.update = original; }
});

await test("对照报告保留新字段、无样本转 null，拒绝非法计数与负均值", () => {
  const config = defaultExperimentConfig(); config.durationSec = 0.1;
  config.estimators.kalman.magEnabled = false;
  const run = runExperiment(config, { trackNumericalHealth: true });
  const side: ComparisonSide = { ...run, series: [], seed: config.seed };
  const report = buildComparisonReport(config,
    { id: "noise", label: "观测噪声", a: 0.05, b: 0.1, affectedPaths: ["estimators.kalman.params.obsNoise"] },
    side, side, { commit: "test", builtAt: "2026-12-05T00:00:00.000Z", buildId: "test" });
  const serialized = JSON.parse(JSON.stringify(serializeComparisonReport(report)));
  assert.equal(validateComparisonReport(serialized).ok, true);
  const m = serialized.a.metrics.find((m: EstimatorRunMetrics) => m.id === "kalman");
  assert.equal(m.nisMagMean, null);
  assert.equal(m.steadyNisMagMean, null);
  assert.equal(m.nisMagCount, 0);
  assert.equal(m.numericalHealthChecked, true);
  for (const bad of [0, 1, "true", null]) {
    m.numericalHealthChecked = bad;
    assert.equal(validateComparisonReport(serialized).ok, false, `numericalHealthChecked=${bad}`);
  }
  m.numericalHealthChecked = true;
  for (const key of ["neesAttCount", "neesBiasCount", "nisAccelCount", "nisMagCount", "steadyNeesAttCount", "steadyNeesBiasCount", "steadyNisAccelCount", "steadyNisMagCount", "nisAccelRejectedCount", "nisMagRejectedCount", "numericalFaults", "covarianceResets"]) {
    const old = m[key];
    for (const bad of [-1, 0.5, "1", null]) {
      m[key] = bad;
      const invalid = validateComparisonReport(serialized);
      assert.equal(invalid.ok, false, `${key}=${bad}`);
      if (!invalid.ok) assert.ok(invalid.path.endsWith(`.${key}`));
    }
    m[key] = old;
  }
  for (const key of ["neesThetaMean", "neesBiasMean", "nisAccelMean", "nisMagMean", "steadyNeesAttMean", "steadyNeesBiasMean", "steadyNisAccelMean", "steadyNisMagMean"]) {
    const old = m[key]; m[key] = -1;
    assert.equal(validateComparisonReport(serialized).ok, false, key);
    m[key] = old;
  }
  assert.equal(validateComparisonReport(serialized).ok, true);
});

console.log(`eskf-consistency-contract: ${passed} PASS / ${failed} FAIL`);
if (failed) process.exitCode = 1;
