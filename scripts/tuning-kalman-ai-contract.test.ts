/** ESKF v2：有限 AI 追加、摘要边界、证据锁定与实际 Node Worker。 */
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { runExperiment, type EstimatorRunMetrics, type HeadlessRunResult } from "../src/core/runner";
import { buildAiTuningSummary, serializeAiSummary } from "../src/core/ai-advisor";
import { generateFromProposals, generateGrid } from "../src/core/tuning-search";
import { acceptCandidate, applyTuningValues, candidateKey, KALMAN_AI_TUNING_POLICY, KALMAN_TUNING_POLICY,
  parseTuningTask, tuningSeedGroups, type KalmanTuningTask, type KalmanValues, type TuningValues } from "../src/core/tuning-spec";
import { selectLockedCandidate, type TuningPair } from "../src/core/tuning-score";
import { buildTuningReport, serializeTuningReport, validateTuningReport, type TuningReport, type TuningReportAiSearch } from "../src/core/tuning-report";
import type { TuningDone, TuningRequest, TuningResponse, TuningRunRecord } from "../src/core/tuning-protocol";

const BASE: KalmanValues = { gyroNoiseDps: 1.99, obsNoise: 0.005 };
const AI: KalmanValues[] = Array.from({ length: 8 }, (_, i) => ({ gyroNoiseDps: Number((0.02 + i * 0.01).toFixed(2)), obsNoise: 0.025 }));
const BUILD = "kalman-ai-contract";
function task(): KalmanTuningTask {
  const baseConfig = defaultExperimentConfig();
  Object.assign(baseConfig, { seed: 23122, scenario: "manual", durationSec: 20, steadyFromSec: 6,
    solveRateHz: 50, autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
  Object.assign(baseConfig.imu, { gyroBiasDps: 0.5, gyroWalkDps: 0.01, linAccel: 0, vibration: 0,
    gyroNoiseDps: 0.2, accelNoise: 0.1, magNoise: 0.1 });
  Object.assign(baseConfig.estimators.kalman, { enabled: true, magEnabled: true, kalmanGate: "angle", kalmanResetCov: true });
  Object.assign(baseConfig.estimators.kalman.params, BASE);
  const raw: KalmanTuningTask = {
    schema: 1, estimator: "kalman", source: "simulation", evaluation: "physical", baseConfig,
    policy: structuredClone(KALMAN_AI_TUNING_POLICY), deferHoldout: true,
    simulation: { scenarios: ["manual"], ...tuningSeedGroups(baseConfig.seed, "kalman") },
    parameters: {
      gyroNoiseDps: { control: { min: 0.01, max: 2, step: 0.01 }, search: { min: 0.01, max: 2 } },
      obsNoise: { control: { min: 0.005, max: 1, step: 0.005 }, search: { min: 0.005, max: 1 } },
    }, budget: { maxCandidates: 20 }, minImprovementDeg: 0.02,
  };
  const parsed = parseTuningTask(raw);
  assert.ok(parsed.ok && parsed.value.estimator === "kalman");
  return parsed.value;
}
function metric(error: number): EstimatorRunMetrics {
  return {
    id: "kalman", label: "ESKF", n: 1000, mean: error, rmse: error, max: 10,
    p50: error, p95: error, steadyRmse: error, tiltRmse: error, yawRmse: 0,
    convergedAt: 1, gateRejects: 0, steadyFromSec: 6, steadyMode: "exact",
    numericalHealthChecked: true, numericalFaults: 0, covarianceResets: 0,
    neesThetaMean: 1, neesAttCount: 1000, steadyNeesAttMean: 1, steadyNeesAttCount: 700,
    neesBiasMean: 1, neesBiasCount: 1000, steadyNeesBiasMean: 1, steadyNeesBiasCount: 700,
    nisAccelMean: 1, nisAccelCount: 1000, steadyNisAccelMean: 1, steadyNisAccelCount: 700, nisAccelRejectedCount: 0,
    nisMagMean: 1, nisMagCount: 1000, steadyNisMagMean: 1, steadyNisMagCount: 700, nisMagRejectedCount: 0,
  };
}
function record(t: KalmanTuningTask, values: TuningValues, seed: number, origin: TuningRunRecord["origin"], error: number): TuningRunRecord {
  const config = applyTuningValues(t.baseConfig, values, "kalman");
  config.seed = seed;
  const run: HeadlessRunResult = {
    config, window: { startSec: 0, endSec: 20 }, metrics: [metric(error)], finalQuats: {} as HeadlessRunResult["finalQuats"], events: [],
    termination: { reason: "completed", requestedEndSec: 20, endSec: 20, lastSolveSec: 20, pendingTailSec: 0 },
  };
  return { origin, values, scenario: "manual", seed, run };
}
const pairs = (baseline: TuningRunRecord[], runs: TuningRunRecord[]): TuningPair[] => runs.map(r => ({
  scenario: r.scenario, seed: r.seed, baseline: baseline.find(b => b.scenario === r.scenario && b.seed === r.seed)!.run, candidate: r.run,
}));
const selection = (baseline: TuningRunRecord[], search: TuningDone["search"]) => selectLockedCandidate(
  search.map(item => ({ values: item.candidate.effective, pairs: pairs(baseline, item.runs) })), 0.02, undefined, "physical", "kalman");
const emptyLedger = (): TuningReportAiSearch => ({ requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8, rounds: [] });
function reportOf(t: KalmanTuningTask, result: TuningDone, aiSearch = emptyLedger()): TuningReport {
  return buildTuningReport({ createdAtIso: "2026-12-05T00:00:00Z", buildId: BUILD, task: t, result, aiSearch });
}
function synthetic(count = 8): { t: KalmanTuningTask; result: TuningDone; ledger: TuningReportAiSearch; report: TuningReport } {
  const t = task(), grid = generateGrid(t);
  assert.ok(grid.ok);
  const baseline = t.simulation!.searchSeeds.map(seed => record(t, BASE, seed, "baseline", 2));
  const seen = new Set(grid.value.map(item => candidateKey(item.effective)));
  const search = grid.value.map(candidate => ({ candidate, runs: t.simulation!.searchSeeds.map(seed => record(t, candidate.effective, seed, "search", 1.5)) }));
  for (const [i, values] of AI.slice(0, count).entries()) {
    const checked = acceptCandidate(t, values, "ai", seen);
    assert.ok(checked.ok && checked.value);
    seen.add(candidateKey(values));
    search.push({ candidate: checked.value, runs: t.simulation!.searchSeeds.map(seed => record(t, values, seed, "search", 1 - i * 0.05)) });
  }
  const selected = selection(baseline, search);
  const result: TuningDone = { buildId: BUILD, evaluation: "physical", baseline, search, selection: selected,
    locked: selected.candidate, holdout: [], acceptance: null, mode: "exploratory" };
  const ledger = emptyLedger();
  ledger.requestsUsed = Math.ceil(count / 4); ledger.candidatesUsed = count;
  for (let offset = 12; offset < search.length; offset += 4) {
    const batch = search.slice(offset, offset + 4), scored = selection(baseline, batch);
    ledger.rounds.push({ index: ledger.rounds.length + 1, candidateCount: batch.length, model: "fixture",
      best: scored.candidate, meanDeltaDeg: scored.deltaMeanDeg });
  }
  return { t, result, ledger, report: reportOf(t, result, ledger) };
}
const reject = (report: TuningReport, change: (copy: TuningReport) => void): void => {
  const copy = structuredClone(report); change(copy);
  assert.throws(() => validateTuningReport(copy));
  assert.throws(() => serializeTuningReport(copy));
};

test("v2 冻结 v1 相同数值门槛、3+8、20s与4×3，仅新增2×4 AI且累计20", () => {
  const { id: _id, maxCandidates: _max, ai, ...v2 } = KALMAN_AI_TUNING_POLICY;
  const { id: _oldId, maxCandidates: _oldMax, ...v1 } = KALMAN_TUNING_POLICY;
  assert.deepEqual(v2, v1);
  assert.deepEqual(ai, { requestLimit: 2, candidatesPerRound: 4, candidateLimit: 8 });
  const t = task();
  for (const maxCandidates of [4, 12, 20]) assert.ok(parseTuningTask({ ...t, budget: { maxCandidates } }).ok);
  assert.equal(parseTuningTask({ ...t, budget: { maxCandidates: 21 } }).ok, false);
  assert.equal(generateFromProposals(t, AI.slice(0, 5), "ai").ok, false);
  assert.equal(generateFromProposals(t, AI.slice(0, 4), "ai").ok, true);
  for (const origin of ["user", "refine", "grid"] as const) assert.equal(acceptCandidate(t, AI[0], origin, new Set()).ok, false);
  for (const proposed of [{ ...AI[0], beta: 0.1 }, { ...AI[0], magEnabled: false }, { ...AI[0], gyroNoiseDps: 2.01 }, { ...AI[0], obsNoise: NaN }]) {
    assert.equal(acceptCandidate(t, proposed, "ai", new Set()).ok, false);
  }
  const old = { ...t, policy: KALMAN_TUNING_POLICY, budget: { maxCandidates: 12 } };
  assert.equal(acceptCandidate(old, AI[0], "ai", new Set()).ok, false);
});

test("v2 报告20候选及每轮实测赢家往返；枚举、预算、指标、原因和阈值篡改拒绝", () => {
  const { report } = synthetic();
  assert.equal(report.search.length, 20);
  assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(report))), report);
  for (const change of [
    (r: TuningReport) => { delete r.aiSearch; },
    (r: TuningReport) => { r.search[12].candidate.origin = "grid"; },
    (r: TuningReport) => { r.search[12].candidate.origin = "user"; },
    (r: TuningReport) => { r.search.push(r.search[12]); },
    (r: TuningReport) => { r.aiSearch!.requestLimit = 3; },
    (r: TuningReport) => { r.aiSearch!.requestsUsed = 3; },
    (r: TuningReport) => { r.aiSearch!.candidatesUsed = 7; },
    (r: TuningReport) => { r.aiSearch!.candidateLimit = 9; },
    (r: TuningReport) => { r.aiSearch!.rounds[0].candidateCount = 5; r.aiSearch!.rounds[1].candidateCount = 3; },
    (r: TuningReport) => { r.aiSearch!.rounds[1].index = 1; },
    (r: TuningReport) => { r.aiSearch!.rounds[0].best = AI[7]; },
    (r: TuningReport) => { r.aiSearch!.rounds[0].meanDeltaDeg = -999; },
    (r: TuningReport) => { r.locked = AI[0]; },
    (r: TuningReport) => { r.selection.reason = "AI声称已通过"; },
    (r: TuningReport) => { r.search[19].runs[0].metrics[0].steadyRmse = 100; },
    (r: TuningReport) => { r.baseline[0].metrics[0].steadyFromSec = -1; },
    (r: TuningReport) => { r.search[0].runs[0].metrics[0].steadyFromSec = 5; },
    (r: TuningReport) => { r.search[0].runs[0].metrics[0].steadyFromSec = 19.999; },
    (r: TuningReport) => { r.search[0].runs[0].metrics[0].steadyFromSec = 20; },
    (r: TuningReport) => { r.search[0].runs[0].metrics[0].steadyMode = "early-stop"; },
    (r: TuningReport) => { Object.assign((r.task as KalmanTuningTask).policy.improvement, { absoluteDeg: 0 }); },
    (r: TuningReport) => { Object.assign((r.task as KalmanTuningTask).policy, { id: "kalman-two-noise/v1" }); },
  ]) reject(report, change);
});

test("报告冻结显式与缺省稳态窗口，兼容0起点和非整数世界步周期", () => {
  for (const [rate, configured, expected] of [[50, undefined, 12.008], [50, 0, 0.02], [200, undefined, 12.0024], [200, 0, 0.006]] as const) {
    const { report } = synthetic(0), config = report.task.baseConfig;
    config.solveRateHz = rate;
    if (configured === undefined) delete config.steadyFromSec;
    else config.steadyFromSec = configured;
    const actual = runExperiment(config, { trackNumericalHealth: true }).metrics.find(m => m.id === "kalman")!;
    assert.ok(Math.abs(actual.steadyFromSec! - expected) < 1e-10);
    for (const r of [...report.baseline, ...report.search.flatMap(item => item.runs)]) r.metrics[0].steadyFromSec = actual.steadyFromSec;
    assert.doesNotThrow(() => validateTuningReport(report));
    reject(report, r => { r.search[0].runs[0].metrics[0].steadyFromSec = expected + 0.01; });
  }
});

test("摘要仅保留选参证据及σ/NIS/NEES/n/健康诊断；隐藏字段与留出混入不出站", () => {
  const { t, result } = synthetic(0);
  for (const r of [...result.baseline, ...result.search.flatMap(item => item.runs)]) {
    Object.assign(r.run, { frames: ["RAW_SECRET"], apiKey: "KEY_SECRET", private: "CONFIG_SECRET" });
    Object.assign(r.run.metrics[0], { holdout: "HOLDOUT_SECRET" });
  }
  const round = { index: 1, total: 2, requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8, holdout: "ROUND_SECRET" };
  const summary = buildAiTuningSummary(t, result, round), text = serializeAiSummary(summary);
  assert.deepEqual(Object.keys(summary.baseline), ["gyroNoiseDps", "obsNoise", "runs"]);
  assert.match(summary.parameterMeaning!.gyroNoiseDps!, /σ²·dt/);
  assert.match(summary.parameterMeaning!.obsNoise!, /无量纲/);
  assert.match(summary.restrictions.join(" "), /不是严格卡方/);
  const diagnostics = (summary.baseline.runs[0].metrics as { diagnostics: { neesAtt: { n: number; steadyN: number }; health: { checked: boolean } } }).diagnostics;
  assert.deepEqual(diagnostics.neesAtt, { mean: 1, n: 1000, steadyMean: 1, steadyN: 700 });
  assert.equal(diagnostics.health.checked, true);
  assert.doesNotMatch(text, /holdout|RAW_SECRET|KEY_SECRET|CONFIG_SECRET|ROUND_SECRET|HOLDOUT_SECRET|finalQuats|baseConfig|"frames"/);
  for (const change of [
    (r: TuningDone) => { r.baseline[0].origin = "holdout"; },
    (r: TuningDone) => { r.search[0].runs[0].seed = t.simulation!.holdoutSeeds[0]; },
    (r: TuningDone) => { r.search[0].runs[0].run.config.estimators.kalman.magEnabled = false; },
    (r: TuningDone) => { r.holdout = [r.baseline[0]]; r.mode = "validated"; },
    (r: TuningDone) => { Object.assign(r.baseline[0].run.metrics[0], { n: { secret: "HOLDOUT_SECRET" } }); },
  ]) { const bad = structuredClone(result); change(bad); assert.throws(() => buildAiTuningSummary(t, bad, round)); }
  const changed = structuredClone(result); changed.baseline[0].run.config.imu.magNoise = 2;
  assert.throws(() => reportOf(t, changed), /冻结/);
});

test("v2 磁关无样本摘要是null/0，不把缺失诊断补成零或卡方通过", () => {
  const { t, result } = synthetic(0);
  t.baseConfig.estimators.kalman.magEnabled = false;
  for (const r of [...result.baseline, ...result.search.flatMap(item => item.runs)]) {
    r.run.config.estimators.kalman.magEnabled = false;
    Object.assign(r.run.metrics[0], { nisMagMean: NaN, nisMagCount: 0, steadyNisMagMean: NaN, steadyNisMagCount: 0 });
  }
  const summary = buildAiTuningSummary(t, result);
  const d = (summary.baseline.runs[0].metrics as { diagnostics: { nisMag: unknown } }).diagnostics;
  assert.deepEqual(d.nisMag, { mean: null, n: 0, steadyMean: null, steadyN: 0, rejected: 0 });
});

async function withWorker(body: (send: (input: Omit<Extract<TuningRequest, { type: "start" }>, "type" | "jobId" | "buildId">) => Promise<TuningResponse>, messages: TuningResponse[]) => Promise<void>): Promise<void> {
  const worker = new Worker(new URL("./fixtures/tuning-worker-bootstrap.mjs", import.meta.url), { execArgv: [] });
  const messages: TuningResponse[] = [];
  let jobId = 0;
  const pending = new Set<(e: Error) => void>();
  const ready = new Promise<void>((resolve, reject) => {
    pending.add(reject);
    worker.on("message", m => { if (m.type === "fixture-ready") { pending.delete(reject); resolve(); } });
  });
  worker.on("error", e => { for (const reject of pending) reject(e instanceof Error ? e : new Error(String(e))); });
  worker.on("exit", code => { for (const reject of pending) reject(new Error(`Worker exit ${code}`)); });
  const send = (input: Omit<Extract<TuningRequest, { type: "start" }>, "type" | "jobId" | "buildId">): Promise<TuningResponse> => new Promise((resolve, reject) => {
    const id = ++jobId;
    const timer = setTimeout(() => fail(new Error("Worker响应超时")), 100000);
    const fail = (e: Error): void => { cleanup(); reject(e); };
    const listener = (message: TuningResponse): void => {
      if (message.jobId !== id) return;
      messages.push(message);
      if (message.type === "done" || message.type === "error" || message.type === "cancelled") { cleanup(); resolve(message); }
    };
    const cleanup = (): void => { clearTimeout(timer); pending.delete(fail); worker.off("message", listener); };
    pending.add(fail); worker.on("message", listener);
    worker.postMessage({ type: "start", jobId: id, buildId: BUILD, ...input } satisfies TuningRequest);
  });
  try { await ready; await body(send, messages); }
  finally { for (const reject of [...pending]) reject(new Error("Worker测试收尾")); await worker.terminate(); }
}

test("真实Worker：AI本地复算→非网格唯一锁定→8留出独立验证，不重跑搜索；恶意请求拒绝", { timeout: 120000 }, async context => {
  await withWorker(async (send, messages) => {
    const t = task();
    const searched = await send({ task: { ...t, budget: { maxCandidates: 12 } } });
    assert.ok(searched.type === "done", searched.type === "error" ? searched.message : searched.type);
    const grid = searched.result;
    assert.equal(grid.search.length, 12); assert.equal(grid.baseline.length, 3); assert.equal(grid.holdout.length, 0);
    const ledger = { ...emptyLedger(), requestsUsed: 1 };
    const evidence = reportOf(t, grid, ledger);
    const assertError = async (input: Parameters<typeof send>[0], match: RegExp): Promise<void> => {
      const before = messages.length, response = await send(input);
      assert.ok(response.type === "error"); assert.match(response.message, match);
      assert.equal(messages.slice(before).some(m => m.type === "progress"), false, "拒绝必须发生在复算之前");
    };
    await assertError({ task: t, candidates: [AI[0]] }, /选参证据/);
    await assertError({ task: t, candidates: Array(5).fill(AI[0]), searchEvidence: evidence }, /1–4/);
    await assertError({ task: t, candidates: [{ ...AI[0], obsNoise: 1.001 }], searchEvidence: evidence }, /超出/);
    await assertError({ task: t, candidates: [{ ...AI[0], magEnabled: false } as KalmanValues], searchEvidence: evidence }, /只能包含/);
    const frozen = structuredClone(t); frozen.baseConfig.estimators.kalman.kalmanResetCov = false;
    await assertError({ task: frozen, candidates: [AI[0]], searchEvidence: evidence }, /冻结任务/);
    const suggestions = [0.02, 0.025, 0.035, 0.045].map(obsNoise => ({ gyroNoiseDps: 0.01, obsNoise }));
    const computed = await send({ task: { ...t, budget: { maxCandidates: 4 } }, candidates: suggestions, searchEvidence: evidence });
    assert.ok(computed.type === "done", computed.type === "error" ? computed.message : computed.type);
    assert.equal(computed.result.search.length, 4);
    await assertError({ task: t, candidates: [AI[0]], searchEvidence: evidence }, /轮次已完成/);
    assert.ok(computed.result.search.every(item => item.candidate.origin === "ai"));
    for (const item of computed.result.search) for (const record of item.runs) {
      const expected = applyTuningValues(t.baseConfig, item.candidate.effective, "kalman"); expected.seed = record.seed;
      assert.deepEqual(record.run.config, expected);
      const m = record.run.metrics.find(m => m.id === "kalman")!;
      assert.equal(m.numericalHealthChecked, true); assert.equal(m.numericalFaults, 0); assert.equal(m.covarianceResets, 0);
      assert.deepEqual(record.run.metrics.filter(m => m.id !== "kalman"), grid.baseline.find(b => b.seed === record.seed)!.run.metrics.filter(m => m.id !== "kalman"));
    }
    const search = [...grid.search, ...computed.result.search], selected = selection(grid.baseline, search);
    assert.ok(selected.candidate, selected.reason);
    assert.ok(suggestions.some(v => candidateKey(v) === candidateKey(selected.candidate!)), "固定样例必须由非网格AI候选获胜");
    const result = { ...grid, search, selection: selected, locked: selected.candidate };
    const completedLedger: TuningReportAiSearch = { ...ledger, candidatesUsed: 4,
      rounds: [{ index: 1, candidateCount: 4, model: "fixture", best: computed.result.locked, meanDeltaDeg: computed.result.selection.deltaMeanDeg }] };
    const lockedEvidence = reportOf(t, result, completedLedger);
    const { deferHoldout: _defer, ...verifyTask } = t;
    await assertError({ task: verifyTask, verifyCandidate: selected.candidate }, /选参证据/);
    await assertError({ task: verifyTask, verifyCandidate: AI[7], verifyEvidence: lockedEvidence }, /唯一锁定值/);
    const used = synthetic();
    await assertError({ task: t, candidates: [AI[0]], searchEvidence: used.report }, /预算|轮次/);
    const before = messages.length;
    const verified = await send({ task: verifyTask, verifyCandidate: selected.candidate, verifyEvidence: lockedEvidence });
    assert.ok(verified.type === "done", verified.type === "error" ? verified.message : verified.type);
    assert.deepEqual(verified.result.search, []); assert.deepEqual(verified.result.baseline, []);
    assert.deepEqual(verified.result.locked, selected.candidate); assert.equal(verified.result.holdout.length, 16);
    assert.equal(messages.slice(before).filter(m => m.type === "progress").length, 16);
    assert.ok(verified.result.holdout.every(r => t.simulation!.holdoutSeeds.includes(r.seed)));
    const completed = { ...result, mode: verified.result.mode, acceptance: verified.result.acceptance, holdout: verified.result.holdout };
    const finalReport = reportOf(verifyTask, completed, completedLedger);
    assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(finalReport))), finalReport);
    reject(finalReport, r => { r.acceptance!.reason = "伪造通过"; });
    await assertError({ task: t, candidates: [AI[0]], searchEvidence: finalReport }, /留出后/);
    await assertError({ task: t, candidates: [AI[0]], searchEvidence: lockedEvidence }, /留出后/);
    context.diagnostic(`真实Worker ${39 + 15 + 16}次复算；非网格锁定=${JSON.stringify(selected.candidate)}；选参Δ=${selected.deltaMeanDeg}°；留出=${verified.result.acceptance?.kind}`);
  });
});
