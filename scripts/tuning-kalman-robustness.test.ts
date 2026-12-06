/** 执行：npx tsx scripts/tuning-kalman-robustness.test.ts；不需要浏览器或生产 API 改动。 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { defaultExperimentConfig, experimentConfigProblems, initialAttitudeOf, type ExperimentConfig } from "../src/core/experiment-config";
import { trueGyroBiasRad } from "../src/core/imu";
import { DEG, qAngleBetween, qConj, qMul, type V3 } from "../src/core/quat";
import { applyTuning, MetricAccumulator, RUN_H, runExperiment, type EstimatorRunMetrics, type HeadlessRunResult } from "../src/core/runner";
import { scenarios } from "../src/core/scenarios";
import { SolveLoop } from "../src/core/solve-loop";
import { World } from "../src/core/world";
import { evaluateHoldout, metricOf, selectLockedCandidate, type TuningPair, type TuningSelection } from "../src/core/tuning-score";
import { generateGrid } from "../src/core/tuning-search";
import { applyTuningValues, candidateKey, KALMAN_TUNING_POLICY, type KalmanValues, type TuningValues } from "../src/core/tuning-spec";
import { KalmanEstimator, type KalmanStepSnapshot } from "../src/estimators";
// @ts-ignore 项目统一的 JS 测试现场工具没有声明文件。
import { testArtifactTempDir } from "./test-artifacts.mjs";
import { CASES, freeze, GAP, OUTAGES, POLICY, POOR_BASE, POSITIVE, POSITIVE_BEST, SEEDS, taskFor, type RobustnessCase } from "./fixtures/kalman-robustness";

const DIAGNOSTICS = [
  ["neesThetaMean", "neesAttCount", "steadyNeesAttMean", "steadyNeesAttCount"],
  ["neesBiasMean", "neesBiasCount", "steadyNeesBiasMean", "steadyNeesBiasCount"],
  ["nisAccelMean", "nisAccelCount", "steadyNisAccelMean", "steadyNisAccelCount"],
  ["nisMagMean", "nisMagCount", "steadyNisMagMean", "steadyNisMagCount"],
] as const;
const counts = { runner: 0, offline: 0, selections: 0, holdouts: 0 };
const artifactDir = testArtifactTempDir("contracts", "kalman-robustness-");
const reportPath = join(artifactDir, "results.json");
const report: Record<string, unknown> = {
  schema: 1, status: "running", createdAtIso: new Date().toISOString(),
  policy: POLICY, cases: CASES, positiveCase: POSITIVE, seeds: SEEDS, gap: GAP, counts,
};
function save(): void {
  writeFileSync(reportPath, JSON.stringify(report, (_key, value: unknown) =>
    typeof value === "number" && !Number.isFinite(value) ? null : value, 2) + "\n");
}
const metric = (run: HeadlessRunResult): EstimatorRunMetrics => {
  const m = run.metrics.find(item => item.id === "kalman");
  assert.ok(m, "缺少 ESKF 指标");
  return m;
};
function valuesOf(values: TuningValues | Record<string, number>): KalmanValues {
  assert.equal(typeof values.gyroNoiseDps, "number");
  assert.equal(typeof values.obsNoise, "number");
  return { gyroNoiseDps: values.gyroNoiseDps!, obsNoise: values.obsNoise! };
}
function configured(c: RobustnessCase, seed: number, values: KalmanValues): ExperimentConfig {
  const config = applyTuningValues(c.config, values, "kalman");
  config.seed = seed;
  const expected = structuredClone(c.config);
  expected.seed = seed;
  expected.estimators.kalman.params = { gyroNoiseDps: values.gyroNoiseDps, obsNoise: values.obsNoise };
  assert.deepEqual(config, expected, `${c.caseId} 只能改变 seed 与两项参数`);
  return freeze(config);
}
function assertHealth(m: EstimatorRunMetrics, magEnabled: boolean): void {
  assert.equal(m.n, 2000, "20 s / 100 Hz 必须完整解算");
  assert.equal(m.steadyMode, "exact");
  assert.equal(m.steadyFromSec, 6);
  assert.equal(m.numericalHealthChecked, true);
  assert.equal(m.numericalFaults, 0);
  assert.equal(m.covarianceResets, 0);
  for (const key of ["rmse", "steadyRmse", "max", "p95"] as const) assert.ok(Number.isFinite(m[key]) && m[key] >= 0, key);
  assert.ok(m.convergedAt === null || Number.isFinite(m.convergedAt) && m.convergedAt >= 0 && m.convergedAt <= 20);
  for (const [mean, count, steadyMean, steadyCount] of DIAGNOSTICS) {
    const empty = count === "nisMagCount" && !magEnabled;
    for (const [mk, ck] of [[mean, count], [steadyMean, steadyCount]] as const) {
      assert.ok(Number.isSafeInteger(m[ck]) && m[ck]! >= 0 && m[ck]! <= m.n, ck);
      if (empty) { assert.equal(m[ck], 0); assert.ok(Number.isNaN(m[mk]), `${mk} 缺失不得补零`); }
      else { assert.ok(m[ck]! > 0, ck); assert.ok(Number.isFinite(m[mk]) && m[mk]! >= 0, mk); }
    }
    assert.ok(m[steadyCount]! <= m[count]!);
  }
  for (const key of ["nisAccelRejectedCount", "nisMagRejectedCount"] as const) assert.ok(Number.isSafeInteger(m[key]) && m[key]! >= 0 && m[key]! <= m.n, key);
  if (!magEnabled) assert.equal(m.nisMagRejectedCount, 0);
}
function execute(c: RobustnessCase, seed: number, values: KalmanValues): HeadlessRunResult {
  const config = configured(c, seed, values);
  counts.runner++;
  const run = runExperiment(config, { trackNumericalHealth: true });
  assert.deepEqual(run.config, config, `${c.caseId} 完整冻结配置必须保留`);
  assert.equal(run.termination.reason, "completed");
  assert.ok(Math.abs(run.termination.endSec - 20) < 1e-9);
  assert.ok(Math.abs(run.termination.lastSolveSec! - 20) < 1e-9);
  assert.equal(run.termination.pendingTailSec, 0);
  assert.equal(run.events.some(e => e.type === "align"), false);
  assertHealth(metric(run), config.estimators.kalman.magEnabled);
  assert.ok(metricOf(run, "physical", "kalman"), "完整健康试次必须能被生产评分器使用");
  return run;
}
function pair(c: RobustnessCase, seed: number, baseline: HeadlessRunResult, candidate: HeadlessRunResult): TuningPair {
  assert.equal(baseline.config.seed, seed);
  assert.equal(candidate.config.seed, seed);
  assert.equal(candidate.config.scenario, c.config.scenario);
  assert.deepEqual(candidate.metrics.filter(m => m.id !== "kalman"), baseline.metrics.filter(m => m.id !== "kalman"), "非目标算法指标逐位冻结");
  for (const id of ["pure", "comp", "mahony", "madg"] as const) assert.deepEqual(candidate.finalQuats[id], baseline.finalQuats[id]);
  return { scenario: c.caseId, seed, baseline, candidate };
}
function assertCoverage(pairs: readonly TuningPair[], cases: readonly RobustnessCase[], seeds: readonly number[]): void {
  assert.deepEqual(pairs.map(p => [p.scenario, p.seed]), cases.flatMap(c => seeds.map(seed => [c.caseId, seed])), "不得遗漏、串组、重复或混入其他种子");
}
function assertAccepted(pairs: readonly TuningPair[], selection: TuningSelection): void {
  if (selection.kind !== "locked") return;
  // 仅独立核对固定验收门槛；候选生成、排序与结论全部调用生产评分器。
  const groups = [...new Set(pairs.map(p => p.scenario))].map(id => pairs.filter(p => p.scenario === id));
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const baseline = mean(groups.map(g => mean(g.map(p => metric(p.baseline).steadyRmse))));
  const delta = mean(groups.map(g => mean(g.map(p => metric(p.candidate).steadyRmse - metric(p.baseline).steadyRmse))));
  assert.ok(-delta >= Math.max(0.02, baseline * 0.05) - 1e-12);
  assert.ok(Math.abs(selection.deltaMeanDeg! - delta) < 1e-10);
  for (const group of groups) {
    const b = mean(group.map(p => metric(p.baseline).steadyRmse));
    const d = mean(group.map(p => metric(p.candidate).steadyRmse - metric(p.baseline).steadyRmse));
    assert.ok(d <= Math.max(0.05, b * 0.1) + 1e-12, group[0].scenario);
  }
  for (const p of pairs) {
    const a = metric(p.baseline), b = metric(p.candidate);
    assert.ok(b.max - a.max <= Math.max(1, a.max * 0.2) + 1e-12, `${p.scenario}/${p.seed} 峰值`);
    if (a.convergedAt !== null) assert.notEqual(b.convergedAt, null, `${p.scenario}/${p.seed} 收敛`);
  }
}
function evidence(c: RobustnessCase, seed: number, values: KalmanValues, run: HeadlessRunResult) {
  return { caseId: c.caseId, scenario: c.config.scenario, seed, values, config: run.config, metrics: metric(run), termination: run.termination };
}
function aggregate(runs: HeadlessRunResult[]) {
  const ms = runs.map(metric), mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return {
    trials: ms.length, rmseDeg: mean(ms.map(m => m.rmse)), steadyRmseDeg: mean(ms.map(m => m.steadyRmse)), peakDeg: Math.max(...ms.map(m => m.max)),
    converged: ms.filter(m => m.convergedAt !== null).length, convergedAtSec: ms.map(m => m.convergedAt),
    diagnosticCounts: Object.fromEntries(DIAGNOSTICS.map(([, count, , steadyCount]) => [count, { total: ms.reduce((n, m) => n + m[count]!, 0), steady: ms.reduce((n, m) => n + m[steadyCount]!, 0) }])),
    rejected: { accel: ms.reduce((n, m) => n + m.nisAccelRejectedCount!, 0), mag: ms.reduce((n, m) => n + m.nisMagRejectedCount!, 0) },
    healthChecked: ms.every(m => m.numericalHealthChecked), numericalFaults: ms.reduce((n, m) => n + m.numericalFaults!, 0), covarianceResets: ms.reduce((n, m) => n + m.covarianceResets!, 0),
  };
}

function suite(cases: readonly RobustnessCase[]) {
  const task = taskFor(cases[0].config), generated = generateGrid(task);
  assert.ok(generated.ok, generated.ok ? "" : generated.error);
  const baselineValues = freeze(valuesOf(task.baseConfig.estimators.kalman.params));
  const candidates = freeze(generated.value.map(item => valuesOf(item.effective)));
  assert.equal(candidates.length, candidateKey(baselineValues) === candidateKey(POOR_BASE) ? 11 : 12);
  const baseline = cases.flatMap(c => SEEDS.searchSeeds.map(seed => execute(c, seed, baselineValues)));
  const search = candidates.map(values => ({ values, pairs: cases.flatMap((c, ci) => SEEDS.searchSeeds.map((seed, si) =>
    pair(c, seed, baseline[ci * 3 + si], execute(c, seed, values)))) }));
  for (const item of search) assertCoverage(item.pairs, cases, SEEDS.searchSeeds);
  counts.selections++;
  const selection = freeze(selectLockedCandidate(search, 0.02, undefined, "physical", "kalman"));
  assert.notEqual(selection.kind, "insufficient", selection.reason);
  assert.notEqual(selection.kind, "diagnostic", selection.reason);
  assert.equal(selection.candidate !== null, selection.kind === "locked");
  const locked = selection.candidate ? freeze(valuesOf(selection.candidate)) : null;
  if (locked) assertAccepted(search.find(item => candidateKey(item.values) === candidateKey(locked))!.pairs, selection);
  // 只有一次选参；留出从这里开始，未选出候选时明确复核基线，不借留出重选。
  const verificationValues = locked ?? baselineValues;
  const holdoutPairs = cases.flatMap(c => SEEDS.holdoutSeeds.map(seed => {
    const base = execute(c, seed, baselineValues);
    return pair(c, seed, base, locked ? execute(c, seed, locked) : base);
  }));
  assertCoverage(holdoutPairs, cases, SEEDS.holdoutSeeds);
  counts.holdouts++;
  const acceptance = evaluateHoldout(holdoutPairs, 0.02, undefined, "physical", "kalman");
  assert.equal(acceptance.candidate, null, "留出绝不能生成第二名");
  assert.notEqual(acceptance.kind, "insufficient", acceptance.reason);
  if (!locked) { assert.equal(acceptance.kind, "keep-baseline"); assert.equal(acceptance.deltaMeanDeg, 0); }
  else assertAccepted(holdoutPairs, acceptance);
  const perCase = cases.map(c => {
    const pairs = holdoutPairs.filter(p => p.scenario === c.caseId);
    return { caseId: c.caseId, scenario: c.config.scenario, baseline: aggregate(pairs.map(p => p.baseline)),
      verification: aggregate(pairs.map(p => p.candidate)),
      conclusion: !locked ? "baseline-rechecked-no-recommendation" : acceptance.kind === "locked" ? "locked-candidate-accepted" : "candidate-rejected-keep-baseline" };
  });
  const records = [
    ...cases.flatMap((c, ci) => SEEDS.searchSeeds.map((seed, si) => ({ phase: "baseline", ...evidence(c, seed, baselineValues, baseline[ci * 3 + si]) }))),
    ...search.flatMap(item => item.pairs.map(p => ({ phase: "search", ...evidence(cases.find(c => c.caseId === p.scenario)!, p.seed, item.values, p.candidate) }))),
    ...holdoutPairs.flatMap(p => {
      const c = cases.find(c => c.caseId === p.scenario)!;
      return [{ phase: "holdout-baseline", ...evidence(c, p.seed, baselineValues, p.baseline) },
        ...(locked ? [{ phase: "holdout-locked", ...evidence(c, p.seed, locked, p.candidate) }] : [])];
    }),
  ];
  return { task, candidates, baselineValues, selection, locked, verificationValues, acceptance,
    verificationRole: locked ? "locked-candidate" : "baseline-only", perCase, records, holdoutPairs };
}

type Outage = typeof OUTAGES[number];
function offline(c: RobustnessCase, seed: number, values: KalmanValues, outage: Outage | null) {
  counts.offline++;
  const config = configured(c, seed, values), world = new World(scenarios[config.scenario], seed);
  world.setManualTarget(config.manualTargetDeg!);
  assert.equal(config.magCalibrationApplied, false);
  assert.equal(config.accelCalibrationApplied, false);
  const k = new KalmanEstimator();
  applyTuning(k, config.estimators.kalman);
  k.reset(initialAttitudeOf(config));
  k.trackNumericalHealth = true;
  k.diagFullP = true;
  let snapshot: KalmanStepSnapshot | undefined;
  k.diagnostics = value => { snapshot = value; };
  const makeAccumulator = () => new MetricAccumulator({ plannedEndSec: 20, steadyFromSec: 6 });
  const all = makeAccumulator(), segments = { before: makeAccumulator(), missing: makeAccumulator(), recovery: makeAccumulator(), tail: makeAccumulator() };
  const checkpoints: { t: number; snapshot: KalmanStepSnapshot }[] = [];
  let missingSteps = 0, covarianceAtEntry = 0, covarianceAtExit = 0, restoredAccel = 0, restoredMag = 0;
  const loop = new SolveLoop({
    estimators: [k], solveRateHz: 100, calibrate: { accel: raw => raw, mag: raw => raw }, magEnabled: true, autoCoarseAlign: false,
    onAlign: () => assert.fail("离线驱动不得自动对准"),
    onSolve: ({ t }) => {
      assert.ok(snapshot);
      const snap = snapshot;
      assert.equal(k.numericalFaults, 0, `${outage?.id}/${seed}/${t} 预测与观测必须健康`);
      const phase = t < GAP.fromSec - 1e-9 ? "before" : t < GAP.toSec - 1e-9 ? "missing" : "recovery";
      const err = qAngleBetween(k.q, world.q) * DEG, rel = qMul(world.q, qConj(k.q));
      const nees = k.neesAgainst(world.q, trueGyroBiasRad(config.imu, world.gyroWalk));
      for (const acc of [all, segments[phase], ...(t >= GAP.recoveryFromSec - 1e-9 ? [segments.tail] : [])]) {
        acc.add(err, rel, t); acc.addNees(nees.theta, nees.bias, t);
        acc.addNis(k.telemetry.detail.nisAccel, k.telemetry.detail.nisMag, t, k.telemetry);
        acc.numericalFaults += k.numericalFaults;
        if (k.telemetry.accelAccepted) acc.accelAccepted++;
      }
      if (Math.abs(t - GAP.fromSec) < 1e-8 || Math.abs(t - GAP.toSec + 0.01) < 1e-8 || Math.abs(t - GAP.toSec) < 1e-8 || Math.abs(t - 20) < 1e-8) checkpoints.push({ t, snapshot: snap });
      if (outage && phase === "missing") {
        missingSteps++;
        if (missingSteps === 1) covarianceAtEntry = snap.pDiagInput.slice(0, 3).reduce((a, b) => a + b, 0);
        covarianceAtExit = snap.pDiagFinal.slice(0, 3).reduce((a, b) => a + b, 0);
        for (const channel of ["accel", "mag"] as const) if (outage[channel]) {
          assert.equal(k.telemetry[`${channel}State`], "invalid");
          const obs = snap.observations.find(o => o.channel === channel)!;
          assert.equal(obs.available, false); assert.equal(obs.nis, null); assert.equal(obs.applied, false);
          assert.deepEqual(obs.pFullBefore, obs.pFullAfter, "失效观测不能更新协方差");
        }
        if (outage.accel && outage.mag) {
          assert.deepEqual(snap.qFinal, snap.qPredicted, "双缺失时只预测");
          assert.deepEqual(snap.pFullFinal, snap.pFullPredicted);
          assert.deepEqual(snap.biasFinalRad, snap.biasInputRad);
        }
      }
      if (phase === "recovery") {
        if (k.telemetry.accelState === "applied") restoredAccel++;
        if (k.telemetry.magState === "applied") restoredMag++;
      }
    },
  });
  // 固定 20 s 是 RUN_H 的整倍数；与 runner 一样每步保留原 RUN_H，避免末步舍入漂移。
  for (let step = 0; step < Math.ceil(20 / RUN_H); step++) {
    const sample = world.step(RUN_H, config.imu);
    if (outage && world.t >= GAP.fromSec - 1e-9 && world.t < GAP.toSec - 1e-9) {
      if (outage.accel) sample.accel = [0, 0, 0] as V3;
      if (outage.mag) sample.mag = [0, 0, 0] as V3;
    }
    loop.step(sample, RUN_H, world.t);
  }
  const metrics = all.summary(k), segmentMetrics = Object.fromEntries(Object.entries(segments).map(([key, acc]) => [key, acc.summary(k)]));
  assertHealth(metrics, true);
  assert.equal(checkpoints.length, 4);
  assert.equal(loop.pendingSec, 0); assert.equal(loop.droppedFrames, 0);
  if (outage) {
    assert.equal(missingSteps, 400);
    const missing = segmentMetrics.missing;
    assert.equal(missing.n, 400);
    for (const channel of ["accel", "mag"] as const) {
      const [count, mean, rejected] = channel === "accel" ? ["nisAccelCount", "nisAccelMean", "nisAccelRejectedCount"] as const : ["nisMagCount", "nisMagMean", "nisMagRejectedCount"] as const;
      if (outage[channel]) {
        assert.equal(missing[count], 0, "失效观测不得伪计 NIS"); assert.ok(Number.isNaN(missing[mean])); assert.equal(missing[rejected], 0);
        assert.equal(metrics[count], 1600, "正常观测恢复后精确恢复 NIS 计数");
      } else assert.equal(metrics[count], 2000, "另一路观测必须继续计数");
      assert.ok(segmentMetrics.recovery[count]! > 0);
    }
    assert.equal(missing.neesAttCount, 400); assert.equal(missing.neesBiasCount, 400);
    assert.equal(missing.numericalFaults, 0);
    assert.ok(restoredAccel > 0 && restoredMag > 0, "两路观测恢复应用");
    assert.ok(segmentMetrics.tail.rmse <= GAP.recoveryRmseDeg, `${outage.id}/${seed} 恢复末段 RMSE=${segmentMetrics.tail.rmse}° > 2°`);
    if (outage.accel && outage.mag) {
      assert.ok(covarianceAtExit > covarianceAtEntry, "只预测时姿态不确定度必须增长");
      assert.ok(k.getCovariance().filter((_v, i) => [0, 7, 14].includes(i)).reduce((a, b) => a + b, 0) < covarianceAtExit, "恢复观测后不确定度应回落");
    }
  }
  return { caseId: c.caseId, outage: outage?.id ?? "continuous-control", config, seed, values, metrics, segmentMetrics, checkpoints,
    missingSteps, covarianceAtEntry, covarianceAtExit, restoredAccel, restoredMag, finalQuat: { ...k.q } };
}

save();
console.log(JSON.stringify({ evidence: reportPath, cases: CASES.map(c => c.caseId), seeds: SEEDS }));
test("ESKF 多工况稳健性验收（冻结矩阵、一次锁参、独立留出、观测缺失）", { timeout: 240000 }, async context => {
  let matrix: ReturnType<typeof suite> | undefined;
  let passedChecks = 0;
  try {
    await context.test("预声明工况与 3+8 独立种子，固定生产门槛", () => {
      assert.deepEqual(KALMAN_TUNING_POLICY, POLICY);
      assert.equal(SEEDS.searchSeeds.length, 3); assert.equal(SEEDS.holdoutSeeds.length, 8);
      assert.equal(new Set([...SEEDS.searchSeeds, ...SEEDS.holdoutSeeds]).size, 11);
      assert.equal(new Set(CASES.map(c => c.caseId)).size, 8);
      assert.deepEqual(valuesOf(CASES[0].config.estimators.kalman.params), valuesOf(defaultExperimentConfig().estimators.kalman.params));
      for (const c of [...CASES, POSITIVE]) {
        assert.deepEqual(experimentConfigProblems(c.config), []);
        assert.ok(Object.isFrozen(c.config) && Object.isFrozen(c.config.imu) && Object.isFrozen(c.config.estimators.kalman.params));
        assert.equal(c.config.durationSec, 20); assert.equal(c.config.solveRateHz, 100); assert.equal(c.config.steadyFromSec, 6); assert.equal(c.config.autoCoarseAlign, false);
      }
      passedChecks++;
    });
    await context.test("正常基线：整个工况矩阵只锁定一组参数，再统一复核 8 留出", () => {
      matrix = suite(CASES);
      const { holdoutPairs: _pairs, ...result } = matrix;
      report.matrix = result;
      for (const row of matrix.perCase) console.log(JSON.stringify(row));
      console.log(JSON.stringify({ matrix: { selection: matrix.selection, locked: matrix.locked, acceptance: matrix.acceptance, verificationRole: matrix.verificationRole } }));
      save();
      passedChecks++;
    });
    await context.test("已有劣基线：11 候选正例必须锁定并通过独立留出", () => {
      const positive = suite([POSITIVE]);
      const { holdoutPairs: _pairs, ...result } = positive;
      report.positive = result;
      assert.equal(positive.selection.kind, "locked", positive.selection.reason);
      assert.deepEqual(positive.locked, POSITIVE_BEST);
      assert.equal(positive.acceptance.kind, "locked", positive.acceptance.reason);
      assert.equal(positive.records.length, 52);
      console.log(JSON.stringify({ positive: { selection: positive.selection, acceptance: positive.acceptance, perCase: positive.perCase } }));
      save();
      passedChecks++;
    });
    await context.test("World + SolveLoop：连续输入逐位等价，三种观测缺失各复核 8 种子", () => {
      assert.ok(matrix, "先完成冻结矩阵");
      const c = CASES[0], values = matrix.verificationValues;
      const runs: ReturnType<typeof offline>[] = [];
      report.outages = runs;
      for (const seed of SEEDS.holdoutSeeds) {
        const control = offline(c, seed, values, null);
        const reference: HeadlessRunResult = matrix.holdoutPairs.find(p => p.scenario === c.caseId && p.seed === seed)!.candidate;
        assert.deepEqual(control.metrics, metric(reference), "离线驱动的完整统计必须与 runner 逐位一致");
        assert.deepEqual(control.finalQuat, reference.finalQuats.kalman);
        runs.push(control);
        for (const outage of OUTAGES) runs.push(offline(c, seed, values, outage));
      }
      assert.equal(runs.length, 32);
      for (const outage of OUTAGES) {
        const selected = runs.filter(r => r.outage === outage.id);
        console.log(JSON.stringify({ outage: outage.id, seeds: selected.length, missingSteps: selected.reduce((n, r) => n + r.missingSteps, 0),
          missingNisCounts: selected.map(r => [r.segmentMetrics.missing.nisAccelCount, r.segmentMetrics.missing.nisMagCount]),
          recoveryTailRmseMaxDeg: Math.max(...selected.map(r => r.segmentMetrics.tail.rmse)), numericalFaults: 0, covarianceResets: 0 }));
      }
      passedChecks++;
    });
    assert.equal(counts.selections, 2, "矩阵一次选参 + 独立劣基线一次选参");
    assert.equal(counts.holdouts, 2);
    assert.equal(counts.offline, 32);
    assert.equal(counts.runner, 8 * 3 * 13 + 8 * 8 * (matrix!.locked ? 2 : 1) + 52);
    assert.deepEqual(CASES, report.cases, "原始冻结工况不变");
    assert.equal(passedChecks, 4);
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.stack : String(error);
    throw error;
  } finally {
    report.completedAtIso = new Date().toISOString();
    save();
    context.diagnostic(JSON.stringify({ counts, evidence: reportPath, status: report.status }));
  }
});
