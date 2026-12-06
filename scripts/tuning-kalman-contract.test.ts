/** ESKF Q/R 固定策略、数值健康、只读报告与真实 Node Worker 的契约。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import type { EstimatorRunMetrics, HeadlessRunResult } from "../src/core/runner";
import { comparisonDiff } from "../src/core/comparison-config";
import { buildAiTuningSummary, validateAiSuggestion } from "../src/core/ai-advisor";
import {
  acceptCandidate, applyTuningValues, candidateKey, effectiveBaselineValues, effectiveTuningValues,
  KALMAN_TUNING_POLICY, parseMahonyTuningTask, parseTuningTask, simulationSeedDependent,
  tuningKeys, tuningSeedGroups, TUNING_SCHEMA, type KalmanTuningTask, type KalmanValues, type TuningValues,
} from "../src/core/tuning-spec";
import { generateFromProposals, generateGrid, gridProposals } from "../src/core/tuning-search";
import {
  evaluateHoldout, meanPairDelta, metricOf, pairDelta, selectLockedCandidate, type TuningPair,
} from "../src/core/tuning-score";
import type { TuningDone, TuningRequest, TuningResponse, TuningRunRecord } from "../src/core/tuning-protocol";
import {
  buildTuningReport, serializeTuningReport, validateTuningReport, type TuningReport,
} from "../src/core/tuning-report";

// 独立写明产品规则，避免生产常量与解析器一起放宽时测试仍然通过。
const POLICY = {
  id: "kalman-two-noise/v1", durationSec: 20, searchSeedCount: 3, holdoutSeedCount: 8,
  grid: { gyroNoiseDps: 4, obsNoise: 3 }, maxCandidates: 12,
  ranges: { gyroNoiseDps: { min: 0.01, max: 2 }, obsNoise: { min: 0.005, max: 1 } },
  improvement: { absoluteDeg: 0.02, baselineFraction: 0.05 },
  scenarioRegression: { absoluteDeg: 0.05, baselineFraction: 0.1 },
  peakRegression: { absoluteDeg: 1, baselineFraction: 0.2 },
  frozen: "all-other-parameters-and-switches", ranking: "scenario-equal-steady-rmse",
  incompleteOrUnstable: "insufficient", convergence: "reject-baseline-converged-candidate-unconverged",
  consistency: "diagnostic-only", covarianceReset: "preserve-and-record",
} as const;
const BEST: KalmanValues = { gyroNoiseDps: 0.01, obsNoise: 1 };
const params = (values: KalmanValues): Record<string, number> => ({ gyroNoiseDps: values.gyroNoiseDps, obsNoise: values.obsNoise });
const BASE: KalmanValues = { gyroNoiseDps: 2, obsNoise: 0.005 };
const diagnostics = [
  ["neesThetaMean", "neesAttCount", "steadyNeesAttMean", "steadyNeesAttCount"],
  ["neesBiasMean", "neesBiasCount", "steadyNeesBiasMean", "steadyNeesBiasCount"],
  ["nisAccelMean", "nisAccelCount", "steadyNisAccelMean", "steadyNisAccelCount"],
  ["nisMagMean", "nisMagCount", "steadyNisMagMean", "steadyNisMagCount"],
] as const;

function task(): KalmanTuningTask & { source: "simulation"; simulation: NonNullable<KalmanTuningTask["simulation"]> } {
  const base = defaultExperimentConfig();
  Object.assign(base, {
    seed: 23122, scenario: "manual", durationSec: 20, steadyFromSec: 6, solveRateHz: 100,
    autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0],
  });
  Object.assign(base.imu, {
    gyroBiasDps: 0, gyroWalkDps: 0, linAccel: 0, vibration: 0,
    gyroNoiseDps: 0.2, accelNoise: 1, magNoise: 0.8,
  });
  Object.assign(base.estimators.kalman, { enabled: true, magEnabled: true, kalmanGate: "angle", kalmanResetCov: true });
  base.estimators.kalman.params = params(BASE);
  return {
    schema: TUNING_SCHEMA, estimator: "kalman", source: "simulation", evaluation: "physical",
    baseConfig: base, policy: structuredClone(POLICY),
    parameters: {
      gyroNoiseDps: { control: { min: 0.01, max: 2, step: 0.01 }, search: { min: 0.01, max: 2 } },
      obsNoise: { control: { min: 0.005, max: 1, step: 0.005 }, search: { min: 0.005, max: 1 } },
    },
    simulation: { scenarios: ["manual"], ...tuningSeedGroups(base.seed, "kalman") },
    budget: { maxCandidates: 12 }, minImprovementDeg: 0.02,
  };
}

function metric(steadyRmse = 2): EstimatorRunMetrics {
  return {
    id: "kalman", label: "ESKF", n: 2000, mean: steadyRmse, rmse: steadyRmse,
    max: 10, p50: steadyRmse, p95: steadyRmse + 0.1, steadyRmse,
    tiltRmse: steadyRmse, yawRmse: 0, convergedAt: 1, gateRejects: 0,
    steadyFromSec: 6, steadyMode: "exact", numericalHealthChecked: true,
    numericalFaults: 0, covarianceResets: 0, nisAccelRejectedCount: 0, nisMagRejectedCount: 0,
    neesThetaMean: 1, neesAttCount: 2000, steadyNeesAttMean: 1, steadyNeesAttCount: 1400,
    neesBiasMean: 1, neesBiasCount: 2000, steadyNeesBiasMean: 1, steadyNeesBiasCount: 1400,
    nisAccelMean: 1, nisAccelCount: 2000, steadyNisAccelMean: 1, steadyNisAccelCount: 1400,
    nisMagMean: 1, nisMagCount: 2000, steadyNisMagMean: 1, steadyNisMagCount: 1400,
  };
}
function run(steadyRmse = 2, config = task().baseConfig): HeadlessRunResult {
  return {
    config: structuredClone(config), window: { startSec: 0, endSec: 20 }, metrics: [metric(steadyRmse)],
    finalQuats: {} as HeadlessRunResult["finalQuats"], events: [],
    termination: { reason: "completed", requestedEndSec: 20, endSec: 20, lastSolveSec: 20, pendingTailSec: 0 },
  };
}
function pair(baseline = 2, candidate = 1, scenario = "manual", seed = 1): TuningPair {
  return { scenario, seed, baseline: run(baseline), candidate: run(candidate) };
}
const kalman = (result: Pick<HeadlessRunResult, "metrics">): EstimatorRunMetrics => {
  const found = result.metrics.find(item => item.id === "kalman");
  assert.ok(found, "必须有 Kalman 指标行");
  return found;
};
const select = (pairs: TuningPair[], minimum = 0.02) =>
  selectLockedCandidate([{ values: BEST, pairs }], minimum, undefined, "physical", "kalman");
const holdout = (pairs: TuningPair[]) => evaluateHoldout(pairs, 0.02, undefined, "physical", "kalman");
function noMag(m: EstimatorRunMetrics): void {
  Object.assign(m, { nisMagCount: 0, nisMagMean: NaN, steadyNisMagCount: 0, steadyNisMagMean: NaN, nisMagRejectedCount: 0 });
}
function assertInsufficient(p: TuningPair, label: string): void {
  assert.equal(pairDelta(p, "physical", "kalman").delta, null, label);
  assert.equal(select([p]).kind, "insufficient", label);
  assert.equal(holdout([p]).kind, "insufficient", label);
  assert.equal(holdout([p]).candidate, null, label);
}
function syntheticReport(magnetic = true): TuningReport {
  const t = task();
  t.baseConfig.estimators.kalman.magEnabled = magnetic;
  const grid = generateGrid(t);
  assert.ok(grid.ok);
  const record = (values: KalmanValues, seed: number, origin: TuningRunRecord["origin"], error: number): TuningRunRecord => {
    const config = structuredClone(t.baseConfig);
    config.seed = seed;
    config.estimators.kalman.params = params(values);
    const result = run(error, config);
    if (!magnetic) noMag(kalman(result));
    return { origin, values: { ...values }, scenario: "manual", seed, run: result };
  };
  const baseline = t.simulation!.searchSeeds.map(seed => record(BASE, seed, "baseline", 2));
  const search = grid.value.map(candidate => ({
    candidate,
    runs: t.simulation!.searchSeeds.map(seed => record(candidate.effective as KalmanValues, seed, "search",
      candidateKey(candidate.effective) === candidateKey(BEST) ? 1 : 2)),
  }));
  const pairs = (runs: TuningRunRecord[], base = baseline): TuningPair[] => runs.map((item, i) => ({
    scenario: item.scenario, seed: item.seed, baseline: base[i].run, candidate: item.run,
  }));
  const selection = selectLockedCandidate(search.map(item => ({ values: item.candidate.effective, pairs: pairs(item.runs) })),
    0.02, undefined, "physical", "kalman");
  const baseHoldout = t.simulation!.holdoutSeeds.map(seed => record(BASE, seed, "holdout", 2));
  const candidateHoldout = t.simulation!.holdoutSeeds.map(seed => record(BEST, seed, "holdout", 1));
  const result: TuningDone = {
    buildId: "kalman-contract-synthetic", evaluation: "physical", baseline, search, selection,
    locked: selection.candidate, holdout: [...baseHoldout, ...candidateHoldout],
    acceptance: holdout(pairs(candidateHoldout, baseHoldout)), mode: "validated",
  };
  return buildTuningReport({ createdAtIso: "2026-12-05T00:00:00Z", buildId: result.buildId, task: t, result });
}
function kalmanTask(report: TuningReport): KalmanTuningTask {
  assert.ok(report.task.estimator === "kalman");
  return report.task;
}
function rejectReport(report: TuningReport, change: (copy: TuningReport) => void, label: string, error?: RegExp): void {
  const bad = structuredClone(report);
  change(bad);
  if (error) assert.throws(() => validateTuningReport(bad), error, label);
  else assert.throws(() => validateTuningReport(bad), label);
  assert.throws(() => serializeTuningReport(bad), `导出也须拒绝：${label}`);
}

// 规格与搜索：不需要真实数值运行。
test("Kalman schema=1 固定完整 policy，往返保持独立快照，Mahony 解析器拒绝", () => {
  assert.equal(TUNING_SCHEMA, 1);
  assert.deepEqual(KALMAN_TUNING_POLICY, POLICY);
  const input = task(), before = structuredClone(input), parsed = parseTuningTask(input);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, input);
  assert.deepEqual(parseTuningTask(parsed.value), parsed);
  assert.equal(parseMahonyTuningTask(input).ok, false);
  assert.deepEqual(tuningKeys("kalman"), ["gyroNoiseDps", "obsNoise"]);
  parsed.value.baseConfig.imu.gyroNoiseDps = 0.3;
  assert.deepEqual(input, before, "解析结果不能共享输入的可变配置");
});

test("policy 每个叶值、未知字段和缺失字段都不能篡改", () => {
  const visit = (object: object, path: string[] = []): void => {
    for (const [key, value] of Object.entries(object)) {
      if (value !== null && typeof value === "object") { visit(value, [...path, key]); continue; }
      const t = task();
      let target: Record<string, unknown> = t.policy as unknown as Record<string, unknown>;
      for (const part of path) target = target[part] as Record<string, unknown>;
      target[key] = typeof value === "number" ? value + 1 : `${value}/tampered`;
      assert.equal(parseTuningTask(t).ok, false, [...path, key].join("."));
    }
  };
  visit(POLICY);
  const extra = task(); Object.assign(extra.policy, { allowAi: true });
  assert.equal(parseTuningTask(extra).ok, false);
  assert.equal(parseTuningTask({ ...task(), policy: undefined }).ok, false);
  assert.equal(parseTuningTask({ ...task(), schema: 2 }).ok, false);
});

test("仿真保留物理评价、20秒、预算12、3选参+8留出；无日志引用不得切换来源", () => {
  for (const change of [
    (t: KalmanTuningTask) => Object.assign(t, { source: "recorded-imu" }),
    (t: KalmanTuningTask) => Object.assign(t, { evaluation: "static" }),
    (t: KalmanTuningTask) => Object.assign(t, { evaluation: "diagnostic" }),
    (t: KalmanTuningTask) => { t.baseConfig.durationSec = 19; },
    (t: KalmanTuningTask) => { t.baseConfig.estimators.kalman.enabled = false; },
    (t: KalmanTuningTask) => { t.budget.maxCandidates = 11; },
    (t: KalmanTuningTask) => { t.budget.maxCandidates = 13; },
    (t: KalmanTuningTask) => { t.simulation!.searchSeeds.pop(); },
    (t: KalmanTuningTask) => { t.simulation!.holdoutSeeds.pop(); },
    (t: KalmanTuningTask) => { t.simulation!.holdoutSeeds.push(1); },
    (t: KalmanTuningTask) => { t.minImprovementDeg = 0; },
    (t: KalmanTuningTask) => { t.maxErrorDeg = 180; },
  ]) {
    const t = task(); change(t);
    assert.equal(parseTuningTask(t).ok, false, change.toString());
  }
  for (const steady of [-1, 20, Infinity, NaN]) {
    const t = task(); t.baseConfig.steadyFromSec = steady;
    assert.equal(parseTuningTask(t).ok, false, `steadyFromSec=${steady}`);
  }
});

test("Q/R 固定搜索范围与精确参数白名单拒绝缩域、扩域、跨算法和额外开关", () => {
  for (const key of ["gyroNoiseDps", "obsNoise"] as const) {
    for (const patch of [
      { search: { min: 0, max: 1 } },
      { search: { min: task().parameters[key].search.min, max: 0.5 } },
      { control: { ...task().parameters[key].control, min: 0 } },
      { control: { ...task().parameters[key].control, max: 3 } },
      { control: { ...task().parameters[key].control, step: 0 } },
    ]) {
      const t = task(); Object.assign(t.parameters[key], patch);
      assert.equal(parseTuningTask(t).ok, false, `${key} ${JSON.stringify(patch)}`);
    }
  }
  for (const parameters of [{}, { gyroNoiseDps: task().parameters.gyroNoiseDps },
    { ...task().parameters, beta: task().parameters.obsNoise }, { ...task().parameters, magEnabled: true }]) {
    assert.equal(parseTuningTask({ ...task(), parameters }).ok, false);
  }
});

test("恶意 min/max/step 普通对象不触发隐式字符串转换，解析返回拒绝且不抛异常", () => {
  for (const key of ["gyroNoiseDps", "obsNoise"] as const) {
    for (const field of ["min", "max", "step"] as const) {
      const t = task(); Object.assign(t.parameters[key].control, { [field]: { toString: null } });
      assert.doesNotThrow(() => parseTuningTask(t), `${key}.control.${field}`);
      assert.equal(parseTuningTask(t).ok, false);
    }
    for (const field of ["min", "max"] as const) {
      const t = task(); Object.assign(t.parameters[key].search, { [field]: { toString: null } });
      assert.doesNotThrow(() => parseTuningTask(t), `${key}.search.${field}`);
      assert.equal(parseTuningTask(t).ok, false);
    }
  }
});

test("量化按冻结控件原点，先拒绝越界/非有限/少参数，基线必须原样读回", () => {
  const t = task();
  assert.deepEqual(effectiveTuningValues(t, { gyroNoiseDps: 0.016, obsNoise: 0.008 }),
    { ok: true, value: { gyroNoiseDps: 0.02, obsNoise: 0.01 } });
  assert.deepEqual(effectiveBaselineValues(t), { ok: true, value: BASE });
  for (const value of [0, 2.01, NaN, Infinity, -Infinity]) {
    assert.equal(effectiveTuningValues(t, { ...BEST, gyroNoiseDps: value }).ok, false);
  }
  for (const value of [0, 1.001, NaN, Infinity]) assert.equal(effectiveTuningValues(t, { ...BEST, obsNoise: value }).ok, false);
  for (const value of [{ gyroNoiseDps: 0.01 }, { ...BEST, beta: 0.1 }, { ...BEST, magEnabled: false }]) {
    assert.equal(effectiveTuningValues(t, value).ok, false);
  }
  t.baseConfig.estimators.kalman.params.gyroNoiseDps = 0.016;
  assert.equal(parseTuningTask(t).ok, false, "不能把基线舍入后冒充原始配置");
});

test("seed 表确定可复现且 3+8 互斥，重复/相交/非 uint32 种子拒绝", () => {
  const groups = tuningSeedGroups(23122, "kalman");
  assert.deepEqual(groups, tuningSeedGroups(23122, "kalman"));
  assert.equal(groups.searchSeeds.length, 3);
  assert.equal(groups.holdoutSeeds.length, 8);
  assert.equal(new Set([...groups.searchSeeds, ...groups.holdoutSeeds]).size, 11);
  assert.equal(simulationSeedDependent(task().baseConfig), true);
  for (const value of [groups.searchSeeds[0], groups.holdoutSeeds[1], -1, 2 ** 32, 1.5, NaN]) {
    const t = task(); t.simulation!.holdoutSeeds[0] = value;
    assert.equal(parseTuningTask(t).ok, false, `种子 ${value}`);
  }
  assert.equal(tuningSeedGroups(23122).holdoutSeeds.length, 2, "不改旧算法的 3+2 种子规则");
});

test("其他参数和开关冻结当前值，磁/门控/resetCov 无须被强制到某个固定状态", () => {
  for (const magnetic of [false, true]) for (const reset of [false, true]) for (const gate of ["angle", "mahalanobis"] as const) {
    const t = task();
    Object.assign(t.baseConfig.estimators.kalman, { magEnabled: magnetic, kalmanResetCov: reset, kalmanGate: gate, kalmanChi2: 7 });
    t.baseConfig.estimators.mahony.params = { kp: 2.5, ki: 0.2 };
    t.baseConfig.estimators.comp.rampEnabled = false;
    const parsed = parseTuningTask(t);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.baseConfig, t.baseConfig);
    const changed = applyTuningValues(parsed.value.baseConfig, BEST, "kalman");
    const expected = structuredClone(t.baseConfig); expected.estimators.kalman.params = params(BEST);
    assert.deepEqual(changed, expected);
  }
});

test("固定 4×3 对数网格完整有序，基线角点排除后恰为 11 个唯一候选", () => {
  const t = task(), proposals = gridProposals(t), grid = generateGrid(t);
  assert.ok(proposals.ok && grid.ok);
  assert.equal(proposals.value.length, 12);
  assert.deepEqual(grid, generateGrid(t, { kp: 1, ki: 1 }), "旧 Mahony 网格选项不能改 Kalman 点数");
  const expected = [0.01, 0.06, 0.34, 2].flatMap(gyroNoiseDps => [0.005, 0.07, 1].map(obsNoise => ({ gyroNoiseDps, obsNoise })))
    .filter(value => candidateKey(value) !== candidateKey(BASE));
  assert.deepEqual(grid.value.map(item => item.effective), expected);
  assert.equal(grid.value.length, 11);
  assert.equal(new Set(grid.value.map(item => candidateKey(item.effective))).size, 11);
  assert.ok(grid.value.every(item => item.origin === "grid" && Object.keys(item.effective).sort().join() === "gyroNoiseDps,obsNoise"));
  assert.deepEqual(acceptCandidate(t, BASE, "grid", new Set()), { ok: true, value: null });
  assert.deepEqual(acceptCandidate(t, BEST, "grid", new Set([candidateKey(BEST)])), { ok: true, value: null });
  assert.equal(acceptCandidate(t, BEST, "grid", new Set(Array.from({ length: 12 }, (_, i) => `seen-${i}`))).ok, false);
});

test("本地网格以外的 AI/user/refine 候选和 AI 摘要全部拒绝", () => {
  for (const origin of ["ai", "user", "refine"] as const) {
    assert.equal(acceptCandidate(task(), BEST, origin, new Set()).ok, false);
    assert.equal(generateFromProposals(task(), [BEST], origin).ok, false);
  }
  assert.throws(() => validateAiSuggestion({ candidates: [BEST] }, "kalman"), /算法/);
  assert.throws(() => buildAiTuningSummary(task(), {} as TuningDone), /不发送 AI/);
});

test("apply 只改 Kalman 两参数，原配置不变，跨算法/额外字段/非有限值拒绝", () => {
  const t = task(), before = structuredClone(t.baseConfig);
  const changed = applyTuningValues(t.baseConfig, BEST, "kalman");
  assert.deepEqual(comparisonDiff(before, changed), ["estimators.kalman.params.gyroNoiseDps", "estimators.kalman.params.obsNoise"]);
  const expected = structuredClone(before); expected.estimators.kalman.params = params(BEST);
  assert.deepEqual(changed, expected);
  assert.deepEqual(t.baseConfig, before);
  for (const bad of [{ beta: 0.1 }, { kp: 1, ki: 0.1 }, { ...BEST, alpha: 1 }, { ...BEST, obsNoise: Infinity }]) {
    assert.throws(() => applyTuningValues(before, bad as unknown as TuningValues, "kalman"));
  }
  assert.throws(() => applyTuningValues(before, BEST, "mahony"));
});

// 评分：合成数值专门覆盖阈值两侧，不重复运行实际网格。
test("健康标记必须显式 true，numericalFaults/covarianceResets 必须显式 0", () => {
  assert.equal(select([pair()]).kind, "locked");
  for (const side of ["baseline", "candidate"] as const) {
    for (const [key, values] of [
      ["numericalHealthChecked", [undefined, false, 1, "true"]],
      ["numericalFaults", [undefined, 1, -1, NaN]],
      ["covarianceResets", [undefined, 1, -1, NaN]],
    ] as const) for (const value of values) {
      const p = pair(); Object.assign(kalman(p[side]), { [key]: value });
      assertInsufficient(p, `${side}.${key}=${value}`);
    }
  }
});

for (const [, , meanKey, countKey] of diagnostics.slice(0, 3)) {
  test(`评分 ${meanKey}/${countKey} 必须正计数及非负有限均值，缺失不补零`, () => {
    for (const side of ["baseline", "candidate"] as const) {
      for (const count of [undefined, 0, -1, NaN, Infinity]) {
        const p = pair(); Object.assign(kalman(p[side]), { [countKey]: count });
        assertInsufficient(p, `${side}.${countKey}=${count}`);
      }
      for (const mean of [undefined, null, -1, NaN, Infinity, -Infinity]) {
        const p = pair(); Object.assign(kalman(p[side]), { [meanKey]: mean });
        assertInsufficient(p, `${side}.${meanKey}=${mean}`);
      }
    }
    const zero = pair(); Object.assign(kalman(zero.candidate), { [meanKey]: 0 });
    assert.equal(select([zero]).kind, "locked", "零二次型是有效诊断值");
  });
}

test("磁关闭且全程零样本允许空稳态；曾有磁样本或冻结配置磁开则必须有稳态磁样本", () => {
  const off = pair();
  for (const result of [off.baseline, off.candidate]) { result.config.estimators.kalman.magEnabled = false; noMag(kalman(result)); }
  assert.equal(select([off]).kind, "locked");
  for (const side of ["baseline", "candidate"] as const) {
    const enabled = structuredClone(off); enabled[side].config.estimators.kalman.magEnabled = true;
    assertInsufficient(enabled, `${side} 磁开不可用全程count0绕过稳态健康`);
    const observed = structuredClone(off); Object.assign(kalman(observed[side]), { nisMagCount: 1, nisMagMean: 1 });
    assertInsufficient(observed, `${side} 全程有磁样本但稳态缺失`);
    for (const value of [undefined, null, -1, NaN, Infinity]) {
      const invalid = pair(); Object.assign(kalman(invalid[side]), { steadyNisMagMean: value });
      assertInsufficient(invalid, `${side} 磁均值=${value}`);
    }
  }
});

test("NIS/NEES 仅诊断，不按大小当卡方阈值或改变 RMSE 排名", () => {
  const p = pair();
  for (const [mean, , steadyMean] of diagnostics) Object.assign(kalman(p.candidate), { [mean]: 1e12, [steadyMean]: 1e12 });
  assert.equal(select([p]).kind, "locked");
  assert.equal(select([p]).deltaMeanDeg, -1);
});

test("改善量绝对下限 .02°，恰好达到可锁定，调用方传 0 或 100 都不改 policy", () => {
  assert.equal(select([pair(0.2, 0.18)], 100).kind, "locked");
  assert.equal(select([pair(0.2, 0.180001)], 0).kind, "keep-baseline");
  assert.equal(holdout([pair(0.2, 0.18)]).kind, "locked");
  assert.equal(holdout([pair(0.2, 0.180001)]).kind, "keep-baseline");
  assert.equal(select([pair(0, 0)]).kind, "keep-baseline", "已完美基线不编造改善");
});

test("改善量相对下限 baseline×5%，恰好达到可锁定，低于门槛保留基线", () => {
  assert.equal(select([pair(2, 1.9)]).kind, "locked");
  assert.equal(select([pair(2, 1.900001)]).kind, "keep-baseline");
  assert.equal(holdout([pair(2, 1.9)]).kind, "locked");
  assert.equal(holdout([pair(2, 1.900001)]).kind, "keep-baseline");
});

for (const [baseline, limit] of [[0.2, 0.05], [2, 0.2]]) {
  test(`每工况退化≤max(.05,baseline×.1)：baseline=${baseline}，边界=${limit}`, () => {
    const passes = [pair(baseline, baseline + limit, "hover"), pair(10, 1, "violent")];
    assert.equal(select(passes).kind, "locked");
    assert.equal(holdout(passes).kind, "locked");
    const fails = structuredClone(passes); kalman(fails[0].candidate).steadyRmse += 1e-5;
    assert.equal(select(fails).kind, "keep-baseline", "整体改善不能掩盖单工况退化");
    assert.equal(holdout(fails).kind, "keep-baseline");
  });
}

for (const [baselinePeak, limit] of [[3, 1], [10, 2]]) {
  test(`每试次峰值退化≤max(1,baseline×.2)：peak=${baselinePeak}，边界=${limit}`, () => {
    const p = pair(); kalman(p.baseline).max = baselinePeak; kalman(p.candidate).max = baselinePeak + limit;
    assert.equal(select([p]).kind, "locked");
    assert.equal(holdout([p]).kind, "locked");
    kalman(p.candidate).max += 1e-5;
    assert.equal(select([p, pair(2, 0.5, "manual", 2)]).kind, "keep-baseline", "不能用其他种子平均掉一次峰值退化");
    assert.equal(holdout([p]).kind, "keep-baseline");
  });
}

test("基线已收敛时候选未收敛必须淘汰；双方未收敛不额外伪造限制", () => {
  const p = pair(); kalman(p.candidate).convergedAt = null;
  assert.equal(select([p]).kind, "keep-baseline");
  assert.equal(holdout([p]).kind, "keep-baseline");
  kalman(p.baseline).convergedAt = null;
  assert.equal(select([p]).kind, "locked");
});

test("工况等权：先按工况平均，不按试次数量或样本量加权", () => {
  const pairs = [pair(2, 1, "hover"), ...Array.from({ length: 5 }, (_, i) => pair(10, 7, "violent", i + 2))];
  kalman(pairs[0].candidate).n = 20;
  assert.equal(meanPairDelta(pairs.map(p => pairDelta(p, "physical", "kalman"))), -2);
  assert.equal(select(pairs).deltaMeanDeg, -2);
  const threshold = [pair(0.2, 0.19, "hover"), ...Array.from({ length: 5 }, (_, i) => pair(10, 9.5, "violent", i + 2))];
  assert.equal(select(threshold).kind, "locked", "改善量的 baseline 也必须按工况等权");
});

test("缺行/无样本/取消/非有限/early-stop 返回 insufficient，不能被剩余好结果补零", () => {
  assert.equal(select([]).kind, "insufficient");
  for (const side of ["baseline", "candidate"] as const) for (const change of [
    (r: HeadlessRunResult) => { r.metrics = []; },
    (r: HeadlessRunResult) => { kalman(r).n = 0; },
    (r: HeadlessRunResult) => { kalman(r).steadyRmse = NaN; },
    (r: HeadlessRunResult) => { kalman(r).p95 = Infinity; },
    (r: HeadlessRunResult) => { kalman(r).max = NaN; },
    (r: HeadlessRunResult) => { kalman(r).steadyMode = "early-stop"; },
    (r: HeadlessRunResult) => { r.termination.reason = "cancelled"; },
  ]) {
    const p = pair(); change(p[side]); assertInsufficient(p, `${side} ${change.toString()}`);
    assert.equal(select([pair(), p]).kind, "insufficient", "不能跳过同一候选的坏试次");
  }
});

test("只评分 Kalman 行，不借其他算法的改善或缺行作回退", () => {
  const p = pair(2, 3);
  p.baseline.metrics.push({ ...metric(10), id: "mahony" });
  p.candidate.metrics.push({ ...metric(0), id: "mahony" });
  assert.equal(pairDelta(p, "physical", "kalman").delta, 1);
  assert.equal(select([p]).kind, "keep-baseline");
  p.candidate.metrics.shift();
  assert.equal(metricOf(p.candidate, "physical", "kalman"), null);
});

test("选参冻结次序打平保留先行者，留出失败不试第二名且候选永远为 null", () => {
  const second: KalmanValues = { gyroNoiseDps: 0.06, obsNoise: 1 };
  const selected = selectLockedCandidate([
    { values: BEST, pairs: [pair(2, 1)] }, { values: second, pairs: [pair(2, 1)] },
  ], 0.02, undefined, "physical", "kalman");
  assert.deepEqual(selected.candidate, BEST);
  for (const pairs of [[pair(2, 2.1)], [pair(2, 1)], []]) {
    const acceptance = holdout(pairs);
    assert.equal(acceptance.candidate, null);
  }
  const failure = holdout([pair(2, 2.1)]);
  assert.equal(failure.kind, "keep-baseline");
  assert.match(failure.reason, /不试第二名/);
  assert.ok(failure.deltaMeanDeg! > 0, "失败仍须保留实际退化值");
});

// 报告：完整固定网格的合成证据，反例不会消耗真实留出。
test("报告导出/导入完整 policy 与 11 候选、3+8 配对，只读且不改输入", () => {
  const report = syntheticReport(), before = structuredClone(report);
  const parsed = validateTuningReport(JSON.parse(serializeTuningReport(report)));
  assert.deepEqual(parsed, before);
  assert.deepEqual(report, before);
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.restore, "read-only");
  assert.deepEqual(kalmanTask(parsed).policy, POLICY);
  assert.equal(parsed.baseline.length, 3);
  assert.equal(parsed.search.length, 11);
  assert.equal(parsed.holdout.length, 16);
  assert.equal(parsed.acceptance?.kind, "locked");
  assert.equal(parsed.acceptance?.candidate, null);
  assert.equal(parsed.aiSearch, undefined);
  assert.equal("config" in parsed.baseline[0], false);
  assert.equal("finalQuats" in parsed.baseline[0], false);
});

test("报告拒绝更改固定策略、预算、搜索域和留出种子互斥性", () => {
  const report = syntheticReport();
  for (const change of [
    (r: TuningReport) => { Object.assign(kalmanTask(r).policy, { id: "kalman-two-noise/v2" }); },
    (r: TuningReport) => { Object.assign(kalmanTask(r).policy.improvement, { absoluteDeg: 0 }); },
    (r: TuningReport) => { r.task.budget.maxCandidates = 11; },
    (r: TuningReport) => { r.task.parameters.gyroNoiseDps!.search.min = 0.02; },
    (r: TuningReport) => { r.task.simulation!.holdoutSeeds[0] = r.task.simulation!.searchSeeds[0]; },
  ]) rejectReport(report, change, change.toString(), /任务非法/);
});

test("报告要求完整固定网格顺序；遗漏、换序、重复、候选量化或跨算法伪造拒绝", () => {
  const report = syntheticReport();
  for (const change of [
    (r: TuningReport) => { r.search.pop(); },
    (r: TuningReport) => { [r.search[0], r.search[1]] = [r.search[1], r.search[0]]; },
    (r: TuningReport) => { r.search[1] = r.search[0]; },
    (r: TuningReport) => { r.search[0].candidate.effective = BASE; },
    (r: TuningReport) => { r.search[0].candidate.proposed = { beta: 0.1 }; },
    (r: TuningReport) => { r.search[0].candidate.origin = "ai"; },
  ]) rejectReport(report, change, change.toString());
});

for (const phase of ["baseline", "search", "holdout"] as const) {
  test(`报告 ${phase} 诊断 Count 必须为非负安全整数且≤n，稳态 Count≤全程 Count`, () => {
    const report = syntheticReport();
    const row = (r: TuningReport): EstimatorRunMetrics => kalman(phase === "search" ? r.search[0].runs[0] : r[phase][0]);
    for (const key of [...diagnostics.flatMap(([, count, , steadyCount]) => [count, steadyCount]), "nisAccelRejectedCount", "nisMagRejectedCount"] as const) {
      for (const value of [-1, 0.5, undefined, NaN, Infinity, 2001]) {
        rejectReport(report, r => { Object.assign(row(r), { [key]: value }); }, `${phase}.${key}=${value}`);
      }
    }
    for (const [, count, , steadyCount] of diagnostics) {
      rejectReport(report, r => { Object.assign(row(r), { [count]: 1, [steadyCount]: 2 }); }, `${phase}.${steadyCount}>${count}`);
    }
  });
}

for (const [mean, count, steadyMean, steadyCount] of diagnostics) {
  test(`报告 ${mean}/${steadyMean} 有样本时不可空/负/非有限，空均值仅允许 count0`, () => {
    const report = syntheticReport();
    for (const key of [mean, steadyMean]) for (const value of [null, -1, NaN, Infinity, undefined]) {
      rejectReport(report, r => { Object.assign(kalman(r.baseline[0]), { [key]: value }); }, `${key}=${value}`);
    }
    for (const [meanKey, countKey] of [[mean, count], [steadyMean, steadyCount]]) {
      rejectReport(report, r => { Object.assign(kalman(r.baseline[0]), { [countKey]: 0, [meanKey]: 0 }); }, `${countKey}=0 不得伪造零均值`);
    }
  });
}

test("报告磁关零样本 NaN 导出为 null/0并可复验，不能伪造正 Count 或均值", () => {
  const report = syntheticReport(false);
  const parsed = validateTuningReport(JSON.parse(serializeTuningReport(report)));
  for (const record of [...parsed.baseline, ...parsed.search.flatMap(item => item.runs), ...parsed.holdout]) {
    const m = kalman(record);
    assert.equal(m.nisMagMean, null); assert.equal(m.nisMagCount, 0);
    assert.equal(m.steadyNisMagMean, null); assert.equal(m.steadyNisMagCount, 0);
    assert.equal(m.numericalHealthChecked, true);
  }
  rejectReport(report, r => { Object.assign(kalman(r.baseline[0]), { nisMagCount: 1 }); }, "null 均值不能冒充有样本");
  rejectReport(report, r => { Object.assign(kalman(r.baseline[0]), { nisMagMean: 0 }); }, "无样本不能冒充零 NIS");
  rejectReport(report, r => { Object.assign(kalman(r.baseline[0]), { nisMagCount: 1, nisMagMean: 0, steadyNisMagCount: 1, steadyNisMagMean: 0 }); }, "冻结磁关不能伪造磁样本");
});

test("报告磁开但全程观测缺失可导出 insufficient，不得生成锁定/验收或补造零均值", () => {
  const report = syntheticReport(false);
  kalmanTask(report).baseConfig.estimators.kalman.magEnabled = true;
  report.mode = "exploratory"; report.locked = null; report.holdout = []; report.acceptance = null;
  report.selection = { kind: "insufficient", candidate: null, deltaMeanDeg: null, reason: "冻结磁开但观测缺失" };
  const parsed = validateTuningReport(JSON.parse(serializeTuningReport(report)));
  assert.equal(parsed.selection.kind, "insufficient");
  assert.equal(parsed.locked, null); assert.equal(parsed.acceptance, null);
  for (const record of [...parsed.baseline, ...parsed.search.flatMap(item => item.runs)]) {
    const m = kalman(record);
    assert.equal(m.nisMagCount, 0); assert.equal(m.nisMagMean, null);
    assert.equal(m.steadyNisMagCount, 0); assert.equal(m.steadyNisMagMean, null);
    assert.equal(m.numericalHealthChecked, true);
  }
  rejectReport(parsed, r => { r.locked = BEST; r.selection = { kind: "locked", candidate: BEST, deltaMeanDeg: -1, reason: "伪造通过" }; }, "缺磁证据不得伪造推荐", /结论/);
});

test("报告各阶段显式健康标记，冻结磁开不能清空磁证据后仍声称锁定", () => {
  const report = syntheticReport();
  for (const phase of ["baseline", "search", "holdout"] as const) {
    const row = (r: TuningReport) => kalman(phase === "search"
      ? r.search.find(item => candidateKey(item.candidate.effective) === candidateKey(BEST))!.runs[0]
      : r[phase][0]);
    for (const value of [undefined, false, 1, "true"]) {
      rejectReport(report, r => { Object.assign(row(r), { numericalHealthChecked: value }); }, `${phase} 健康=${value}`);
    }
    rejectReport(report, r => { Object.assign(row(r), { nisMagCount: 0, nisMagMean: null, steadyNisMagCount: 0, steadyNisMagMean: null }); }, `${phase} 磁开却无磁证据`);
  }
});

test("报告 AI 字段即使零请求也拒绝，不能为 Kalman 注入 AI 轮次", () => {
  const report = syntheticReport();
  rejectReport(report, r => { r.aiSearch = { requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8, rounds: [] }; }, "Kalman aiSearch 字段必须拒绝", /AI/);
});

test("报告配对不可漏试次、串 seed、换锁定值，留出失败不能虚报通过或换第二名", () => {
  const report = syntheticReport();
  for (const change of [
    (r: TuningReport) => { r.search[0].runs.pop(); },
    (r: TuningReport) => { r.holdout.pop(); },
    (r: TuningReport) => { r.holdout[0].seed = r.task.simulation!.searchSeeds[0]; },
    (r: TuningReport) => { r.locked = r.search[1].candidate.effective; },
    (r: TuningReport) => { r.acceptance!.candidate = r.search[1].candidate.effective; },
    (r: TuningReport) => { kalman(r.holdout[8]).steadyRmse = 20; },
  ]) rejectReport(report, change, change.toString());
  const failed = structuredClone(report);
  for (const record of failed.holdout.slice(8)) kalman(record).steadyRmse = 2.1;
  const pairs = failed.holdout.slice(8).map((item, i): TuningPair => ({
    scenario: item.scenario, seed: item.seed,
    baseline: failed.holdout[i] as unknown as HeadlessRunResult,
    candidate: item as unknown as HeadlessRunResult,
  }));
  failed.acceptance = holdout(pairs);
  assert.equal(failed.acceptance.kind, "keep-baseline");
  assert.equal(failed.acceptance.candidate, null);
  assert.deepEqual(validateTuningReport(failed).locked, BEST, "失败仍保留同一选参锁定值，不应用第二名");
});

// Worker 生命周期：任何断言失败、线程异常、超时都要拒绝等待并在 finally terminate。
type FixtureResponse = TuningResponse | { type: "fixture-ready" };
async function withWorker(signal: AbortSignal, body: (
  worker: Worker, messages: TuningResponse[], wait: (predicate: (m: FixtureResponse) => boolean) => Promise<FixtureResponse>,
) => Promise<void>): Promise<void> {
  const worker = new Worker(new URL("./fixtures/tuning-worker-bootstrap.mjs", import.meta.url), { execArgv: [] });
  const all: FixtureResponse[] = [], messages: TuningResponse[] = [];
  const pending = new Set<{ predicate: (m: FixtureResponse) => boolean; resolve: (m: FixtureResponse) => void; reject: (e: Error) => void }>();
  let failure: Error | undefined;
  const fail = (error: Error): void => {
    failure = error;
    for (const waiter of [...pending]) waiter.reject(error);
  };
  const abort = (): void => { fail(new Error("Kalman Worker 测试超时或已取消")); void worker.terminate(); };
  signal.addEventListener("abort", abort, { once: true });
  worker.on("error", fail);
  worker.on("exit", code => { fail(new Error(`Kalman Worker 提前退出：${code}`)); });
  worker.on("message", (message: FixtureResponse) => {
    all.push(message);
    if (message.type !== "fixture-ready") messages.push(message);
    for (const waiter of [...pending]) if (waiter.predicate(message)) waiter.resolve(message);
  });
  const wait = (predicate: (m: FixtureResponse) => boolean): Promise<FixtureResponse> => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return; }
    const found = all.find(predicate);
    if (found) { resolve(found); return; }
    const timer = setTimeout(() => waiter.reject(new Error("Kalman Worker 响应超过 115 秒")), 115000);
    const waiter = {
      predicate,
      resolve: (m: FixtureResponse): void => { clearTimeout(timer); pending.delete(waiter); resolve(m); },
      reject: (e: Error): void => { clearTimeout(timer); pending.delete(waiter); reject(e); },
    };
    pending.add(waiter);
  });
  try {
    await wait(m => m.type === "fixture-ready");
    await body(worker, messages, wait);
  } finally {
    signal.removeEventListener("abort", abort);
    fail(new Error("Kalman Worker 测试已收尾"));
    await worker.terminate();
  }
}
const terminal = (jobId: number) => (m: FixtureResponse): boolean =>
  m.type !== "fixture-ready" && m.jobId === jobId && ["done", "error", "cancelled"].includes(m.type);
function assertHealthy(result: HeadlessRunResult): void {
  const m = kalman(result);
  assert.equal(result.termination.reason, "completed");
  assert.equal(m.numericalHealthChecked, true);
  assert.equal(m.numericalFaults, 0);
  assert.equal(m.covarianceResets, 0);
  assert.equal(m.steadyMode, "exact");
  assert.ok(Math.abs(m.steadyFromSec! - 6) < 0.011);
  for (const [mean, count, steadyMean, steadyCount] of diagnostics) {
    assert.ok(Number.isSafeInteger(m[count]) && m[count]! > 0 && m[count]! <= m.n, count);
    assert.ok(Number.isSafeInteger(m[steadyCount]) && m[steadyCount]! > 0 && m[steadyCount]! <= m[count]!, steadyCount);
    assert.ok(Number.isFinite(m[mean]) && m[mean]! >= 0, mean);
    assert.ok(Number.isFinite(m[steadyMean]) && m[steadyMean]! >= 0, steadyMean);
  }
}

test("实际 Node Worker：唯一一次 11 候选 grid + 8 留出 verify，报告与非目标数值逐位一致", { timeout: 120000 }, async context => {
  await withWorker(context.signal, async (worker, messages, wait) => {
    const t = task(), frozen = structuredClone(t), buildId = "kalman-contract-worker";
    for (const [index, candidateInput] of [{ candidates: [BEST] }, { singleCandidate: BEST }].entries()) {
      const jobId = index + 1;
      worker.postMessage({ type: "start", jobId, task: t, buildId, ...candidateInput } satisfies TuningRequest);
      const rejected = await wait(terminal(jobId));
      assert.ok(rejected.type === "error"); assert.match(rejected.message, /不接受 AI/);
    }
    assert.equal(messages.every(m => m.type === "error"), true, "AI 请求拒绝前不能开始任何运行");
    worker.postMessage({ type: "start", jobId: 3, task: { ...t, deferHoldout: true }, buildId } satisfies TuningRequest);
    const searched = await wait(terminal(3));
    assert.ok(searched.type === "done", searched.type === "error" ? searched.message : searched.type);
    const search = searched.result;
    assert.equal(search.baseline.length, 3);
    assert.equal(search.search.length, 11);
    assert.equal(search.mode, "exploratory");
    assert.deepEqual(search.holdout, []);
    assert.equal(search.acceptance, null);
    assert.equal(search.selection.kind, "locked", search.selection.reason as string);
    assert.deepEqual(search.locked, BEST, search.selection.reason);
    assert.deepEqual(search.search.map(item => item.runs.map(r => r.seed)), Array.from({ length: 11 }, () => t.simulation!.searchSeeds));
    assert.ok(messages.filter(m => m.jobId === 3 && m.type === "progress").every(m => m.type === "progress" && m.total === 36));
    worker.postMessage({ type: "start", jobId: 4, task: t, buildId, verifyCandidate: search.locked! } satisfies TuningRequest);
    const verified = await wait(terminal(4));
    assert.ok(verified.type === "done", verified.type === "error" ? verified.message : verified.type);
    const verify = verified.result;
    assert.deepEqual(verify.baseline, []); assert.deepEqual(verify.search, []);
    assert.deepEqual(verify.locked, BEST);
    assert.equal(verify.holdout.length, 16);
    assert.equal(verify.mode, "validated");
    assert.equal(verify.acceptance?.kind, "locked", verify.acceptance?.reason ?? "缺少留出验收");
    assert.equal(verify.acceptance?.candidate, null);
    assert.deepEqual(verify.holdout.map(r => [r.seed, r.values]), t.simulation!.holdoutSeeds.flatMap(seed => [[seed, BASE], [seed, BEST]]));
    assert.equal(messages.filter(m => m.jobId === 4 && m.type === "progress").length, 16, "verify 只跑锁定候选与基线，不重跑选参");
    const allRecords = [...search.baseline, ...search.search.flatMap(item => item.runs), ...verify.holdout];
    assert.equal(allRecords.length, 52);
    for (const record of allRecords) {
      assertHealthy(record.run);
      const expected = structuredClone(t.baseConfig);
      expected.seed = record.seed; expected.scenario = record.scenario;
      expected.estimators.kalman.params = params(record.values as KalmanValues);
      assert.deepEqual(record.run.config, expected, "非目标配置/所有开关必须逐位冻结");
      const base = record.origin === "holdout"
        ? verify.holdout.find(item => item.seed === record.seed && candidateKey(item.values) === candidateKey(BASE))!
        : search.baseline.find(item => item.seed === record.seed)!;
      assert.deepEqual(record.run.metrics.filter(m => m.id !== "kalman"), base.run.metrics.filter(m => m.id !== "kalman"), "其他四算法指标必须逐位相同");
      for (const id of ["pure", "comp", "mahony", "madg"] as const) assert.deepEqual(record.run.finalQuats[id], base.run.finalQuats[id]);
    }
    const completed: TuningDone = { ...search, holdout: verify.holdout, acceptance: verify.acceptance, mode: verify.mode };
    const report = buildTuningReport({ createdAtIso: "2026-12-05T00:00:00Z", buildId, task: t, result: completed });
    const imported = validateTuningReport(JSON.parse(serializeTuningReport(report)));
    assert.deepEqual(imported, report, "下载使用的序列化 JSON 必须可复验");
    assert.deepEqual(kalmanTask(imported).policy, POLICY);
    for (const record of [...imported.baseline, ...imported.search.flatMap(item => item.runs), ...imported.holdout]) {
      assert.equal(kalman(record).numericalHealthChecked, true);
    }
    assert.deepEqual(t, frozen, "运行/导出/导入不得改变冻结任务");
    const applied = applyTuningValues(t.baseConfig, search.locked!, "kalman");
    const expectedApplied = structuredClone(frozen.baseConfig); expectedApplied.estimators.kalman.params = params(BEST);
    assert.deepEqual(applied, expectedApplied);
    context.diagnostic(`真实运行 52 次；赢家 ${JSON.stringify(search.locked)}；选参 Δ=${search.selection.deltaMeanDeg}°；留出 Δ=${verify.acceptance?.deltaMeanDeg}°；全程健康检查 true，故障/协方差异常重置均 0`);
  });
});

// 主代理的浏览器下载完成后可传入既有报告路径，只读复验，不创建额外文件。
if (process.env.TUNING_KALMAN_REPORT_PATH) {
  test("实际下载的 Kalman 报告通过只读复验且保留健康诊断与固定策略", () => {
    const report = validateTuningReport(JSON.parse(readFileSync(process.env.TUNING_KALMAN_REPORT_PATH!, "utf8")));
    assert.equal(report.task.estimator, "kalman");
    assert.deepEqual(kalmanTask(report).policy, POLICY);
    assert.equal(report.restore, "read-only");
    assert.equal(report.search.length, 11);
    assert.equal(report.holdout.length, 16);
    assert.equal(report.acceptance?.kind, "locked");
    assert.equal(report.aiSearch, undefined);
    for (const record of [...report.baseline, ...report.search.flatMap(item => item.runs), ...report.holdout]) {
      const m = kalman(record);
      assert.equal(m.numericalHealthChecked, true);
      assert.equal(m.numericalFaults, 0); assert.equal(m.covarianceResets, 0);
      assert.ok(metricOf(record as unknown as HeadlessRunResult, "physical", "kalman"));
    }
  });
}
