import assert from "node:assert/strict";
import test from "node:test";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { runExperiment } from "../src/core/runner";
import { buildAiTuningSummary, serializeAiSummary, validateAiSuggestion } from "../src/core/ai-advisor";
import type { TuningDone, TuningRunRecord } from "../src/core/tuning-protocol";
import type { RecordedRunResult } from "../src/core/tuning-recorded";
import { TUNING_SCHEMA, KALMAN_AI_TUNING_POLICY, applyTuningValues, effectiveBaselineValues, type ComplementaryTuningTask, type KalmanTuningTask, type MadgwickTuningTask, type MahonyTuningTask, type TuningTask, type TuningValues } from "../src/core/tuning-spec";
import { generateGrid } from "../src/core/tuning-search";
import { runRecordedExperiment, type RecordedDataset } from "../src/core/tuning-recorded";
import { readFileSync } from "node:fs";

const task: MahonyTuningTask = {
  schema: TUNING_SCHEMA, estimator: "mahony", source: "simulation", evaluation: "physical",
  baseConfig: { ...defaultExperimentConfig(), durationSec: 1 },
  parameters: {
    kp: { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 0.05, max: 5 } },
    ki: { control: { min: 0, max: 0.5, step: 0.01 }, search: { min: 0, max: 0.5 } },
  },
  simulation: { scenarios: ["hover"], searchSeeds: [1], holdoutSeeds: [2] },
  budget: { maxCandidates: 1 }, minImprovementDeg: 0,
};
function record(seed: number, scenario: string): TuningRunRecord {
  const config = structuredClone(task.baseConfig);
  config.seed = seed;
  const result = runExperiment(config);
  return {
    origin: scenario === "holdout-secret" ? "holdout" : "search",
    values: { kp: 1.5, ki: 0.1 }, scenario, seed,
    run: { ...result, finalQuats: { ...result.finalQuats, mahony: { w: 1, x: 2, y: 3, z: 4 } } },
  };
}
const result: TuningDone = {
  buildId: "build-ai", evaluation: "physical",
  baseline: [record(1, "hover")],
  search: [{ candidate: { proposed: { kp: 1.5, ki: 0.1 }, effective: { kp: 1.5, ki: 0.1 }, origin: "user" }, runs: [record(1, "hover")] }],
  locked: null, selection: { kind: "keep-baseline", candidate: null, deltaMeanDeg: null, reason: "x" },
  holdout: [record(2, "holdout-secret")],
  acceptance: { kind: "keep-baseline", candidate: null, deltaMeanDeg: 99, reason: "HOLDOUT_SECRET" },
  mode: "validated",
};

test("AI 摘要只含选参集白名单，不含留出、原始帧、最终四元数或完整配置", () => {
  const summary = buildAiTuningSummary(task, result);
  const text = serializeAiSummary(summary);
  for (const forbidden of ["holdout", "HOLDOUT_SECRET", "finalQuats", "frames", "baseConfig", "magCalibration"]) {
    assert.equal(text.includes(forbidden), false, `摘要不得包含 ${forbidden}`);
  }
  assert.equal(summary.search.length, 1);
  assert.equal(summary.search[0].runs.length, 1);
  assert.equal(summary.data.source, "simulation");
  assert.equal(summary.estimator, "mahony");
  assert.deepEqual(Object.keys(summary.baseline), ["kp", "ki", "runs"]);
  assert.deepEqual(summary.search[0].candidate, { kp: 1.5, ki: 0.1, origin: "user" });
  assert.ok(Array.isArray(summary.restrictions) && summary.restrictions.length >= 2);
});

test("AI 摘要只保留指标与行为，不把任务对象原样序列化", () => {
  const summary = buildAiTuningSummary(task, result);
  const run = summary.search[0].runs[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(run).sort(), ["behavior", "case", "metrics", "seed", "termination"]);
  assert.equal("config" in (run.metrics as object), false);
});

const madgTask: MadgwickTuningTask = {
  ...task, estimator: "madg",
  parameters: { beta: { control: { min: 0.01, max: 1, step: 0.01 }, search: { min: 0.01, max: 1 } } },
};
const madgResult: TuningDone = {
  ...result,
  search: [{ ...result.search[0], candidate: { proposed: { beta: 0.123 }, effective: { beta: 0.12 }, origin: "ai" } }],
};

test("Madgwick 摘要只用 beta 有效值和 Madgwick 选参指标", () => {
  const sim = structuredClone(madgResult);
  for (const [index, item] of [...sim.baseline, ...sim.search[0].runs].entries()) {
    item.run.metrics.find(metric => metric.id === "mahony")!.steadyRmse = 100 + index;
    item.run.metrics.find(metric => metric.id === "madg")!.steadyRmse = index + 1;
  }
  const summary = buildAiTuningSummary(madgTask, sim);
  assert.equal(summary.estimator, "madg");
  assert.deepEqual(summary.parameters, madgTask.parameters);
  assert.deepEqual(Object.keys(summary.baseline), ["beta", "runs"]);
  assert.equal(summary.baseline.beta, 0.1);
  assert.deepEqual(summary.search[0].candidate, { beta: 0.12, origin: "ai" });
  assert.equal((summary.baseline.runs[0].metrics as { steadyRmse: number }).steadyRmse, 1);
  assert.equal((summary.search[0].runs[0].metrics as { steadyRmse: number }).steadyRmse, 2);
  assert.doesNotMatch(serializeAiSummary(summary), /"kp"|"ki"|0\.123|HOLDOUT_SECRET/);
  assert.throws(() => buildAiTuningSummary(madgTask, result), /候选与任务算法不符/);
});

test("实录 AI 摘要不借用另一算法的行为统计，也不发送实录标识或留出引用", () => {
  const search = {
    id: "PRIVATE_SEARCH_FILENAME", role: "search" as const, sha256: "a".repeat(64), frameCount: 21,
    durationSec: 1, reference: "none" as const, imuCalibrated: null,
  };
  const { simulation: _sim, ...common } = madgTask;
  const recorded: MadgwickTuningTask = {
    ...common, source: "recorded-imu", evaluation: "diagnostic",
    datasets: { search, holdout: { ...search, id: "PRIVATE_HOLDOUT_FILENAME", role: "holdout", sha256: "b".repeat(64) } },
  };
  const sim = structuredClone(madgResult);
  const noObs = { applied: 0, rejected: 0, invalid: 0, unobserved: 0 };
  const stats: RecordedRunResult["recordedStats"] = {
    estimator: "madg", reference: "none", frames: 21, consumedFrames: 21, durationSec: 1,
    substeps: 20, maxSubstepSec: 0.05, alignmentCount: 1, droppedFrames: 0, rejectedRows: 0,
    behavior: {
      driftMaxDeg: 5, driftRmsDeg: 2, accelAlignRmsDeg: 0, accelAlignMaxDeg: 0, frameRateMaxDps: 4,
      frameRateRmsDps: 2, accel: noObs, mag: noObs, truthSamples: 0,
    },
  };
  sim.baseline[0].run = { ...sim.baseline[0].run, metrics: [], recordedStats: stats } as RecordedRunResult;
  sim.search[0].runs[0].run = { ...sim.search[0].runs[0].run, metrics: [], recordedStats: { ...stats } } as RecordedRunResult;
  delete (sim.search[0].runs[0].run as RecordedRunResult).recordedStats.estimator;
  const summary = buildAiTuningSummary(recorded, sim);
  assert.equal((summary.baseline.runs[0].behavior as { driftRmsDeg: number }).driftRmsDeg, 2);
  assert.equal(summary.search[0].runs[0].behavior, null, "旧标记只能归 Mahony");
  assert.doesNotMatch(serializeAiSummary(summary), /PRIVATE_|HOLDOUT_SECRET|"holdout"|"frames"/);
});

test("多轮摘要带轮次与累计候选，仍不含留出", () => {
  const summary = buildAiTuningSummary(task, result, {
    index: 2, total: 2, requestsUsed: 1, requestLimit: 2, candidatesUsed: 4, candidateLimit: 8,
  });
  assert.deepEqual(summary.round, {
    index: 2, total: 2, requestsUsed: 1, requestLimit: 2, candidatesUsed: 4, candidateLimit: 8,
  });
  assert.ok(summary.restrictions.some(text => /第 2\/2 轮/.test(text)));
  assert.equal(serializeAiSummary(summary).includes("HOLDOUT_SECRET"), false);
  assert.throws(() => buildAiTuningSummary(task, result, {
    index: 3, total: 2, requestsUsed: 1, requestLimit: 2, candidatesUsed: 4, candidateLimit: 8,
  }), /多轮状态非法/);
});

test("AI 建议必须通过白名单、数量与有限范围校验", () => {
  const good = validateAiSuggestion({
    schema: 1, kind: "quaternion-attitude-demo/ai-suggestion",
    observations: ["o"], hypotheses: ["h"], searchSpace: { kp: [0.1, 2] },
    candidates: [{ kp: 0.5, ki: 0.05 }], validation: ["v"], risks: ["r"],
  });
  assert.deepEqual(good.candidates, [{ kp: 0.5, ki: 0.05 }]);
  const objectRange = validateAiSuggestion({
    ...good, searchSpace: { kp: { min: 0.1, max: 2 }, ki: { min: 0, max: 0.5 } },
  });
  assert.deepEqual(objectRange.searchSpace, { kp: [0.1, 2], ki: [0, 0.5] });
  for (const bad of [
    { ...good, unexpected: true },
    { ...good, candidates: [{ kp: NaN, ki: 0 }] },
    { ...good, candidates: [{ kp: 1, beta: 0.1 }] },
    { ...good, candidates: Array.from({ length: 9 }, () => ({ kp: 1, ki: 0 })) },
    { ...good, searchSpace: { kp: [2, 1] } },
    { ...good, searchSpace: { beta: [0, 1] } },
  ]) assert.throws(() => validateAiSuggestion(bad));
});

test("Kalman v2 AI 建议只接受两项σ、固定范围与每次至多4组，不接受冻结开关", () => {
  const good = {
    schema: 1, kind: "quaternion-attitude-demo/ai-suggestion", observations: [], hypotheses: [], validation: [], risks: [],
    searchSpace: { gyroNoiseDps: [0.01, 2], obsNoise: { min: 0.005, max: 1 } },
    candidates: [{ gyroNoiseDps: 0.016, obsNoise: 0.008 }],
  };
  assert.deepEqual(validateAiSuggestion(good, "kalman").candidates, good.candidates, "AI原值由本地Worker独立量化");
  for (const patch of [
    { candidates: Array(5).fill(good.candidates[0]) },
    { candidates: [{ gyroNoiseDps: 0, obsNoise: 0.1 }] },
    { candidates: [{ gyroNoiseDps: 2.001, obsNoise: 0.1 }] },
    { candidates: [{ gyroNoiseDps: 0.1, obsNoise: 0.0049 }] },
    { candidates: [{ gyroNoiseDps: 0.1, obsNoise: Infinity }] },
    { candidates: [{ ...good.candidates[0], kalmanGate: "angle" }] },
    { candidates: [{ ...good.candidates[0], magEnabled: false }] },
    { candidates: [{ beta: 0.1 }] },
    { searchSpace: { obsNoise: [0.004, 1] } },
    { searchSpace: { gyroNoiseDps: [0.01, 2.001] } },
    { searchSpace: { kalmanChi2: [1, 2] } },
  ]) assert.throws(() => validateAiSuggestion({ ...good, ...patch }, "kalman"));
  assert.throws(() => validateAiSuggestion(good, "comp"), /算法外参数/);
});

test("Madgwick AI 建议使用显式算法白名单，候选与区间均受 beta 边界约束", () => {
  const valid = {
    schema: 1, kind: "quaternion-attitude-demo/ai-suggestion",
    observations: [], hypotheses: [], validation: [], risks: [],
    searchSpace: { beta: { min: 0.01, max: 1 } }, candidates: [{ beta: 0.01 }, { beta: 1 }],
  };
  const parsed = validateAiSuggestion(valid, "madg");
  assert.deepEqual(parsed.searchSpace, { beta: [0.01, 1] });
  assert.deepEqual(parsed.candidates, valid.candidates);
  assert.throws(() => validateAiSuggestion(valid));
  for (const invalid of [
    { candidates: [{ kp: 1, ki: 0 }] }, { candidates: [{ beta: 0.1, ki: 0 }] }, { candidates: [{}] },
    { candidates: [{ beta: 0 }] }, { candidates: [{ beta: 1.0001 }] }, { candidates: [{ beta: Infinity }] },
    { searchSpace: { beta: [0, 1] } }, { searchSpace: { beta: [0.01, 1.001] } },
    { searchSpace: { beta: [0.9, 0.1] } }, { searchSpace: { kp: [0.5, 1] } },
  ]) assert.throws(() => validateAiSuggestion({ ...valid, ...invalid }, "madg"));
});

const compTask: ComplementaryTuningTask = {
  ...task, estimator: "comp", deferHoldout: true, budget: { maxCandidates: 20 },
  parameters: { alpha: { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 0.05, max: 5 } } },
};
const firstRound = { index: 1, total: 2, requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8 };
async function searchEvidence(frozen: TuningTask, dataset?: RecordedDataset): Promise<TuningDone> {
  const base = effectiveBaselineValues(frozen), grid = generateGrid({ ...frozen, budget: { maxCandidates: 12 } });
  assert.ok(base.ok); assert.ok(grid.ok);
  const run = async (values: TuningValues, origin: "baseline" | "search"): Promise<TuningRunRecord[]> => {
    const scenario = dataset ? "选参日志" : frozen.simulation!.scenarios[0];
    const seed = dataset ? -1 : frozen.simulation!.searchSeeds[0];
    const config = applyTuningValues(frozen.baseConfig, values, frozen.estimator);
    if (!dataset) { config.scenario = scenario; config.seed = seed; }
    return [{ origin, scenario, seed, values, run: dataset
      ? await runRecordedExperiment(config, dataset, { framesPerSlice: 1000 }, frozen.estimator) : runExperiment(config) }];
  };
  const search = [];
  for (const candidate of grid.value) search.push({ candidate, runs: await run(candidate.effective, "search") });
  return { buildId: "ai-source-contract", evaluation: frozen.evaluation, baseline: await run(base.value, "baseline"), search,
    locked: null, selection: { kind: "keep-baseline", candidate: null, deltaMeanDeg: null, reason: "探索" },
    holdout: [], acceptance: null, mode: "exploratory" };
}
const logDataset = (hasTruth: boolean): RecordedDataset => ({
  id: "PRIVATE_SEARCH_FILENAME", sha256: "a".repeat(64), role: "search", hasTruth,
  parseComplete: true, imuCalibrated: null, rejectedRows: 0,
  frames: Array.from({ length: 21 }, (_, index) => ({
    tMs: index * 50, gyroDps: [0.1, 0, 0], accelMs2: [0, 0, -9.81], magUt: [30, 0, 40], hasMag: true, gyroValid: true, accelValid: true,
    ...(hasTruth ? { qTrue: { w: 1, x: 0, y: 0, z: 0 } } : {}),
  })),
});
const logRef = (data: RecordedDataset) => ({
  id: data.id, sha256: data.sha256, role: data.role, frameCount: data.frames.length, durationSec: 1,
  reference: data.hasTruth ? "external" as const : "none" as const, imuCalibrated: data.imuCalibrated,
});

test("comp AI 只接受 alpha=[0.05,5]、两种区间形状与每次至多4组", () => {
  const valid = { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion", observations: [], hypotheses: [], validation: [], risks: [],
    candidates: [{ alpha: 0.05 }, { alpha: 5 }] };
  for (const alpha of [[0.05, 5], { min: 0.05, max: 5 }]) {
    const parsed = validateAiSuggestion({ ...valid, searchSpace: { alpha } }, "comp");
    assert.deepEqual(parsed.searchSpace, { alpha: [0.05, 5] });
    assert.deepEqual(parsed.candidates, valid.candidates);
    assert.throws(() => validateAiSuggestion({ ...valid, searchSpace: { alpha } }, "madg"));
  }
  assert.equal(validateAiSuggestion({ ...valid, candidates: Array(4).fill({ alpha: 0.5 }) }, "comp").candidates.length, 4);
  for (const candidates of [Array(5).fill({ alpha: 0.5 }), [{}], [{ alpha: 0.1, kp: 1 }], [{ beta: 0.1 }],
    ...[0.049, 5.001, NaN, Infinity, null, "0.1"].map(alpha => [{ alpha }])]) {
    assert.throws(() => validateAiSuggestion({ ...valid, candidates }, "comp"));
  }
  for (const searchSpace of [{ beta: [0.1, 1] }, { alpha: [5, 0.05] }, { alpha: [0.049, 5] },
    { alpha: { min: 0.05, max: 5, step: 0.05 } }, { alpha: [0.05, Infinity] }]) {
    assert.throws(() => validateAiSuggestion({ ...valid, searchSpace }, "comp"));
  }
});

test("comp 摘要只投影 alpha 有效值与本算法入带/稳态波动，附单位和有限预算", async () => {
  const done = await searchEvidence(compTask);
  const metric = done.search[0].runs[0].run.metrics.find(item => item.id === "comp")!;
  metric.convergedAt = 0.125; metric.steadyErrorStdDeg = 0.375;
  done.search[0].runs[0].run.metrics.find(item => item.id === "mahony")!.steadyErrorStdDeg = 999;
  Object.assign(done.search[0].runs[0].run, { frames: "RAW_IMU_SECRET", apiKey: "KEY_SECRET" });
  const summary = buildAiTuningSummary(compTask, done, firstRound);
  assert.equal(summary.estimator, "comp");
  assert.deepEqual(Object.keys(summary.baseline), ["alpha", "runs"]);
  assert.deepEqual(summary.search[0].candidate, { alpha: done.search[0].candidate.effective.alpha, origin: "grid" });
  const metrics = summary.search[0].runs[0].metrics as Record<string, unknown>;
  assert.equal(metrics.convergedAt, 0.125); assert.equal(metrics.steadyErrorStdDeg, 0.375);
  assert.match(summary.parameterMeaning!.alpha!, /s⁻¹.*入带.*s.*波动.*°/);
  assert.ok(summary.restrictions.some(text => /2 轮.*4 个.*8 个.*20 个/.test(text)));
  assert.doesNotMatch(serializeAiSummary(summary), /holdout|RAW_IMU_SECRET|KEY_SECRET|apiKey|finalQuats|baseConfig|"kp"|"beta"/);
  for (const round of [{ ...firstRound, total: 3 }, { ...firstRound, requestLimit: 3 }, { ...firstRound, candidateLimit: 9 },
    { ...firstRound, candidatesUsed: 1 }, { ...firstRound, index: 2 }]) assert.throws(() => buildAiTuningSummary(compTask, done, round), /多轮/);
  assert.throws(() => buildAiTuningSummary(compTask, { ...done, mode: "validated" }), /留出已使用/);
  const polluted = structuredClone(done); polluted.search[0].runs[0].origin = "holdout";
  assert.throws(() => buildAiTuningSummary(compTask, polluted), /非选参证据|留出混入/);
  assert.throws(() => buildAiTuningSummary(compTask, { ...done, search: done.search.slice(1) }), /网格|预算/);
});

test("comp 日志三模式摘要使用实际选参日志，省略标识/留出/原始帧", async () => {
  const { simulation: _simulation, ...common } = compTask;
  for (const evaluation of ["physical", "static", "diagnostic"] as const) {
    const dataset = logDataset(evaluation === "physical");
    const frozen: ComplementaryTuningTask = { ...common, source: "recorded-imu", evaluation,
      datasets: { search: logRef(dataset) }, ...(evaluation === "physical" ? { truthConfirmed: true } : {}),
      ...(evaluation === "static" ? { staticConfirmed: true } : {}) };
    const done = await searchEvidence(frozen, dataset);
    const summary = buildAiTuningSummary(frozen, done, firstRound);
    assert.equal(summary.source, "recorded-imu"); assert.equal(summary.evaluation, evaluation);
    assert.equal((summary.data.search as { durationSec: number }).durationSec, 1);
    assert.equal((summary.baseline.runs[0].behavior as { driftRmsDeg: number }).driftRmsDeg >= 0, true);
    assert.deepEqual(Object.keys(summary.search[0].candidate), ["alpha", "origin"]);
    assert.doesNotMatch(serializeAiSummary(summary), /PRIVATE_|holdout|"frames"|baseConfig|finalQuats|NaN|Infinity/);
    if (evaluation === "diagnostic") assert.ok(summary.restrictions.some(text => /没有物理真值.*不得推断/.test(text)));
    const wrong = structuredClone(done); wrong.baseline[0].run.config.seed = -1;
    assert.throws(() => buildAiTuningSummary(frozen, wrong), /配置/);
  }
});

test("Kalman 日志三模式允许无误差样本，保留NIS健康且不报告bias NEES", async () => {
  for (const evaluation of ["physical", "static", "diagnostic"] as const) {
    const dataset = logDataset(evaluation === "physical");
    const frozen: KalmanTuningTask = {
      schema: 1, estimator: "kalman", source: "recorded-imu", evaluation, baseConfig: task.baseConfig,
      parameters: {
        gyroNoiseDps: { control: { min: 0.01, max: 2, step: 0.01 }, search: { min: 0.01, max: 2 } },
        obsNoise: { control: { min: 0.005, max: 1, step: 0.005 }, search: { min: 0.005, max: 1 } },
      },
      policy: KALMAN_AI_TUNING_POLICY, datasets: { search: logRef(dataset) },
      minImprovementDeg: 0.02, budget: { maxCandidates: 20 }, deferHoldout: true,
      ...(evaluation === "physical" ? { truthConfirmed: true } : {}), ...(evaluation === "static" ? { staticConfirmed: true } : {}),
    };
    const done = await searchEvidence(frozen, dataset);
    const summary = buildAiTuningSummary(frozen, done, firstRound);
    const metrics = summary.baseline.runs[0].metrics as Record<string, unknown>;
    const diagnostics = metrics.diagnostics as Record<string, unknown>;
    assert.equal("neesBias" in diagnostics, false);
    assert.ok(diagnostics.nisAccel); assert.ok(diagnostics.health);
    assert.equal((diagnostics.health as { checked: boolean }).checked, true);
    assert.equal((summary.data.search as { durationSec: number }).durationSec, 1);
    assert.deepEqual(Object.keys(summary.search[0].candidate), ["gyroNoiseDps", "obsNoise", "origin"]);
    if (evaluation !== "physical") { assert.equal(metrics.n, 0); assert.equal(metrics.steadyRmse, null); }
    assert.doesNotMatch(serializeAiSummary(summary), /PRIVATE_|holdout|"frames"|NaN|Infinity|neesBias/);
    assert.ok(summary.restrictions.some(text => /没有零偏真值/.test(text)));
  }
});

test("UI 复用四算法日志入口和累计证据，旧代理能力检查发生在准备摘要前", () => {
  const panel = readFileSync(new URL("../src/ui/tuning-panel.ts", import.meta.url), "utf8");
  assert.doesNotMatch(panel, /simulationOnly|source\.disabled|aiAllowed/);
  assert.match(panel, /frozen\.estimator === "comp"[\s\S]*searchEvidence: currentReport\(\)/);
  assert.match(panel, /task\.estimator !== "mahony" && !\(Array\.isArray\(estimators\) && estimators\.includes\(task\.estimator\)\)/);
  assert.ok(panel.indexOf("需重启 npm run tuning:serve") < panel.indexOf("const summary = serializeAiSummary"));
  assert.match(panel, /task\.source === "simulation" \? \["NEES 零偏"\] : \[\]/);
  assert.match(panel, /选参 \$\{batch\(searchLog\)\}，留出 \$\{batch\(holdoutLog\)\}/);
  assert.match(panel, /只读调参报告[\s\S]*历史结论，不决定当前应用资格/);
});
