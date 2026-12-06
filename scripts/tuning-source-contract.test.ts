import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { canonicalizeExperimentConfig, defaultExperimentConfig } from "../src/core/experiment-config";
import { monotonicTimelineMs } from "../src/core/replay";
import { applyTuningValues, candidateKey, KALMAN_AI_TUNING_POLICY, KALMAN_TUNING_POLICY, parseTuningTask,
  type ComplementaryTuningTask, type KalmanTuningTask, type TuningDatasetRef, type TuningEvaluation, type TuningTask } from "../src/core/tuning-spec";
import { buildTuningReport, serializeTuningReport, validateTuningReport, type TuningReport, type TuningReportAiSearch } from "../src/core/tuning-report";
import { selectLockedCandidate } from "../src/core/tuning-score";
import type { RecordedDataset } from "../src/core/tuning-recorded";
import type { TuningDone, TuningRequest, TuningResponse } from "../src/core/tuning-protocol";

const BUILD = "tuning-source-contract";
const ledger = (): TuningReportAiSearch => ({ requestsUsed: 0, requestLimit: 2, candidatesUsed: 0, candidateLimit: 8, rounds: [] });
function dataset(hasTruth: boolean, role: "search" | "holdout" = "search"): RecordedDataset {
  return {
    id: role, sha256: (role === "search" ? "a" : "b").repeat(64), role, hasTruth,
    parseComplete: true, imuCalibrated: false, rejectedRows: 0,
    frames: Array.from({ length: role === "search" ? 51 : 61 }, (_, i) => ({
      tMs: 5000 + i * (role === "search" ? 23 : 29), gyroDps: [0.5, 0.1, 0.2],
      accelMs2: [0, 0, -9.80665], magUt: [30, 0, 40], hasMag: true, gyroValid: true, accelValid: true,
      ...(hasTruth ? { qTrue: { w: 1, x: 0, y: 0, z: 0 } } : {}),
    })),
  };
}
function ref(data: RecordedDataset): TuningDatasetRef {
  const times = monotonicTimelineMs(data.frames.map(frame => frame.tMs));
  return { id: data.id, sha256: data.sha256, role: data.role, frameCount: data.frames.length,
    durationSec: (times[times.length - 1] - times[0]) / 1000,
    reference: data.hasTruth ? "external" : "none", imuCalibrated: data.imuCalibrated };
}
function task(estimator: "comp" | "kalman", evaluation: TuningEvaluation, ai = false): ComplementaryTuningTask | KalmanTuningTask {
  const baseConfig = defaultExperimentConfig();
  Object.assign(baseConfig, { durationSec: 3, seed: 41, scenario: "manual", autoCoarseAlign: false, initialAttitude: { kind: "level" } });
  delete baseConfig.steadyFromSec;
  baseConfig.estimators.comp.params.alpha = 5;
  baseConfig.estimators.kalman.enabled = true;
  const common = {
    schema: 1 as const, source: "recorded-imu" as const, evaluation, baseConfig, deferHoldout: true as const,
    ...(evaluation === "physical" ? { truthConfirmed: true as const } : evaluation === "static" ? { staticConfirmed: true as const } : {}),
    datasets: { search: ref(dataset(evaluation === "physical")) }, budget: { maxCandidates: ai ? 20 : 12 },
    minImprovementDeg: estimator === "kalman" ? 0.02 : 0,
  };
  return estimator === "comp" ? { ...common, estimator, parameters: {
    alpha: { control: { min: 0.05, max: 5, step: 0.05 }, search: { min: 0.05, max: 5 } },
  } } : { ...common, estimator, policy: structuredClone(ai ? KALMAN_AI_TUNING_POLICY : KALMAN_TUNING_POLICY), parameters: {
    gyroNoiseDps: { control: { min: 0.01, max: 2, step: 0.01 }, search: { min: 0.01, max: 2 } },
    obsNoise: { control: { min: 0.005, max: 1, step: 0.005 }, search: { min: 0.005, max: 1 } },
  } };
}
function reportOf(t: TuningTask, result: TuningDone, aiSearch?: TuningReportAiSearch): TuningReport {
  return buildTuningReport({ createdAtIso: "2026-12-05T00:00:00Z", buildId: BUILD, task: t, result,
    ...(aiSearch ? { aiSearch } : {}) });
}
type Input = Omit<Extract<TuningRequest, { type: "start" }>, "type" | "jobId" | "buildId">;
async function withWorker(body: (send: (input: Input) => Promise<TuningResponse>) => Promise<void>): Promise<void> {
  const worker = new Worker(new URL("./fixtures/tuning-worker-bootstrap.mjs", import.meta.url), { execArgv: [] });
  let jobId = 0;
  try {
    await once(worker, "message");
    const send = (input: Input): Promise<TuningResponse> => new Promise((resolve, reject) => {
      const id = ++jobId;
      const timer = setTimeout(() => finish(new Error("Worker响应超时")), 30000);
      const finish = (value: TuningResponse | Error): void => {
        clearTimeout(timer); worker.off("message", listener); worker.off("error", onError);
        if (value instanceof Error) reject(value); else resolve(value);
      };
      const onError = (error: Error): void => finish(error);
      const listener = (message: TuningResponse): void => {
        if (message.jobId === id && ["done", "error", "cancelled"].includes(message.type)) finish(message);
      };
      worker.on("message", listener); worker.on("error", onError);
      worker.postMessage({ type: "start", jobId: id, buildId: BUILD, ...input } satisfies TuningRequest);
    });
    await body(send);
  } finally { await worker.terminate(); }
}
function done(message: TuningResponse): TuningDone {
  assert.ok(message.type === "done", message.type === "error" ? message.message : message.type);
  return message.result;
}
function rejected(message: TuningResponse, pattern: RegExp): void {
  assert.ok(message.type === "error", message.type); assert.match(message.message, pattern);
}

// 短日志、非 RUN_H 网格和与 baseConfig 不同的时长，防止默默回退成仿真任务。
test("source：comp与Kalman两版可冻结日志三模式；物理确认与独立批次不能省略", () => {
  for (const estimator of ["comp", "kalman"] as const) for (const evaluation of ["physical", "static", "diagnostic"] as const) {
    for (const ai of estimator === "kalman" ? [false, true] : [true]) {
      const t = task(estimator, evaluation, ai), parsed = parseTuningTask(t);
      assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
      assert.equal(parsed.value.source, "recorded-imu"); assert.equal(parsed.value.evaluation, evaluation);
      assert.equal(parsed.value.simulation, undefined); assert.deepEqual(parsed.value.datasets, t.datasets);
      assert.equal(parsed.value.baseConfig.durationSec, 3);
      const unconfirmed = structuredClone(t);
      if (evaluation === "physical") { delete unconfirmed.truthConfirmed; assert.equal(parseTuningTask(unconfirmed).ok, false); }
      if (evaluation === "static") { delete unconfirmed.staticConfirmed; assert.equal(parseTuningTask(unconfirmed).ok, false); }
      const holdout = { ...t, datasets: { ...t.datasets!, holdout: ref(dataset(evaluation === "physical", "holdout")) } };
      assert.equal(parseTuningTask(holdout).ok, false);
      assert.equal(parseTuningTask({ ...holdout, holdoutIndependent: true }).ok, true);
    }
  }
  const t = task("kalman", "physical", true);
  assert.equal(parseTuningTask({ ...t, minImprovementDeg: 0 }).ok, false);
  assert.equal(parseTuningTask({ ...t, baseConfig: { ...t.baseConfig, steadyFromSec: 1.15 } }).ok, false);
  assert.equal(parseTuningTask({ ...t, datasets: { search: { ...t.datasets!.search, reference: "none" } } }).ok, false);
});

test("source：真实Worker运行comp/Kalman日志三模式，报告按真实窗口往返", { timeout: 60000 }, async () => {
  await withWorker(async send => {
    for (const estimator of ["comp", "kalman"] as const) for (const evaluation of ["physical", "static", "diagnostic"] as const) {
      for (const ai of estimator === "kalman" ? [false, true] : [false]) {
        const t = task(estimator, evaluation, ai), data = dataset(evaluation === "physical");
        const result = done(await send({ task: t, recorded: { search: data } }));
        const report = reportOf(t, result, ai ? ledger() : undefined);
        assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(report))), report);
        assert.equal(report.baseline[0].window.endSec, t.datasets!.search.durationSec);
        for (const record of [...result.baseline, ...result.search.flatMap(item => item.runs)]) {
          assert.deepEqual(record.run.config, applyTuningValues(canonicalizeExperimentConfig(t.baseConfig), record.values, estimator));
          assert.equal(record.seed, -1); assert.equal(record.scenario, "选参日志");
        }
        if (evaluation === "diagnostic") assert.equal(result.selection.kind, "diagnostic");
        if (estimator === "kalman") {
          const run = report.baseline[0], metric = run.metrics[0], stats = run.recordedStats!;
          assert.equal(metric.numericalHealthChecked, true); assert.equal(metric.numericalFaults, 0);
          assert.equal(metric.neesBiasCount, 0); assert.equal(metric.neesBiasMean, null);
          assert.ok(Math.abs(metric.steadyFromSec! - (stats.firstSolveSec! + (stats.durationSec - stats.firstSolveSec!) * 0.6)) < 1e-9);
          if (evaluation !== "physical") { assert.equal(metric.n, 0); assert.equal(metric.steadyRmse, null); assert.equal(metric.neesAttCount, 0); }
          const bad = (mutate: (r: TuningReport) => void): void => { const altered = structuredClone(report); mutate(altered); assert.throws(() => validateTuningReport(altered)); };
          bad(r => { r.baseline[0].recordedStats!.consumedFrames--; });
          bad(r => { r.baseline[0].recordedStats!.droppedFrames = 1; });
          bad(r => { r.baseline[0].recordedStats!.firstSolveSec = 0.5; });
          bad(r => { r.baseline[0].metrics[0].steadyFromSec! += 0.001; });
          bad(r => { r.baseline[0].metrics[0].neesBiasCount = 1; r.baseline[0].metrics[0].neesBiasMean = 0; });
          bad(r => { r.baseline[0].metrics[0].nisAccelCount = stats.substeps + 1; });
          bad(r => { r.baseline[0].metrics[0].numericalHealthChecked = false; });
          bad(r => { r.baseline[0].termination.pendingTailSec = 0.1; });
          const changed = structuredClone(result); changed.baseline[0].run.config.estimators.kalman.magEnabled = false;
          assert.throws(() => reportOf(t, changed, ai ? ledger() : undefined), /冻结/);
        }
        const swapped = { ...data, id: "wrong-source" };
        rejected(await send({ task: { ...t, baseConfig: { ...t.baseConfig, seed: t.baseConfig.seed + 1 } }, recorded: { search: swapped } }), /指纹/);
      }
    }
  });
});

test("source：comp复用累计证据，2轮各4候选达到8/20，拒绝无账本和重复轮次", { timeout: 60000 }, async () => {
  await withWorker(async send => {
    const t = task("comp", "diagnostic", true), recorded = { search: dataset(false) };
    let result = done(await send({ task: { ...t, budget: { maxCandidates: 12 } }, recorded }));
    assert.equal(result.search.length, 12);
    const seen = new Set([candidateKey({ alpha: 5 }), ...result.search.map(item => candidateKey(item.candidate.effective))]);
    const proposals = Array.from({ length: 100 }, (_, i) => ({ alpha: Number(((i + 1) * 0.05).toFixed(2)) }))
      .filter(value => !seen.has(candidateKey(value))).slice(0, 8);
    rejected(await send({ task: t, candidates: proposals.slice(0, 4), recorded }), /选参证据/);
    const grid = structuredClone(result);
    const ai = ledger();
    let firstEvidence: TuningReport | undefined;
    for (let index = 1; index <= 2; index++) {
      ai.requestsUsed = index;
      const evidence = reportOf(t, result, ai);
      firstEvidence ??= evidence;
      if (index === 2) {
        // 提高请求轮号不能隐藏上一轮已完成的候选，再把老候选当作新候选复算。
        const rolledBack = reportOf(t, grid, { ...ledger(), requestsUsed: 2 });
        rejected(await send({ task: t, candidates: proposals.slice(0, 4), searchEvidence: rolledBack, recorded }), /累计|回滚/);
        rejected(await send({ task: t, candidates: proposals.slice(0, 4), searchEvidence: evidence, recorded }), /已完成|重复/);
        rejected(await send({ task: t, candidates: [proposals[0], proposals[4]], searchEvidence: evidence, recorded }), /已完成|重复/);
        const changed = structuredClone(evidence);
        changed.search[12].runs[0].recordedStats!.behavior.driftRmsDeg += 0.01;
        assert.doesNotThrow(() => validateTuningReport(changed));
        rejected(await send({ task: t, candidates: proposals.slice(4), searchEvidence: changed, recorded }), /累计|改写/);
        const relabeled = structuredClone(evidence);
        relabeled.aiSearch!.rounds[0].index = 2;
        rejected(await send({ task: t, candidates: proposals.slice(4), searchEvidence: relabeled, recorded }), /轮次|账本/);
      }
      const batch = proposals.slice((index - 1) * 4, index * 4);
      const computed = done(await send({ task: { ...t, budget: { maxCandidates: 4 } }, candidates: batch, searchEvidence: evidence, recorded }));
      assert.equal(computed.search.length, 4);
      ai.candidatesUsed += 4;
      ai.rounds.push({ index, candidateCount: 4, model: "fixture", best: computed.locked, meanDeltaDeg: computed.selection.deltaMeanDeg });
      result = { ...result, search: [...result.search, ...computed.search] };
      assert.equal(reportOf(t, result, ai).search.length, 12 + index * 4);
    }
    const report = reportOf(t, result, ai);
    assert.equal(report.aiSearch!.candidatesUsed, 8); assert.equal(report.search.length, 20);
    assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(report))), report);
    rejected(await send({ task: t, candidates: [proposals[0]], searchEvidence: firstEvidence, recorded }), /轮次已完成/);
    rejected(await send({ task: t, candidates: [proposals[0]], searchEvidence: report, recorded }), /预算|轮次/);
    const bad = structuredClone(report); delete bad.aiSearch;
    assert.throws(() => validateTuningReport(bad), /账本/);
    const falseDelta = structuredClone(report); falseDelta.aiSearch!.rounds[0].meanDeltaDeg = -99;
    assert.throws(() => validateTuningReport(falseDelta), /本轮实测/);
  });
});

test("source：Kalman日志v2复用AI追加及独立留出证据，搜索标签不污染冻结配置", { timeout: 60000 }, async () => {
  await withWorker(async send => {
    const t = task("kalman", "physical", true), recorded = { search: dataset(true) };
    const grid = done(await send({ task: { ...t, budget: { maxCandidates: 12 } }, recorded }));
    const ai = { ...ledger(), requestsUsed: 1 };
    const evidence = reportOf(t, grid, ai);
    const values = { gyroNoiseDps: 0.03, obsNoise: 0.025 };
    const computed = done(await send({ task: { ...t, budget: { maxCandidates: 4 } }, candidates: [values], searchEvidence: evidence, recorded }));
    const result = { ...grid, search: [...grid.search, ...computed.search] };
    const scored = (items: TuningDone["search"]) => selectLockedCandidate(items.map(item => ({ values: item.candidate.effective,
      pairs: item.runs.map((record, i) => ({ scenario: record.scenario, seed: record.seed, baseline: result.baseline[i].run, candidate: record.run })) })),
      t.minImprovementDeg, t.maxErrorDeg, t.evaluation, t.estimator);
    result.selection = scored(result.search); result.locked = result.selection.candidate;
    assert.ok(result.locked, result.selection.reason);
    const round = scored(result.search.slice(-1));
    ai.candidatesUsed = 1; ai.rounds.push({ index: 1, candidateCount: 1, model: "fixture", best: round.candidate, meanDeltaDeg: round.deltaMeanDeg });
    const lockedEvidence = reportOf(t, result, ai);
    const { deferHoldout: _defer, ...withoutDefer } = t;
    const holdout = dataset(true, "holdout");
    const verifyTask = { ...withoutDefer, holdoutIndependent: true as const, datasets: { ...t.datasets!, holdout: ref(holdout) } };
    const verified = done(await send({ task: verifyTask, verifyCandidate: result.locked, verifyEvidence: lockedEvidence, recorded: { ...recorded, holdout } }));
    assert.equal(verified.baseline.length, 0); assert.equal(verified.search.length, 0); assert.equal(verified.holdout.length, 2);
    const completed = reportOf(verifyTask, { ...result, holdout: verified.holdout, acceptance: verified.acceptance, mode: verified.mode }, ai);
    assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(completed))), completed);
    assert.equal(completed.holdout[0].window.endSec, ref(holdout).durationSec);
    rejected(await send({ task: t, candidates: [values], searchEvidence: lockedEvidence, recorded }), /留出后/);
  });
});
