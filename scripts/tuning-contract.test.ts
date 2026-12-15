/** Mahony / Madgwick 调参纯函数与实际 Node Worker 的契约。 */
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { runTrace, runExperiment, runExperimentDetailed, runExperimentDetailedAsync, MetricAccumulator, type HeadlessRunResult } from "../src/core/runner";
import { acceptCandidate, applyTuningValues, candidateKey, effectiveBaselineValues, effectiveTuningValues, parseMahonyTuningTask, parseTuningTask, quantizeTuningValue, simulationSeedDependent, tuningKeys, tuningSeedGroups, TUNING_SCHEMA, type MadgwickTuningTask, type MahonyTuningTask, type SimulationTuningTask, type TuningDatasetRef } from "../src/core/tuning-spec";
import { generateGrid } from "../src/core/tuning-search";
import { evaluateHoldout, pairDelta, sameTuningValues, selectLockedCandidate, type TuningPair } from "../src/core/tuning-score";
import { comparisonDiff } from "../src/core/comparison-config";
import type { TuningRequest, TuningResponse } from "../src/core/tuning-protocol";
import type { RecordedDataset } from "../src/core/tuning-recorded";
import { parseImuCsv, type ReplayFrame } from "../src/core/replay";
import { ReplayPlayer } from "../src/core/replay-player";
import { SolveLoop } from "../src/core/solve-loop";
import { serializeRawImuCsv, type RawRow } from "../src/core/csv-export";
import { ComplementaryEstimator } from "../src/estimators";
import { buildTuningReport, serializeTuningReport, validateTuningReport } from "../src/core/tuning-report";
import { buildAiTuningSummary, validateAiSuggestion } from "../src/core/ai-advisor";
import type { ComplementaryTuningTask } from "../src/core/tuning-spec";
import { teachingBaseConfig } from "../src/ui/learning-panel";

function task(config = defaultExperimentConfig()): SimulationTuningTask {
  return {
    schema: TUNING_SCHEMA, estimator: "mahony", source: "simulation", evaluation: "physical",
    baseConfig: config,
    parameters: {
      kp: { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 0.05, max: 5 } },
      ki: { control: { min: 0, max: 0.5, step: 0.01 }, search: { min: 0, max: 0.5 } },
    },
    simulation: { scenarios: [config.scenario], searchSeeds: [0x5eed], holdoutSeeds: [0x5eef] },
    budget: { maxCandidates: 12 }, minImprovementDeg: 0,
  };
}

const betaParameters = (): MadgwickTuningTask["parameters"] => ({
  beta: { control: { min: 0.01, max: 1, step: 0.01 }, search: { min: 0.01, max: 1 } },
});
function madgTask(config = defaultExperimentConfig()): MadgwickTuningTask & Pick<SimulationTuningTask, "source" | "evaluation" | "simulation"> {
  return { ...task(config), estimator: "madg", parameters: betaParameters() };
}

test("参数先拒绝越界，再按真实控件原点量化：0.316→0.30，0.004→0", () => {
  const t = task();
  assert.equal(quantizeTuningValue(6, t.parameters.kp).ok, false);
  for (const raw of [NaN, Infinity, -Infinity, "0.316", undefined]) assert.equal(quantizeTuningValue(raw, t.parameters.kp).ok, false);
  const result = effectiveTuningValues(t, { kp: 0.316, ki: 0.004 });
  assert.ok(result.ok);
  if (result.ok) assert.deepEqual(result.value, { kp: 0.30, ki: 0 });
  assert.equal(effectiveTuningValues(t, { kp: 1, ki: 0.5, extra: 1 } as unknown as { kp: number; ki: number }).ok, false);
  assert.equal(effectiveTuningValues(t, { kp: 1 }).ok, false);
  assert.equal(effectiveTuningValues(t, { kp: 0.047, ki: 0.05 }).ok, false, "量化后越界也拒绝");
});

test("基线不占预算；重复有效候选只计一次；只改 Mahony kp/ki", () => {
  const t = task();
  const seen = new Set<string>();
  const baseline = acceptCandidate(t, { kp: 1, ki: 0.05 }, "user", seen);
  assert.ok(baseline.ok && baseline.value === null);
  const first = acceptCandidate(t, { kp: 0.316, ki: 0.004 }, "user", seen);
  assert.ok(first.ok && first.value);
  if (first.ok && first.value) seen.add("0.35/0");
  const duplicate = acceptCandidate(t, { kp: 0.349, ki: 0 }, "ai", seen);
  assert.ok(duplicate.ok && duplicate.value === null);
  const changed = applyTuningValues(t.baseConfig, { kp: 0.35, ki: 0 });
  assert.deepEqual(comparisonDiff(t.baseConfig, changed), ["estimators.mahony.params.ki", "estimators.mahony.params.kp"]);
});

test("任务拒绝未知场景、同基种子前缀相交、坏预算与不能原样读回的基线", () => {
  const bad = task();
  bad.simulation.holdoutSeeds = [123];
  bad.simulation.searchSeeds = [123, 456];
  assert.match(parseMahonyTuningTask(bad).ok ? "" : (parseMahonyTuningTask(bad) as { error: string }).error, /互斥/);
  const unknown = task();
  unknown.simulation.scenarios = ["not-a-scenario"];
  assert.equal(parseMahonyTuningTask(unknown).ok, false);
  const budget = task();
  budget.budget.maxCandidates = 0;
  assert.equal(parseMahonyTuningTask(budget).ok, false);
  const readback = task();
  readback.baseConfig.estimators.mahony.params.kp = 0.333;
  assert.equal(parseMahonyTuningTask(readback).ok, false);
  const deferred = task();
  deferred.deferHoldout = true;
  assert.equal(parseMahonyTuningTask(deferred).ok, true);
  const badDefer = { ...task(), deferHoldout: false };
  assert.equal(parseMahonyTuningTask(badDefer).ok, false, "deferHoldout 只能是 true 或省略");
});

test("种子表一次生成再切分；基线可在缩小搜索域外但必须落控件网格", () => {
  const groups = tuningSeedGroups(0x5eed);
  assert.equal(groups.searchSeeds.length, 3);
  assert.equal(groups.holdoutSeeds.length, 2);
  assert.equal(new Set([...groups.searchSeeds, ...groups.holdoutSeeds]).size, 5);
  assert.deepEqual(groups, tuningSeedGroups(0x5eed), "种子分组必须可复现");
  const base = teachingBaseConfig();
  base.estimators.mahony.params = { kp: 5, ki: 0.5 };
  const outside = task(base);
  outside.parameters.kp.search = { min: 0.05, max: 0.1 };
  outside.parameters.ki.search = { min: 0, max: 0.01 };
  assert.equal(parseMahonyTuningTask(outside).ok, true, "基线不在缩小后的搜索域也应保留为对照");
  base.estimators.mahony.params = { kp: 0.333, ki: 0.05 };
  assert.equal(parseMahonyTuningTask(task(base)).ok, false, "不在控件步距上的基线不能假装可读回");
});

test("真实日志任务引用：物理需确认独立真值、坐标和时钟；留出必须确认独立批次", () => {
  const sim = task();
  const ref = (role: TuningDatasetRef["role"], shaChar: string, reference: TuningDatasetRef["reference"] = "external"): TuningDatasetRef => ({
    id: `log-${role}`, sha256: shaChar.repeat(64), role, frameCount: 100, durationSec: 5,
    reference, imuCalibrated: false,
  });
  const recorded = (evaluation: MahonyTuningTask["evaluation"], search: TuningDatasetRef, holdout?: TuningDatasetRef): MahonyTuningTask => ({
    schema: TUNING_SCHEMA, estimator: "mahony", source: "recorded-imu", evaluation,
    baseConfig: sim.baseConfig, parameters: sim.parameters,
    datasets: { search, ...(holdout ? { holdout } : {}) },
    ...(evaluation === "static" ? { staticConfirmed: true as const } : {}),
    ...(evaluation === "physical" ? { truthConfirmed: true as const } : {}),
    budget: sim.budget, minImprovementDeg: 0,
  });
  const physical = recorded("physical", ref("search", "a"), ref("holdout", "b"));
  physical.holdoutIndependent = true;
  const parsed = parseMahonyTuningTask(physical);
  assert.ok(parsed.ok);
  assert.equal(parsed.value.holdoutIndependent, true);
  assert.equal(parsed.value.truthConfirmed, true);
  assert.deepEqual(parseMahonyTuningTask(parsed.value), parsed, "UI 与 Worker 的二次规范化不能丢确认");
  const { truthConfirmed: _truthConfirmed, ...unconfirmed } = physical;
  for (const raw of [unconfirmed, { ...physical, truthConfirmed: false }, { ...physical, truthConfirmed: "true" }]) {
    const result = parseMahonyTuningTask(raw);
    assert.ok(!result.ok);
    assert.match(result.error, /独立参考、坐标与时钟/);
  }
  assert.equal(parseMahonyTuningTask(recorded("physical", ref("search", "a"), ref("holdout", "b"))).ok, false, "留出必须确认独立批次");
  assert.equal(parseMahonyTuningTask(recorded("physical", ref("search", "a"), ref("holdout", "b", "none"))).ok, false, "选参有真值不能替代留出真值");
  assert.equal(parseMahonyTuningTask(recorded("physical", ref("search", "a", "none"))).ok, false, "无真值不得进入物理排名");
  const same = recorded("physical", ref("search", "a"), ref("holdout", "a"));
  same.holdoutIndependent = true;
  assert.equal(parseMahonyTuningTask(same).ok, false, "同日志不能冒充独立留出");
  assert.equal(parseMahonyTuningTask(recorded("static", ref("search", "c", "none"))).ok, true);
  const noConfirm = recorded("static", ref("search", "c", "none"));
  delete noConfirm.staticConfirmed;
  assert.equal(parseMahonyTuningTask(noConfirm).ok, false, "静止模式必须显式确认");
  assert.equal(parseMahonyTuningTask(recorded("diagnostic", ref("search", "d", "none"))).ok, true);
  const short = recorded("diagnostic", ref("search", "e", "none"));
  short.datasets!.search.frameCount = 19;
  assert.equal(parseMahonyTuningTask(short).ok, false);
  const badHash = recorded("diagnostic", ref("search", "f", "none"));
  badHash.datasets!.search.sha256 = "xyz";
  assert.equal(parseMahonyTuningTask(badHash).ok, false);
  const simWithLogs = { ...sim, datasets: { search: ref("search", "a") } };
  assert.equal(parseMahonyTuningTask(simWithLogs).ok, false);
});

test("固定网格确定、预算按有效值计，基线排除且 ki=0 保留", () => {
  const t = task();
  const a = generateGrid(t);
  const b = generateGrid(t);
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  assert.deepEqual(a.value, b.value);
  assert.ok(a.value.length <= t.budget.maxCandidates);
  assert.ok(a.value.some(item => item.effective.ki === 0));
  assert.ok(a.value.every(item => !(item.effective.kp === 1 && item.effective.ki === 0.05)));
  assert.equal(new Set(a.value.map(item => `${item.effective.kp}/${item.effective.ki}`)).size, a.value.length);
});

test("β schema=1 严格校验算法、参数形状、步距与产品范围；应用只写对应参数", () => {
  const t = madgTask();
  assert.deepEqual(tuningKeys("mahony"), ["kp", "ki"]);
  assert.deepEqual(tuningKeys("madg"), ["beta"]);
  assert.equal(parseMahonyTuningTask(t).ok, false);
  assert.deepEqual(parseTuningTask(task()), parseMahonyTuningTask(task()));
  for (const parameters of [{}, { beta: {} }, { ...t.parameters, ...task().parameters }, { beta: { ...t.parameters.beta, control: null } }]) {
    assert.equal(parseTuningTask({ ...t, parameters }).ok, false);
  }
  assert.equal(parseTuningTask({ ...t, estimator: "unknown" }).ok, false);
  assert.equal(parseTuningTask({ ...t, budget: { maxCandidates: 20 } }).ok, true);
  assert.equal(parseTuningTask({ ...t, budget: { maxCandidates: 21 } }).ok, false);
  t.parameters.beta.control.max = 1.01;
  assert.equal(parseTuningTask(t).ok, false);
  t.parameters.beta.control.max = 1;
  t.parameters.beta.search = { min: 0.203, max: 0.207 };
  assert.equal(parseTuningTask(t).ok, false, "搜索窄域内无有效步距点");
  t.parameters.beta.search = { min: 0.2, max: 0.8 };
  assert.equal(parseTuningTask(t).ok, true);
  assert.deepEqual(effectiveBaselineValues(t), { ok: true, value: { beta: 0.1 } });
  t.baseConfig.estimators.madg.params.beta = 0.102;
  assert.equal(parseTuningTask(t).ok, false);
  t.baseConfig.estimators.madg.params.beta = 0.009;
  assert.equal(effectiveBaselineValues(t).ok, false, "不把控件范围外的基线量化进来");
  t.baseConfig.estimators.madg.params.beta = 0.1;
  assert.deepEqual(effectiveTuningValues(t, { beta: 0.226 }), { ok: true, value: { beta: 0.23 } });
  assert.ok(!sameTuningValues({ beta: 0.23 }, { kp: 0.23, ki: 0 }));
  assert.notEqual(candidateKey({ beta: 0.23 }), candidateKey({ kp: 0.23, ki: 0 }));
  delete t.baseConfig.manualTargetDeg;
  const changed = applyTuningValues(t.baseConfig, { beta: 0.23 }, "madg");
  assert.deepEqual(comparisonDiff(t.baseConfig, changed), ["estimators.madg.params.beta"]);
  assert.equal("manualTargetDeg" in changed, false, "不补写未传入的可选配置");
  assert.throws(() => applyTuningValues(t.baseConfig, { kp: 1, ki: 0.05 }, "madg"), /参数形状/);
  assert.throws(() => applyTuningValues(t.baseConfig, { beta: 0.23 }), /参数形状/);
});

test("β 一维网格覆盖两端，按冻结步距去重、跳过基线，最多 12 个", () => {
  const t = madgTask();
  t.budget.maxCandidates = 20;
  const grid = generateGrid(t);
  assert.ok(grid.ok);
  assert.deepEqual(grid, generateGrid(t));
  const values = grid.value.map(item => item.effective.beta);
  assert.deepEqual(values, [0.01, 0.02, 0.03, 0.04, 0.05, 0.08, 0.12, 0.19, 0.28, 0.43, 0.66, 1]);
  t.parameters.beta.search = { min: 0.086, max: 0.121 };
  const narrow = generateGrid(t);
  assert.ok(narrow.ok);
  assert.deepEqual(narrow.value.map(item => item.effective), [{ beta: 0.09 }, { beta: 0.11 }, { beta: 0.12 }]);
});

function pair(baseline: number, candidate: number, scenario = "hover", seed = 1, complete = true, max = 20): TuningPair {
  const run = (steadyRmse: number): HeadlessRunResult => ({
    config: defaultExperimentConfig(), window: { startSec: 0, endSec: 20 },
    metrics: [{ id: "mahony", label: "Mahony", n: steadyRmse > 0 ? 100 : 0, mean: steadyRmse, rmse: steadyRmse, max, p50: steadyRmse, p95: steadyRmse + 1, steadyRmse, tiltRmse: 0, yawRmse: 0, convergedAt: 1, gateRejects: 0 }],
    finalQuats: {} as HeadlessRunResult["finalQuats"], events: [],
    termination: { reason: complete ? "completed" : "cancelled", requestedEndSec: 20, endSec: 20, lastSolveSec: 20, pendingTailSec: 0 },
  });
  return { scenario, seed, baseline: run(baseline), candidate: run(candidate) };
}

test("工况等权、平局保留基线、缺样本/取消/非有限不产生推荐", () => {
  const values = { kp: 1.5, ki: 0.1 };
  const selected = selectLockedCandidate([{ values, pairs: [pair(2, 1, "hover"), pair(10, 7, "violent")] }], 0);
  assert.equal(selected.kind, "locked");
  assert.equal(selected.deltaMeanDeg, -2, "工况先平均再等权，不能让长日志主导");
  assert.equal(selectLockedCandidate([{ values, pairs: [pair(1, 1)] }], 0).kind, "keep-baseline");
  assert.equal(selectLockedCandidate([{ values, pairs: [pair(1, 0.99)] }], 0.01).kind, "keep-baseline", "ε=0.01 时必须严格改善");
  assert.equal(selectLockedCandidate([{ values, pairs: [pair(1, 0, "hover", 1, false)] }], 0).kind, "insufficient");
  assert.equal(pairDelta(pair(0, 1)).delta, null);
  assert.equal(selectLockedCandidate([{ values, pairs: [pair(1, 0.1, "hover", 1, true, 30)] }], 0, 20).kind, "keep-baseline");
});

test("两算法指标方向相反时只读所选行，缺行不回退，诊断不作物理排名", () => {
  const p = pair(1, 2);
  p.baseline.metrics.push({ ...p.candidate.metrics[0], id: "madg", label: "Madgwick" });
  p.candidate.metrics.push({ ...p.baseline.metrics[0], id: "madg", label: "Madgwick" });
  assert.equal(pairDelta(p).delta, 1);
  assert.equal(pairDelta(p, "physical", "madg").delta, -1);
  assert.equal(evaluateHoldout([p], 0, undefined, "physical", "madg").kind, "locked");
  const candidates = [{ values: { beta: 0.2 }, pairs: [p] }];
  assert.equal(selectLockedCandidate(candidates, 0, undefined, "diagnostic", "madg").kind, "diagnostic");
  p.candidate.metrics.pop();
  assert.equal(pairDelta(p, "physical", "madg").delta, null);
});

test("留出阶段只能验锁定值；坏留出不改试第二名", () => {
  const first = { kp: 2, ki: 0.1 }, second = { kp: 3, ki: 0.2 };
  const selected = selectLockedCandidate([
    { values: first, pairs: [pair(2, 1)] },
    { values: second, pairs: [pair(2, 0.5)] },
  ], 0);
  assert.deepEqual(selected.candidate, second);
  const passed = evaluateHoldout([pair(2, 0.4)], 0);
  assert.equal(passed.kind, "locked");
  assert.equal(passed.candidate, null, "留出验收不得返回可替换的候选");
  const failed = evaluateHoldout([pair(2, 2.1)], 0);
  assert.equal(failed.kind, "keep-baseline");
  assert.ok(Math.abs((failed.deltaMeanDeg ?? NaN) - 0.1) < 1e-12, "失败仍保留实测 Δ，不能伪装成无样本");
  assert.equal(evaluateHoldout([pair(1, 0.2, "hover", 1, false)], 0).kind, "insufficient");
});

test("已知 Ki 数值对照：0 / 0.05 / 0.5 稳态 RMSE 与生产学习证据同窗口", () => {
  const base = teachingBaseConfig();
  base.durationSec = 20;
  base.imu.gyroBiasDps = 2;
  base.estimators.mahony.enabled = true;
  base.estimators.mahony.magEnabled = true;
  const values = [0, 0.05, 0.5].map(ki => runExperiment(applyTuningValues(base, { kp: 1, ki })).metrics.find(m => m.id === "mahony")!.steadyRmse);
  const expected = [5.3580192674184115, 3.5435368513369783, 0.5652269502686752];
  assert.deepEqual(values, expected);
  assert.ok(values[2] < values[1] && values[1] < values[0]);
  assert.equal(simulationSeedDependent(base), false, "零噪声固定初态换种子仅作重复性对照");
});

function compTask(noisy = true, alpha = 5): ComplementaryTuningTask & { source: "simulation"; simulation: NonNullable<ComplementaryTuningTask["simulation"]> } {
  const base = defaultExperimentConfig();
  Object.assign(base, { seed: noisy ? 23122 : 11942, scenario: "manual", durationSec: 10, steadyFromSec: 6, autoCoarseAlign: false });
  Object.assign(base.imu, { gyroBiasDps: 0, gyroNoiseDps: 0, accelNoise: noisy ? 1 : 0, linAccel: 0, vibration: 0, magNoise: 0 });
  for (const id of ["comp", "mahony", "madg"] as const) base.estimators[id].accelGate = false;
  base.estimators.comp.rampEnabled = false;
  base.estimators.comp.params.alpha = alpha;
  base.initialAttitude = { kind: noisy ? "level" : "random" };
  return { ...task(base), estimator: "comp", parameters: {
    alpha: { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 0.05, max: 5 } },
  }, simulation: { scenarios: [base.scenario], ...tuningSeedGroups(base.seed) }, deferHoldout: true };
}

test("α 范围、实际步距、跨算法白名单和有界网格，累计预算至20", () => {
  const t = compTask();
  const parsed = parseTuningTask(t);
  assert.ok(parsed.ok);
  assert.deepEqual(parseTuningTask(parsed.value), parsed);
  assert.equal(parseMahonyTuningTask(t).ok, false);
  for (const bad of [
    { ...t, source: "recorded-imu" }, { ...t, evaluation: "diagnostic" },
    { ...t, parameters: betaParameters() }, { ...t, budget: { maxCandidates: 21 } },
  ]) assert.equal(parseTuningTask(bad).ok, false);
  assert.deepEqual(effectiveTuningValues(t, { alpha: 0.63 }), { ok: true, value: { alpha: 0.65 } });
  t.parameters.alpha.control.step = 0.1;
  assert.deepEqual(effectiveTuningValues(t, { alpha: 0.63 }), { ok: true, value: { alpha: 0.65 } });
  t.parameters.alpha.control.step = 0.05;
  for (const bad of [{ alpha: 0.01 }, { alpha: 5.1 }, { alpha: NaN }, { alpha: 1, beta: 0.1 }]) {
    assert.equal(effectiveTuningValues(t, bad).ok, false);
  }
  const grid = generateGrid(t); assert.ok(grid.ok);
  assert.equal(grid.value.length, 12);
  assert.equal(new Set(grid.value.map(c => candidateKey(c.effective))).size, 12);
  assert.ok(grid.value.every(c => c.effective.alpha! < 5 && Object.keys(c.effective).join() === "alpha"));
  assert.deepEqual(comparisonDiff(t.baseConfig, applyTuningValues(t.baseConfig, { alpha: 0.5 }, "comp")), ["estimators.comp.params.alpha"]);
  assert.equal(sameTuningValues({ alpha: 0.5 }, { beta: 0.5 }), false);
  assert.throws(() => validateAiSuggestion({}, "comp"), /身份/);
  assert.ok(parseTuningTask({ ...t, budget: { maxCandidates: 20 } }).ok);
});

test("α 两个固定仿真：干净输入收敛更快，噪声输入稳态误差波动更大", async () => {
  for (const noisy of [false, true]) {
    const config = compTask(noisy, 0.5).baseConfig;
    const low = runExperimentDetailed(config);
    const high = runExperimentDetailed(applyTuningValues(config, { alpha: 5 }, "comp"));
    const metric = (r: typeof low) => r.metrics.find(m => m.id === "comp")!;
    const a = metric(low), b = metric(high);
    if (!noisy) {
      assert.ok(a.convergedAt! > 4.5 && a.convergedAt! < 6.5);
      assert.ok(b.convergedAt! < 0.75 && a.convergedAt! - b.convergedAt! > 4);
    } else {
      assert.ok(b.steadyErrorStdDeg! > a.steadyErrorStdDeg! * 3);
      assert.ok(b.steadyErrorStdDeg! - a.steadyErrorStdDeg! > 0.15);
      assert.ok(b.steadyRmse - a.steadyRmse > 0.35);
    }
    for (const result of [low, high]) {
      const m = metric(result), series = result.series.find(s => s.id === "comp")!;
      const values = series.errDeg.filter((_, i) => series.t[i] >= m.steadyFromSec!);
      const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
      const std = Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length);
      assert.ok(Math.abs(std - m.steadyErrorStdDeg!) < 1e-12, "在线累计必须与逐帧两遍方差一致");
    }
    assert.deepEqual(low.metrics.filter(m => m.id !== "comp"), high.metrics.filter(m => m.id !== "comp"));
    const asyncLow = await runExperimentDetailedAsync(config, { statsCapOverride: 10 });
    assert.equal(metric(asyncLow).steadyErrorStdDeg, a.steadyErrorStdDeg, "截断及异步调度不能改变稳态标准差");
  }
});

test("稳态波动：启动离群值不混入、常量为零、取消标 early-stop、无窗口不补零", () => {
  const e = new ComplementaryEstimator();
  const acc = new MetricAccumulator({ plannedEndSec: 10, steadyFromSec: 6, trackSteadySpread: true });
  acc.add(100, { w: 1, x: 0, y: 0, z: 0 }, 0);
  for (const [i, value] of [1, 2, 3].entries()) acc.add(value, { w: 1, x: 0, y: 0, z: 0 }, 6 + i);
  assert.ok(Math.abs(acc.summary(e).steadyErrorStdDeg! - Math.sqrt(2 / 3)) < 1e-12);
  const cancelled = acc.summary(e, undefined, false);
  assert.equal(cancelled.steadyMode, "early-stop");
  assert.equal(cancelled.steadyErrorStdDeg, acc.summary(e).steadyErrorStdDeg);
  const constant = new MetricAccumulator({ steadyFromSec: 0, trackSteadySpread: true });
  for (let i = 0; i < 20; i++) constant.add(3, { w: 1, x: 0, y: 0, z: 0 }, i);
  assert.equal(constant.summary(e).steadyErrorStdDeg, 0);
  assert.equal(new MetricAccumulator({ trackSteadySpread: true }).summary(e).steadyErrorStdDeg, undefined);
});

async function withWorker(body: (worker: Worker, messages: TuningResponse[], wait: (predicate: (m: TuningResponse) => boolean) => Promise<TuningResponse>) => Promise<void>): Promise<void> {
  const worker = new Worker(new URL("./fixtures/tuning-worker-bootstrap.mjs", import.meta.url), { execArgv: [] });
  const messages: TuningResponse[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("message", message => message.type === "fixture-ready" ? resolve() : reject(new Error("缺少 ready")));
  });
  worker.on("message", message => { if (message.type !== "fixture-ready") messages.push(message as TuningResponse); });
  const exited = new Promise<void>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", code => code === 0 ? resolve() : reject(new Error(`Worker退出码${code}`)));
  });
  const wait = (predicate: (m: TuningResponse) => boolean): Promise<TuningResponse> => new Promise((resolve, reject) => {
    const found = messages.find(predicate);
    if (found) { resolve(found); return; }
    const timer = setTimeout(() => { worker.off("message", receive); reject(new Error("Worker响应超过20s")); }, 20000);
    const receive = (message: TuningResponse): void => {
      if (!predicate(message)) return;
      clearTimeout(timer); worker.off("message", receive); resolve(message);
    };
    worker.on("message", receive);
  });
  try { await ready; await body(worker, messages, wait); }
  finally { worker.postMessage({ type: "fixture-close" }); await exited; }
}
const terminal = (jobId: number) => (m: TuningResponse): boolean => m.jobId === jobId && ["done", "cancelled", "error"].includes(m.type);

test("同种子闭环反馈实测会改变 IMU，Worker 须在首个试次前拒绝", async () => {
  const t = task();
  Object.assign(t.baseConfig, { closedLoop: true, autoCoarseAlign: false, durationSec: 0.4 });
  delete t.baseConfig.feedbackSource; // 旧档默认 Mahony。
  const raw = (kp: number) => runTrace(applyTuningValues(t.baseConfig, { kp, ki: 0.05 })).steps.map(s => s.raw);
  const a = raw(1), b = raw(5);
  assert.deepEqual(a[0], b[0]);
  assert.ok(a.some((s, i) => s.gyro[0] !== b[i].gyro[0]), "待调姿态已反馈给后续轨迹");
  await withWorker(async (worker, messages, wait) => {
    worker.postMessage({ type: "start", jobId: 1, task: t, buildId: "feedback", singleCandidate: { kp: 5, ki: 0.05 } } satisfies TuningRequest);
    const response = await wait(terminal(1));
    assert.ok(response.type === "error"); assert.match(response.message, /闭环.*输入.*真值/);
    assert.equal(messages.length, 1);
  });
  t.baseConfig.feedbackSource = "truth";
  assert.deepEqual(raw(1), raw(5));
  assert.equal(parseTuningTask(t).ok, true);
  t.baseConfig.feedbackSource = "comp";
  t.baseConfig.autoCoarseAlign = true;
  assert.equal(parseTuningTask(t).ok, false, "共享粗对准可通过另一估计器反馈");
  t.simulation.scenarios = ["coordinatedTurn"];
  assert.equal(parseTuningTask(t).ok, true, "运动学剧本不用反馈");
  t.simulation.scenarios.push("hover");
  assert.equal(parseTuningTask(t).ok, false, "须检查全部工况");
});

test("实际 Worker：闭环跨运动学工况的报告和 AI 摘要按试次规范化，仍拒绝篡改", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const t = compTask();
    Object.assign(t.baseConfig, { durationSec: 0.4, steadyFromSec: 0.2, closedLoop: true, feedbackSource: "truth" });
    t.simulation.scenarios = ["manual", "coordinatedTurn"];
    t.simulation.searchSeeds = [11];
    worker.postMessage({ type: "start", jobId: 1, task: t, buildId: "mixed" } satisfies TuningRequest);
    const response = await wait(terminal(1));
    assert.ok(response.type === "done", response.type === "error" ? response.message : response.type);
    const result = response.result;
    assert.deepEqual(result.baseline.map(r => r.run.config.closedLoop), [true, false]);
    const report = () => buildTuningReport({ createdAtIso: "2026-12-05T00:00:00Z", buildId: "mixed", task: t, result });
    const history = validateTuningReport(JSON.parse(serializeTuningReport(report())));
    assert.equal(buildAiTuningSummary(t, result).estimator, "comp");
    history.task.baseConfig.feedbackSource = "comp";
    assert.throws(() => validateTuningReport(history), /闭环.*输入/);
    result.baseline[0].run.config.closedLoop = false;
    assert.throws(report, /冻结任务/);
    assert.throws(() => buildAiTuningSummary(t, result), /冻结任务/);
  });
});

test("实际 Worker：α 网格、独立验证和报告只包含本地互补滤波参数", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const t = compTask();
    t.simulation.searchSeeds = t.simulation.searchSeeds.slice(0, 1);
    t.simulation.holdoutSeeds = t.simulation.holdoutSeeds.slice(0, 1);
    worker.postMessage({ type: "start", jobId: 1, task: t, buildId: "comp-test" } satisfies TuningRequest);
    const response = await wait(terminal(1));
    assert.ok(response.type === "done", response.type === "error" ? response.message : response.type);
    const search = response.result;
    assert.equal(search.search.length, 12);
    assert.equal(search.holdout.length, 0);
    assert.ok(search.locked && search.locked.alpha! < 1, JSON.stringify(search.selection));
    assert.equal(buildAiTuningSummary(t, search).estimator, "comp");
    for (const item of search.search) {
      assert.deepEqual(comparisonDiff(item.runs[0].run.config, { ...t.baseConfig, seed: item.runs[0].seed }), ["estimators.comp.params.alpha"]);
      assert.deepEqual(item.runs[0].run.metrics.filter(m => m.id !== "comp"), search.baseline[0].run.metrics.filter(m => m.id !== "comp"));
    }
    const { deferHoldout: _defer, ...finalTask } = t;
    const verifyEvidence = buildTuningReport({ createdAtIso: "2026-12-05T00:00:00Z", buildId: "comp-test", task: t, result: search });
    worker.postMessage({ type: "start", jobId: 2, task: finalTask, buildId: "comp-test", verifyCandidate: search.locked!, verifyEvidence } satisfies TuningRequest);
    const response2 = await wait(terminal(2));
    assert.ok(response2.type === "done", response2.type === "error" ? response2.message : response2.type);
    assert.equal(response2.result.baseline.length + response2.result.search.length, 0, "最终验证不能重跑选参");
    assert.equal(response2.result.holdout.length, 2);
    assert.equal(response2.result.acceptance?.kind, "locked");
    const completed = { ...search, holdout: response2.result.holdout, acceptance: response2.result.acceptance, mode: response2.result.mode };
    const report = buildTuningReport({ createdAtIso: "2026-12-04T00:00:00Z", buildId: "comp-test", task: finalTask, result: completed });
    assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(report))), report);
    assert.doesNotThrow(() => validateTuningReport({ ...report, aiSearch: { requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8, rounds: [] } }));
    const bad = structuredClone(report);
    bad.baseline[0].metrics.find(m => m.id === "comp")!.steadyErrorStdDeg = -1;
    assert.throws(() => validateTuningReport(bad), /无法配对/);
    for (const [i, candidateInput] of [{ candidates: [{ alpha: 1 }] }, { singleCandidate: { alpha: 1 } }].entries()) {
      worker.postMessage({ type: "start", jobId: 3 + i, task: t, buildId: "comp-test", ...candidateInput } satisfies TuningRequest);
      const rejection = await wait(terminal(3 + i));
      assert.ok(rejection.type === "error");
      assert.match(rejection.message, /留出后不能/);
    }
  });
});

test("实际 Worker：单候选复算不读留出，返回与同步 runner 相同的指标", async () => {
  await withWorker(async (worker, messages, wait) => {
    const base = teachingBaseConfig();
    base.imu.gyroBiasDps = 2;
    base.estimators.mahony.enabled = true;
    base.estimators.mahony.magEnabled = true;
    const t = task(base);
    worker.postMessage({ type: "start", jobId: 1, task: t, buildId: "test-build", singleCandidate: { kp: 1, ki: 0.5 } } satisfies TuningRequest);
    const response = await wait(terminal(1));
    assert.equal(response.type, "done");
    if (response.type !== "done") return;
    assert.equal(response.result.mode, "exploratory");
    assert.equal(response.result.holdout.length, 0);
    assert.equal(response.result.buildId, "test-build");
    assert.deepEqual(response.result.locked, { kp: 1, ki: 0.5 }, JSON.stringify({ selection: response.result.selection, baseline: response.result.baseline.map(r => r.run.metrics.find(m => m.id === "mahony")), candidate: response.result.search[0]?.runs.map(r => r.run.metrics.find(m => m.id === "mahony")) }));
    assert.equal(response.result.baseline.length, 1, "固定输入的重复种子只计一次");
    const parsed = parseMahonyTuningTask(t);
    assert.ok(parsed.ok);
    if (parsed.ok) assert.deepEqual(response.result.search[0].runs[0].run, runExperiment(applyTuningValues({ ...parsed.value.baseConfig, seed: 0x5eed }, { kp: 1, ki: 0.5 })));
    assert.ok(messages.every(message => message.jobId === 1));
  });
});

test("实际 Worker：多轮 AI 候选按 ai 来源复算，deferHoldout 不读留出", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const base = teachingBaseConfig();
    base.imu.gyroBiasDps = 2;
    base.estimators.mahony.enabled = true;
    base.estimators.mahony.magEnabled = true;
    const t = task(base);
    t.deferHoldout = true;
    t.budget.maxCandidates = 2;
    worker.postMessage({
      type: "start", jobId: 4, task: t, buildId: "test-build",
      candidates: [{ kp: 1, ki: 0.5 }, { kp: 0.5, ki: 0.1 }],
    } satisfies TuningRequest);
    const response = await wait(terminal(4));
    assert.equal(response.type, "done", response.type === "error" ? response.message : "");
    if (response.type !== "done") return;
    assert.equal(response.result.mode, "exploratory");
    assert.equal(response.result.holdout.length, 0, "deferHoldout 不得接触留出");
    assert.equal(response.result.acceptance, null);
    assert.equal(response.result.search.length, 2);
    assert.ok(response.result.search.every(item => item.candidate.origin === "ai"));
    assert.ok(response.result.search.every(item => item.runs.every(run => run.origin === "search")));
  });
});

test("实际 Worker：单候选与本轮候选互斥，本轮候选限制 1–4 组", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const t = task();
    worker.postMessage({ type: "start", jobId: 5, task: t, buildId: "b", singleCandidate: { kp: 1, ki: 0.1 }, candidates: [{ kp: 1, ki: 0.1 }] } satisfies TuningRequest);
    const both = await wait(terminal(5));
    assert.equal(both.type, "error");
    if (both.type === "error") assert.match(both.message, /不能同时提交/);
    worker.postMessage({ type: "start", jobId: 6, task: t, buildId: "b", candidates: [{ kp: 1, ki: 0.1 }, { kp: 2, ki: 0.1 }, { kp: 3, ki: 0.1 }, { kp: 4, ki: 0.1 }, { kp: 5, ki: 0.1 }] } satisfies TuningRequest);
    const tooMany = await wait(terminal(6));
    assert.equal(tooMany.type, "error");
    if (tooMany.type === "error") assert.match(tooMany.message, /1–4 组/);
  });
});

test("实际 Worker：完整网格锁定后只用同一锁定值跑留出，基线可配对", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const base = teachingBaseConfig();
    base.seed = 0x5eed;
    base.durationSec = 5;
    base.imu.gyroBiasDps = 2;
    base.imu.gyroNoiseDps = 0.05;
    base.estimators.mahony.enabled = true;
    base.estimators.mahony.magEnabled = true;
    const t = task(base);
    t.parameters.kp = { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 1, max: 1 } };
    t.simulation.searchSeeds = [0x1001];
    t.simulation.holdoutSeeds = [0x2002];
    t.budget.maxCandidates = 12;
    worker.postMessage({ type: "start", jobId: 2, task: t, buildId: "test-build" } satisfies TuningRequest);
    const response = await wait(terminal(2));
    assert.equal(response.type, "done", response.type === "error" ? response.message : "");
    if (response.type !== "done") return;
    const done = response.result;
    assert.equal(done.mode, "validated");
    assert.ok(done.search.length <= 12);
    assert.ok(done.search.every(item => item.candidate.effective.kp === 1));
    assert.ok(done.search.some(item => (item.candidate.effective.ki ?? 0) > 0));
    assert.ok(done.locked && done.locked.kp === 1);
    assert.equal(done.holdout.length, 2, "留出只跑基线和锁定候选各一次");
    assert.ok(done.holdout.some(r => r.values.kp === t.baseConfig.estimators.mahony.params.kp && r.values.ki === t.baseConfig.estimators.mahony.params.ki));
    assert.ok(done.holdout.some(r => r.values.kp === done.locked!.kp && r.values.ki === done.locked!.ki));
    assert.ok(done.acceptance);
    assert.equal(done.acceptance!.kind, "locked", JSON.stringify(done.acceptance));
    assert.equal(done.acceptance!.candidate, null, "留出不返回第二名");
  });
});

test("实际 Worker：β 量化到 0.23 后改善，Mahony 不变，显式留出只复算锁定值", async () => {
  await withWorker(async (worker, messages, wait) => {
    const base = teachingBaseConfig();
    base.durationSec = 10;
    base.imu.gyroBiasDps = 2;
    base.imu.gyroNoiseDps = 0.05;
    base.estimators.madg.params.beta = 0.01;
    const t = madgTask(base);
    t.simulation.searchSeeds = [0x1001];
    t.simulation.holdoutSeeds = [0x2002];
    t.minImprovementDeg = 0.1;
    const start = { type: "start", task: t, buildId: "test-build" } as const;
    worker.postMessage({ ...start, jobId: 1, task: { ...t, deferHoldout: true }, singleCandidate: { beta: 0.226 } } satisfies TuningRequest);
    const search = await wait(terminal(1));
    assert.ok(search.type === "done", search.type === "error" ? search.message : "未完成");
    assert.deepEqual(search.result.locked, { beta: 0.23 });
    assert.deepEqual(search.result.holdout, []);
    const baseline = search.result.baseline[0].run;
    const candidate = search.result.search[0].runs[0].run;
    assert.equal(candidate.config.estimators.madg.params.beta, 0.23);
    assert.deepEqual(comparisonDiff(baseline.config, candidate.config), ["estimators.madg.params.beta"]);
    assert.deepEqual(baseline.metrics.find(m => m.id === "mahony"), candidate.metrics.find(m => m.id === "mahony"));
    const delta = pairDelta({ scenario: base.scenario, seed: 0x1001, baseline, candidate }, "physical", "madg");
    assert.ok(delta.delta !== null && delta.delta < -0.1);
    assert.equal(search.result.selection.deltaMeanDeg, delta.delta);

    worker.postMessage({ ...start, jobId: 2, task: { ...t, budget: { maxCandidates: 20 } }, verifyCandidate: search.result.locked! } satisfies TuningRequest);
    const verify = await wait(terminal(2));
    assert.ok(verify.type === "done", verify.type === "error" ? verify.message : "未完成");
    assert.equal(verify.result.mode, "validated");
    assert.deepEqual(verify.result.baseline, []);
    assert.deepEqual(verify.result.search, []);
    assert.deepEqual(verify.result.locked, search.result.locked);
    assert.deepEqual(verify.result.holdout.map(r => [r.seed, r.values, r.run.config.estimators.madg.params.beta]),
      [[0x2002, { beta: 0.01 }, 0.01], [0x2002, { beta: 0.23 }, 0.23]]);
    assert.equal(verify.result.acceptance?.kind, "locked");
    assert.equal(verify.result.acceptance?.candidate, null);
    assert.ok((verify.result.acceptance?.deltaMeanDeg ?? 0) < -0.1);
    assert.equal(messages.filter(m => m.jobId === 2 && m.type === "progress").length, 2);
  });
});

test("实际 Worker：拒绝混用算法、恶意任务形状、越界 β 和未量化的锁定 β", async () => {
  await withWorker(async (worker, messages, wait) => {
    const t = madgTask();
    const requests = [
      [{ task: { ...t, estimator: "unknown" } }, /Mahony \/ Madgwick/],
      [{ task: { ...t, parameters: task().parameters } }, /parameters.*beta/],
      [{ singleCandidate: { kp: 1, ki: 0.05 } }, /候选.*beta/],
      [{ candidates: [{ beta: 0.3 }, { beta: 0.4, ki: 0.05 }] }, /候选.*beta/],
      [{ task: task(), singleCandidate: { beta: 0.3 } }, /候选.*kp \/ ki/],
      [{ singleCandidate: { beta: 0.009 } }, /搜索域/],
      [{ singleCandidate: { beta: NaN } }, /有限数/],
      [{ verifyCandidate: { beta: 0.226 } }, /已量化/],
      [{ verifyCandidate: { beta: 0.1 } }, /与基线相同/],
    ] as const;
    for (const [index, [request, error]] of requests.entries()) {
      const jobId = index + 1;
      worker.postMessage({ type: "start", jobId, task: t, buildId: "test-build", ...request });
      const result = await wait(terminal(jobId));
      assert.ok(result.type === "error");
      assert.match(result.message, error);
    }
    assert.ok(messages.every(m => m.type === "error"), "拒绝任务时不开始复算");
  });
});

test("实际 Worker：搜索未达到最小改善量时不接触留出集", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const base = teachingBaseConfig();
    base.durationSec = 5;
    base.imu.gyroBiasDps = 2;
    base.imu.gyroNoiseDps = 0.05;
    base.estimators.mahony.enabled = true;
    base.estimators.mahony.magEnabled = true;
    const t = task(base);
    t.parameters.kp = { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 1, max: 1 } };
    t.simulation.searchSeeds = [0x3003];
    t.simulation.holdoutSeeds = [0x4004];
    t.minImprovementDeg = 10;
    worker.postMessage({ type: "start", jobId: 3, task: t, buildId: "test-build" } satisfies TuningRequest);
    const response = await wait(terminal(3));
    assert.equal(response.type, "done", response.type === "error" ? response.message : response.type);
    if (response.type !== "done") return;
    assert.equal(response.result.mode, "exploratory");
    assert.equal(response.result.holdout.length, 0);
    assert.equal(response.result.locked, null);
    assert.equal(response.result.selection.kind, "keep-baseline");
  });
});

function recordedFake(hasTruth: boolean): RecordedDataset {
  const frames: ReplayFrame[] = Array.from({ length: 60 }, (_, index) => ({
    tMs: index * 5, gyroDps: [0, 0, 0], accelMs2: [0, 0, 9.80665], magUt: [30, 0, 40],
    hasMag: true, gyroValid: true, accelValid: true,
    ...(hasTruth ? { qTrue: { w: 1, x: 0, y: 0, z: 0 } } : {}),
  }));
  return {
    id: "log-fake", sha256: "b".repeat(64), role: "search", frames, parseComplete: true,
    imuCalibrated: false, hasTruth, rejectedRows: 0,
  };
}
function recordedTask(evaluation: "physical" | "static" | "diagnostic", data: RecordedDataset): MahonyTuningTask {
  const sim = task();
  return {
    schema: TUNING_SCHEMA, estimator: "mahony", source: "recorded-imu", evaluation,
    baseConfig: sim.baseConfig, parameters: sim.parameters,
    datasets: {
      search: {
        id: data.id, sha256: data.sha256, role: "search", frameCount: data.frames.length,
        durationSec: 0.295, reference: data.hasTruth ? "external" : "none", imuCalibrated: false,
      },
    },
    ...(evaluation === "static" ? { staticConfirmed: true as const } : {}),
    ...(evaluation === "physical" ? { truthConfirmed: true as const } : {}),
    budget: { maxCandidates: 1 }, minImprovementDeg: 0,
  };
}

test("实际 Worker：真实日志三模式——物理不改善不推荐、静态不应用、诊断不锁定", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const physical = recordedFake(true);
    const physicalTask = recordedTask("physical", physical);
    const { truthConfirmed: _truthConfirmed, ...unconfirmed } = physicalTask;
    worker.postMessage({ type: "start", jobId: 19, task: unconfirmed, buildId: "test-build", recorded: { search: physical }, singleCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const rejected = await wait(terminal(19));
    assert.equal(rejected.type, "error");
    if (rejected.type === "error") assert.match(rejected.message, /独立参考、坐标与时钟/);
    worker.postMessage({ type: "start", jobId: 20, task: physicalTask, buildId: "test-build", recorded: { search: physical }, singleCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const physicalResult = await wait(terminal(20));
    assert.equal(physicalResult.type, "done", physicalResult.type === "error" ? physicalResult.message : "");
    if (physicalResult.type === "done") {
      assert.equal(physicalResult.result.evaluation, "physical");
      assert.equal(physicalResult.result.locked, null);
      assert.equal(physicalResult.result.mode, "exploratory");
      assert.equal(physicalResult.result.search[0].runs[0].run.metrics[0].rmse, 0);
    }

    const staticData = recordedFake(false);
    worker.postMessage({ type: "start", jobId: 21, task: recordedTask("static", staticData), buildId: "test-build", recorded: { search: staticData }, singleCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const staticResult = await wait(terminal(21));
    assert.equal(staticResult.type, "done", staticResult.type === "error" ? staticResult.message : "");
    if (staticResult.type === "done") {
      assert.equal(staticResult.result.evaluation, "static");
      assert.deepEqual(staticResult.result.search[0].runs[0].run.metrics, []);
      assert.ok(Number.isFinite((staticResult.result.search[0].runs[0].run as import("../src/core/tuning-recorded").RecordedRunResult).recordedStats.behavior.driftRmsDeg));
    }

    const diagnostic = recordedFake(false);
    worker.postMessage({ type: "start", jobId: 22, task: recordedTask("diagnostic", diagnostic), buildId: "test-build", recorded: { search: diagnostic }, singleCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const diagnosticResult = await wait(terminal(22));
    assert.equal(diagnosticResult.type, "done");
    if (diagnosticResult.type === "done") {
      assert.equal(diagnosticResult.result.evaluation, "diagnostic");
      assert.equal(diagnosticResult.result.selection.kind, "diagnostic");
      assert.equal(diagnosticResult.result.locked, null);
    }
  });
});

test("实际 Worker：Madgwick 实录物理、静止与诊断均使用 β 和同算法统计", async () => {
  await withWorker(async (worker, _messages, wait) => {
    for (const [index, evaluation] of (["physical", "static", "diagnostic"] as const).entries()) {
      const data = recordedFake(evaluation === "physical");
      for (const frame of data.frames) frame.gyroDps = [2, 0, 0];
      const t: MadgwickTuningTask = { ...recordedTask(evaluation, data), estimator: "madg", parameters: betaParameters() };
      const jobId = index + 1;
      worker.postMessage({ type: "start", jobId, task: t, buildId: "test-build", recorded: { search: data }, singleCandidate: { beta: 0.23 } } satisfies TuningRequest);
      const response = await wait(terminal(jobId));
      assert.ok(response.type === "done", response.type === "error" ? response.message : "未完成");
      const { result } = response;
      assert.equal(result.evaluation, evaluation);
      assert.equal(result.acceptance, null);
      const baseline = result.baseline[0].run as import("../src/core/tuning-recorded").RecordedRunResult;
      const candidate = result.search[0].runs[0].run as typeof baseline;
      assert.equal(candidate.config.estimators.madg.params.beta, 0.23);
      assert.deepEqual(candidate.finalQuats.mahony, baseline.finalQuats.mahony);
      assert.equal(baseline.recordedStats.estimator, "madg");
      assert.equal(candidate.recordedStats.estimator, "madg");
      assert.notEqual(baseline.recordedStats.behavior.driftRmsDeg, candidate.recordedStats.behavior.driftRmsDeg);
      assert.deepEqual(candidate.metrics.map(m => m.id), evaluation === "physical" ? ["madg"] : []);
      const pair = { scenario: "选参日志", seed: -1, baseline, candidate };
      const delta = pairDelta(pair, evaluation, "madg").delta;
      if (evaluation === "diagnostic") {
        assert.equal(result.selection.kind, "diagnostic");
        assert.equal(result.locked, null);
        assert.equal(delta, null);
      } else {
        assert.ok(delta !== null);
        assert.equal(result.selection.deltaMeanDeg, delta);
        assert.equal(pairDelta(pair, evaluation).delta, null);
      }
    }
  });
});

test("实际 Worker：不同文件摘要、校准声明、参考和时间原点不能使全帧导出成为独立输入", async () => {
  await withWorker(async (worker, messages, wait) => {
    const search = recordedFake(true), holdout = recordedFake(true);
    for (const f of search.frames) { f.tMs += 3210.1234; f.gyroDps[0] = 1.12345678; }
    Object.assign(holdout, { id: "other", role: "holdout", sha256: "c".repeat(64), imuCalibrated: true });
    for (const f of holdout.frames) { f.gyroDps[0] = 1.123457; f.qTrue = { w: 0, x: 0, y: 1, z: 0 }; }
    const t = recordedTask("physical", search);
    t.datasets!.holdout = { ...t.datasets!.search, id: holdout.id, sha256: holdout.sha256, role: "holdout", imuCalibrated: true };
    t.holdoutIndependent = true;
    worker.postMessage({ type: "start", jobId: 1, task: t, buildId: "roundtrip", recorded: { search, holdout }, singleCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const response = await wait(terminal(1));
    assert.ok(response.type === "error"); assert.match(response.message, /IMU 输入相同/);
    assert.equal(messages.length, 1);
  });
});

test("实际 Worker：半微秒边界的回放经拆步和全帧 CSV 往返后不能再次验收", async () => {
  const source = parseImuCsv(["# imu=raw",
    "t_us,gyro_x_rad,gyro_y_rad,gyro_z_rad,accel_x_g,accel_y_g,accel_z_g,mx,my,mz,external_ref_qw,external_ref_qx,external_ref_qy,external_ref_qz",
    ...Array.from({ length: 25 }, (_, i) => `${i * 333333.5},0.1,0,0,0,0,-1,30,0,40,1,0,0,0`),
  ].join("\n"));
  assert.equal(source.frames.length, 25);
  const player = new ReplayPlayer(), rows: RawRow[] = [];
  const loop = new SolveLoop({ estimators: [new ComplementaryEstimator()], solveRateHz: 0,
    calibrate: { mag: v => v, accel: v => v }, magEnabled: true, autoCoarseAlign: false,
    onFrame: ({ t, sample }) => rows.push({ t, ...sample, qTrue: source.frames[rows.length].qTrue }) });
  player.load(source.frames, 0);
  for (let tick = 0; tick < 2; tick++) player.advanceWork(0, ({ first, frame: f, dtSec, tSec, budgetSec }) => {
    if (first) assert.ok(loop.enqueueFrame({ gyro: f.gyroDps.map(v => v * Math.PI / 180) as RawRow["gyro"],
      accel: f.accelMs2, mag: f.magUt, hasMag: f.hasMag }, dtSec, tSec));
    return loop.drain(0.05, 4000, budgetSec).processedSec;
  }, 5);
  const exported = parseImuCsv(serializeRawImuCsv(rows, ["# imu=raw"], "external"));
  assert.equal(exported.frames.length, 25);
  assert.ok(exported.hasTruth);
  const search = { ...recordedFake(true), frames: source.frames };
  const holdout: RecordedDataset = { ...search, id: "export", role: "holdout", sha256: "c".repeat(64), frames: exported.frames };
  const t = recordedTask("physical", search);
  t.datasets!.search.durationSec = player.durationSec;
  t.datasets!.holdout = { ...t.datasets!.search, id: holdout.id, sha256: holdout.sha256, role: "holdout" };
  t.holdoutIndependent = true;
  await withWorker(async (worker, _messages, wait) => {
    worker.postMessage({ type: "start", jobId: 1, task: t, buildId: "roundtrip", recorded: { search, holdout }, verifyCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const response = await wait(terminal(1));
    assert.ok(response.type === "error", `第22帧 ${rows[21].t} s，验收结果 ${response.type === "done" ? response.result.mode : response.type}`);
    assert.match(response.message, /IMU 输入相同/);
  });
  assert.equal(rows[21].t, 7.0000035);
  assert.equal(Math.round(exported.frames[21].tMs * 1000), 7000004);
});

test("实际 Worker：日志指纹不匹配时拒绝，不消费伪造数据", async () => {
  await withWorker(async (worker, _messages, wait) => {
    const data = recordedFake(false);
    const t = recordedTask("diagnostic", data);
    t.datasets!.search.sha256 = "c".repeat(64);
    worker.postMessage({ type: "start", jobId: 23, task: t, buildId: "test-build", recorded: { search: data }, singleCandidate: { kp: 2, ki: 0.2 } } satisfies TuningRequest);
    const response = await wait(terminal(23));
    assert.equal(response.type, "error");
    if (response.type === "error") assert.match(response.message, /指纹不一致/);
  });
});

test("实际 Worker：取消、迟到 start/cancel、新任务替换均不污染最新结果", async () => {
  await withWorker(async (worker, messages, wait) => {
    const slow = task({ ...defaultExperimentConfig(), durationSec: 600 });
    const fast = task({ ...defaultExperimentConfig(), durationSec: 0.1 });
    worker.postMessage({ type: "start", jobId: 10, task: slow, buildId: "test-build", singleCandidate: { kp: 2, ki: 0.1 } } satisfies TuningRequest);
    worker.postMessage({ type: "start", jobId: 11, task: slow, buildId: "test-build", singleCandidate: { kp: 3, ki: 0.1 } } satisfies TuningRequest);
    worker.postMessage({ type: "start", jobId: 12, task: fast, buildId: "test-build", singleCandidate: { kp: 2, ki: 0.1 } } satisfies TuningRequest);
    worker.postMessage({ type: "cancel", jobId: 11 } satisfies TuningRequest);
    worker.postMessage({ type: "start", jobId: 10, task: fast, buildId: "test-build", singleCandidate: { kp: 4, ki: 0.2 } } satisfies TuningRequest);
    const response = await wait(terminal(12));
    assert.equal(response.type, "done");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(messages.filter(m => m.type === "done").every(m => m.jobId === 12));
    assert.ok(messages.filter(m => m.type === "heartbeat").every(m => m.jobId === 12));
    assert.ok(!messages.some(m => m.jobId === 11 && m.type === "done"));
    const cancelJob = task({ ...defaultExperimentConfig(), durationSec: 600 });
    worker.postMessage({ type: "start", jobId: 13, task: cancelJob, buildId: "test-build" } satisfies TuningRequest);
    worker.postMessage({ type: "cancel", jobId: 13 } satisfies TuningRequest);
    const cancelled = await wait(terminal(13));
    assert.equal(cancelled.type, "cancelled");
    assert.ok(!messages.some(m => m.jobId === 13 && m.type === "done"));
  });
});
