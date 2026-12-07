import assert from "node:assert/strict";
import test from "node:test";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { runExperiment } from "../src/core/runner";
import { buildTuningReport, serializeTuningReport, TUNING_REPORT_KIND, validateTuningReport, type TuningReport } from "../src/core/tuning-report";
import { TUNING_SCHEMA, type MadgwickTuningTask, type MahonyTuningTask, type TuningDatasetRef } from "../src/core/tuning-spec";
import type { TuningDone, TuningRunRecord } from "../src/core/tuning-protocol";
import { runRecordedExperiment, type RecordedDataset, type RecordedRunResult } from "../src/core/tuning-recorded";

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
const base = { kp: 1, ki: 0.05 };
const best = { kp: 1.5, ki: 0.1 };
const run = (values: typeof base, seed: number, origin: TuningRunRecord["origin"], steadyRmse: number): TuningRunRecord => {
  const config = structuredClone(task.baseConfig);
  config.seed = seed;
  config.scenario = "hover";
  config.estimators.mahony.params = values;
  const out = runExperiment(config);
  // 固定造分，用于证明报告校验选参规则，不测试估计器。
  out.metrics.find(metric => metric.id === "mahony")!.steadyRmse = steadyRmse;
  return { origin, values, scenario: "hover", seed, run: out };
};
const baseline = run(base, 1, "baseline", 4);
const candidate = run(best, 1, "search", 3.5);
const result: TuningDone = {
  buildId: "build-test", evaluation: "physical",
  baseline: [baseline],
  search: [{ candidate: { proposed: best, effective: best, origin: "ai" }, runs: [candidate] }],
  locked: best, selection: { kind: "locked", candidate: best, deltaMeanDeg: -0.5, reason: "锁定选参最优" },
  holdout: [run(base, 2, "holdout", 4), run(best, 2, "holdout", 3.25)],
  acceptance: { kind: "locked", candidate: null, deltaMeanDeg: -0.75, reason: "留出通过" },
  mode: "validated",
};
const reportOf = (overrides?: Partial<Parameters<typeof buildTuningReport>[0]>): TuningReport =>
  buildTuningReport({ createdAtIso: "2026-11-30T00:00:00.000Z", buildId: "build-test", task, result, ...overrides });

test("报告：正常 stage2 单候选及留出往返，只含指标不含原始日志/最终四元数", () => {
  const parsed = validateTuningReport(JSON.parse(serializeTuningReport(reportOf())));
  assert.equal(parsed.kind, TUNING_REPORT_KIND);
  assert.equal(parsed.restore, "read-only");
  assert.equal(parsed.aiSearch, undefined);
  assert.deepEqual(parsed.selection, result.selection);
  assert.deepEqual(parsed.acceptance, result.acceptance);
  assert.deepEqual(parsed.baseline[0].metrics, JSON.parse(JSON.stringify(baseline.run.metrics)));
  assert.equal("finalQuats" in parsed.baseline[0], false);
  assert.equal("frames" in parsed, false);
  assert.equal("config" in parsed.baseline[0], false);
});

const madgTask: MadgwickTuningTask = {
  ...task, estimator: "madg",
  parameters: { beta: { control: { min: 0.01, max: 1, step: 0.01 }, search: { min: 0.01, max: 1 } } },
};
const madgBest = { beta: 0.2 };
const madgResult = (): TuningDone => {
  const mix = (item: TuningRunRecord, beta: number, rmse: number, mahonyRmse: number): TuningRunRecord => {
    const out = structuredClone(item.run);
    out.config.estimators.madg.params.beta = beta;
    out.config.estimators.mahony.params = structuredClone(madgTask.baseConfig.estimators.mahony.params);
    out.metrics.find(metric => metric.id === "madg")!.steadyRmse = rmse;
    out.metrics.find(metric => metric.id === "mahony")!.steadyRmse = mahonyRmse;
    return { ...item, values: { beta }, run: out };
  };
  return {
    ...result,
    baseline: [mix(baseline, 0.1, 4, 1)],
    search: [{ candidate: { proposed: { beta: 0.204 }, effective: madgBest, origin: "ai" }, runs: [mix(candidate, 0.2, 3.5, 8)] }],
    locked: madgBest, selection: { ...result.selection, candidate: madgBest },
    holdout: [mix(result.holdout[0], 0.1, 4, 1), mix(result.holdout[1], 0.2, 3.25, 8)],
  };
};

test("报告：Madgwick schema 1 以 beta 配对，只复算 Madgwick 选参与留出", () => {
  const aiSearch = {
    requestsUsed: 1, requestLimit: 2, candidatesUsed: 1, candidateLimit: 8,
    rounds: [{ index: 1, candidateCount: 1, model: "fake", best: madgBest, meanDeltaDeg: -0.5 }],
  };
  const report = JSON.parse(serializeTuningReport(reportOf({ task: madgTask, result: madgResult(), aiSearch }))) as TuningReport;
  const valid = validateTuningReport(report);
  assert.equal(valid.schema, 1);
  assert.equal(valid.task.estimator, "madg");
  assert.deepEqual(valid.baseline[0].values, { beta: 0.1 });
  assert.deepEqual(valid.locked, madgBest);
  assert.deepEqual(valid.aiSearch, aiSearch);
  assert.equal(valid.selection.deltaMeanDeg, -0.5);
  assert.equal(valid.acceptance?.deltaMeanDeg, -0.75);

  const bad = (change: (value: TuningReport) => void, message: RegExp) => {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => validateTuningReport(copy), message);
  };
  bad(value => { value.baseline[0].values = base; }, /baseline.*配对/);
  bad(value => { value.search[0].candidate.proposed = best; }, /候选非法/);
  bad(value => { value.search[0].candidate.effective = { beta: 0.21 }; }, /候选非法/);
  bad(value => { value.aiSearch!.rounds[0].best = best; }, /多轮记录/);
  bad(value => { value.search[0].runs[0].metrics = value.search[0].runs[0].metrics.filter(metric => metric.id === "mahony"); }, /search.*配对/);
  bad(value => { value.baseline[0].metrics.push(value.baseline[0].metrics.find(metric => metric.id === "madg")!); }, /baseline.*配对/);
  bad(value => { value.selection = { kind: "keep-baseline", candidate: null, deltaMeanDeg: 7, reason: "使用了 Mahony 指标" }; }, /结论/);
  bad(value => { value.holdout[1].metrics.find(metric => metric.id === "madg")!.steadyRmse = 8; }, /验收不符/);
});

test("报告：Mahony/Madgwick 拒绝运行身份与冻结配置串用", () => {
  for (const estimator of ["mahony", "madg"] as const) {
    const frozen = estimator === "mahony" ? task : madgTask;
    const completed = estimator === "mahony" ? result : madgResult();
    const make = (value: TuningDone) => reportOf({ task: frozen, result: value });
    assert.throws(() => make({ ...completed, buildId: "other-build" }), /运行身份/);
    assert.throws(() => make({ ...completed, evaluation: "diagnostic" }), /运行身份/);
    for (const phase of ["baseline", "search", "holdout"] as const) {
      for (const other of [false, true]) {
        const changed = structuredClone(completed);
        const record = phase === "search" ? changed.search[0].runs[0] : changed[phase][0];
        const params = record.run.config.estimators[other ? "comp" : estimator].params;
        const key = other ? "alpha" : estimator === "mahony" ? "kp" : "beta";
        params[key] += 0.05;
        assert.throws(() => make(changed), /运行配置违反冻结任务/);
      }
    }
  }
});

test("报告：Mahony/Madgwick AI 轮次必须与本轮实测和追加顺序一致", () => {
  for (const estimator of ["mahony", "madg"] as const) {
    const frozen = estimator === "mahony" ? task : madgTask;
    const completed = estimator === "mahony" ? result : madgResult();
    const values = completed.search[0].candidate.effective;
    const aiSearch = { requestsUsed: 1, requestLimit: 2, candidatesUsed: 1, candidateLimit: 8,
      rounds: [{ index: 1, candidateCount: 1, model: "fake", best: values, meanDeltaDeg: -0.5 }] };
    const valid = reportOf({ task: frozen, result: completed, aiSearch });
    for (const patch of [{ meanDeltaDeg: 100 }, { best: null }, { meanDeltaDeg: null }]) {
      const changed = structuredClone(valid);
      Object.assign(changed.aiSearch!.rounds[0], patch);
      assert.throws(() => validateTuningReport(changed), /本轮实测评分/);
    }
    const changed = structuredClone(valid);
    changed.task.budget.maxCandidates = 2;
    const grid = structuredClone(changed.search[0]);
    const next = estimator === "mahony" ? { kp: 2, ki: 0.1 } : { beta: 0.3 };
    grid.candidate = { proposed: next, effective: next, origin: "grid" };
    for (const record of grid.runs) record.values = next;
    changed.search.push(grid);
    assert.throws(() => validateTuningReport(changed), /AI 候选必须按轮次追加/);
  }
});

test("报告：累计网格 + 2×4 AI 可达 20，选参赢家不因验收而更换", () => {
  const search = Array.from({ length: 20 }, (_, index): TuningDone["search"][number] => {
    const effective = { kp: Number((1.5 + index * 0.05).toFixed(2)), ki: 0.1 };
    return {
      candidate: { proposed: effective, effective, origin: index < 12 ? "grid" : "ai" },
      runs: [run(effective, 1, "search", 3.5 + index * 0.02)],
    };
  });
  const aiSearch = {
    requestsUsed: 2, requestLimit: 2, candidatesUsed: 8, candidateLimit: 8,
    rounds: [1, 2].map(index => ({
      index, candidateCount: 4, model: "fake", best: search[8 + index * 4].candidate.effective,
      meanDeltaDeg: search[8 + index * 4].runs[0].run.metrics.find(metric => metric.id === "mahony")!.steadyRmse - 4,
    })),
  };
  const input = { task: { ...task, budget: { maxCandidates: 20 } }, result: { ...result, search }, aiSearch };
  const report = validateTuningReport(JSON.parse(serializeTuningReport(reportOf(input))));
  assert.equal(report.search.length, 20);
  assert.deepEqual(report.locked, best);
  assert.deepEqual(report.aiSearch, aiSearch);
  assert.throws(() => reportOf({ ...input, task }), /预算/);
  const wrong = search[1].candidate.effective;
  assert.throws(() => reportOf({ ...input, result: { ...input.result, locked: wrong, selection: { ...result.selection, candidate: wrong } } }), /结论/);
  assert.throws(() => validateTuningReport({ ...report, search: [...report.search.slice(0, 19), report.search[0]] }), /候选非法/);
  assert.throws(() => reportOf({ result, aiSearch: { ...aiSearch, requestsUsed: 3 } }), /多轮状态非法/);
  const changed = (rounds: typeof aiSearch.rounds) => validateTuningReport({ ...report, aiSearch: { ...aiSearch, rounds } });
  assert.throws(() => changed([{ ...aiSearch.rounds[0], index: 2 }, aiSearch.rounds[1]]), /多轮记录/);
  assert.throws(() => changed([{ ...aiSearch.rounds[0], candidateCount: 5 }, aiSearch.rounds[1]]), /多轮记录/);
  assert.throws(() => changed(aiSearch.rounds.slice(0, 1)), /多轮候选计数/);
  assert.throws(() => changed([{ ...aiSearch.rounds[0], best }, aiSearch.rounds[1]]), /多轮记录/, "网格最优不能冒充本轮 AI 结果");
});

test("报告：失败请求可跳号，零有效候选也可以结束", () => {
  const aiSearch = {
    requestsUsed: 2, requestLimit: 2, candidatesUsed: 1, candidateLimit: 8,
    rounds: [{ index: 2, candidateCount: 1, model: "fake", best, meanDeltaDeg: -0.5 }],
  };
  assert.deepEqual(reportOf({ aiSearch }).aiSearch, aiSearch);
  assert.throws(() => reportOf({ aiSearch: { ...aiSearch, requestsUsed: 1 } }), /多轮记录/);
  assert.throws(() => reportOf({ aiSearch: { ...aiSearch, candidatesUsed: 2 } }), /多轮状态/);
  const grid = { ...result.search[0], candidate: { ...result.search[0].candidate, origin: "grid" as const } };
  const empty = { ...aiSearch, candidatesUsed: 0, rounds: [{ ...aiSearch.rounds[0], candidateCount: 0, best: null, meanDeltaDeg: null }] };
  assert.deepEqual(reportOf({ result: { ...result, search: [grid] }, aiSearch: empty }).aiSearch, empty);
});

test("报告：拒绝伪造锁定、留出重复/串集/换候选及虚报通过", () => {
  const report = reportOf();
  assert.throws(() => validateTuningReport({ ...report, locked: base }), /结论/);
  assert.throws(() => validateTuningReport({ ...report, search: [] }), /结论/);
  assert.throws(() => validateTuningReport({ ...report, search: [{ ...report.search[0], runs: [] }] }), /search.*配对/);
  assert.throws(() => validateTuningReport({ ...report, mode: "exploratory" }), /仅探索/);
  assert.throws(() => validateTuningReport({ ...report, holdout: report.holdout.slice(0, 1) }), /留出/);
  assert.throws(() => validateTuningReport({ ...report, task: { ...task, deferHoldout: true } }), /留出/);
  for (const bad of [report.holdout[0], { ...report.holdout[1], seed: 1 }, { ...report.holdout[1], values: { kp: 2, ki: 0.1 } }]) {
    assert.throws(() => validateTuningReport({ ...report, holdout: [report.holdout[0], bad] }), /holdout.*配对/);
  }
  const bad = structuredClone(report);
  bad.holdout[1].metrics.find(metric => metric.id === "mahony")!.steadyRmse = 4.5;
  assert.throws(() => validateTuningReport(bad), /验收不符/);
  assert.throws(() => validateTuningReport({ ...report, acceptance: { ...report.acceptance, candidate: best } }), /验收不符/);
  bad.acceptance = { kind: "keep-baseline", candidate: null, deltaMeanDeg: 0.5, reason: "留出未通过" };
  assert.equal(validateTuningReport(bad).mode, "validated", "已完成验收不等于通过");
});

test("报告：复盘扩展保留假设、零候选轮次与成功应用时间，旧报告不补造", () => {
  const aiSearch = { requestsUsed: 2, requestLimit: 2, candidatesUsed: 1, candidateLimit: 8,
    rounds: [{ index: 2, candidateCount: 1, model: "second-model", best, meanDeltaDeg: -0.5 }] };
  const review = { schema: 1 as const, ai: [
    { index: 1, model: "first-model", hypotheses: ["<img src=x onerror=alert(1)>"] },
    { index: 2, model: "second-model", hypotheses: ["待验证假设"] },
  ], appliedAtIso: "2026-11-29T23:59:00.000Z" };
  const report = reportOf({ aiSearch, review });
  assert.deepEqual(validateTuningReport(JSON.parse(serializeTuningReport(report))).review, review);
  assert.equal(reportOf().review, undefined, "旧报告没有应用记录");
  assert.equal(reportOf({ review: { schema: 1, ai: [], appliedAtIso: null } }).review?.appliedAtIso, null);
  review.ai[1].hypotheses[0] = "外部修改";
  assert.equal(report.review!.ai[1].hypotheses[0], "待验证假设", "报告保存独立快照");
});

test("报告：拒绝非法复盘字段、假设轮次与未经留出验收的应用声明", () => {
  const aiSearch = { requestsUsed: 1, requestLimit: 2, candidatesUsed: 1, candidateLimit: 8,
    rounds: [{ index: 1, candidateCount: 1, model: "model", best, meanDeltaDeg: -0.5 }] };
  const review = { schema: 1 as const, ai: [{ index: 1, model: "model", hypotheses: ["假设"] }], appliedAtIso: null };
  const report = reportOf({ aiSearch, review });
  const bad = (value: unknown) => assert.throws(() => validateTuningReport({ ...report, review: value }), /复盘|应用记录/);
  for (const value of [null, [], {}, { ...review, schema: 2 }, { ...review, extra: true }, { ...review, ai: null },
    { ...review, ai: [null] }, { ...review, ai: [{ ...review.ai[0], index: 0 }] },
    { ...review, ai: [{ ...review.ai[0], index: 2 }] }, { ...review, ai: [review.ai[0], review.ai[0]] },
    { ...review, ai: [{ ...review.ai[0], model: "other" }] },
    { ...review, ai: [{ ...review.ai[0], hypotheses: [false] }] },
    { ...review, ai: [{ ...review.ai[0], hypotheses: ["x".repeat(501)] }] },
    { ...review, ai: [{ ...review.ai[0], hypotheses: Array(13).fill("x") }] },
    { ...review, appliedAtIso: "invalid" }, { ...review, appliedAtIso: "2026-12-01T00:00:00Z" }]) bad(value);
  const exploratory = { ...result, holdout: [], acceptance: null, mode: "exploratory" as const };
  assert.throws(() => reportOf({ result: exploratory, aiSearch,
    review: { ...review, appliedAtIso: "2026-11-29T00:00:00Z" } }), /应用记录/);
  assert.throws(() => reportOf({ review }), /复盘/, "没有请求账本不得声称存在模型分析");
});

const logFrames = (hasTruth: boolean): RecordedDataset["frames"] => Array.from({ length: 21 }, (_, index) => ({
  tMs: index * 50, gyroDps: [0, 0, 0], accelMs2: [0, 0, 9.80665], magUt: [30, 0, 40],
  hasMag: true, gyroValid: true, accelValid: true, ...(hasTruth ? { qTrue: { w: 1, x: 0, y: 0, z: 0 } } : {}),
}));

test("报告：实录确认往返保留，旧实录物理报告不冒充验收", async () => {
  const frames = logFrames(true);
  const ref = (role: TuningDatasetRef["role"], sha: string): TuningDatasetRef => ({
    id: role, sha256: sha.repeat(64), role, frameCount: frames.length, durationSec: 1,
    reference: "external", imuCalibrated: false,
  });
  const { simulation: _sim, ...common } = task;
  const recorded: MahonyTuningTask = { ...common, source: "recorded-imu", truthConfirmed: true, holdoutIndependent: true,
    datasets: { search: ref("search", "a"), holdout: ref("holdout", "b") } };
  const recordedRun = await runRecordedExperiment(task.baseConfig, {
    id: "search", sha256: "a".repeat(64), role: "search", frames,
    parseComplete: true, imuCalibrated: false, hasTruth: true, rejectedRows: 0,
  });
  const log = (item: TuningRunRecord, holdout = false): TuningRunRecord => {
    const out = structuredClone(recordedRun);
    out.config.estimators.mahony.params = { kp: item.values.kp!, ki: item.values.ki! };
    out.metrics[0].steadyRmse = item.run.metrics.find(metric => metric.id === "mahony")!.steadyRmse;
    return { ...item, run: out, scenario: holdout ? "留出日志" : "选参日志", seed: -1 };
  };
  const current = { ...result, baseline: [log(baseline)], search: [{ ...result.search[0], runs: [log(candidate)] }],
    holdout: result.holdout.map(item => log(item, true)) };
  const parsed = validateTuningReport(JSON.parse(serializeTuningReport(reportOf({ task: recorded, result: current }))));
  assert.equal(parsed.task.holdoutIndependent, true);
  assert.equal(parsed.task.truthConfirmed, true);
  const legacy = structuredClone(parsed);
  for (const item of [...legacy.baseline, ...legacy.search[0].runs, ...legacy.holdout]) delete item.recordedStats!.estimator;
  assert.deepEqual(validateTuningReport(legacy).acceptance, parsed.acceptance, "无算法标记的 schema 1 实录仍是 Mahony");
  delete legacy.task.truthConfirmed;
  assert.throws(() => validateTuningReport(legacy), /独立参考、坐标与时钟/);
  assert.throws(() => reportOf({ task: legacy.task, result: current }), /独立参考、坐标与时钟/);
  const incomplete = structuredClone(current);
  (incomplete.holdout[1].run as RecordedRunResult).recordedStats.consumedFrames--;
  assert.throws(() => reportOf({ task: recorded, result: incomplete }), /holdout.*配对/);
});

test("报告：Madgwick 实录支持外部参考与静止复算，不接收另一算法的统计", async () => {
  const { simulation: _sim, ...common } = madgTask;
  for (const hasTruth of [true, false]) {
    const evaluation = hasTruth ? "physical" : "static";
    const upload: RecordedDataset = {
      id: "search", sha256: "a".repeat(64), role: "search", frames: logFrames(hasTruth),
      parseComplete: true, imuCalibrated: false, hasTruth, rejectedRows: 0,
    };
    const recorded: MadgwickTuningTask = {
      ...common, source: "recorded-imu", evaluation,
      ...(hasTruth ? { truthConfirmed: true } : { staticConfirmed: true }),
      datasets: { search: {
        id: upload.id, sha256: upload.sha256, role: "search", frameCount: upload.frames.length, durationSec: 1,
        reference: hasTruth ? "external" : "none", imuCalibrated: false,
      } },
    };
    const runLog = async (beta: number, rmse: number, origin: TuningRunRecord["origin"]): Promise<TuningRunRecord> => {
      const config = structuredClone(recorded.baseConfig);
      config.estimators.madg.params.beta = beta;
      const measured = await runRecordedExperiment(config, upload, {}, "madg");
      assert.deepEqual(measured.metrics.map(metric => metric.id), hasTruth ? ["madg"] : []);
      if (hasTruth) measured.metrics[0].steadyRmse = rmse;
      else measured.recordedStats.behavior.driftRmsDeg = rmse;
      return { origin, values: { beta }, scenario: "选参日志", seed: -1, run: measured };
    };
    const input = madgResult();
    const report = reportOf({ task: recorded, result: {
      ...input, evaluation, mode: "exploratory", holdout: [], acceptance: null,
      baseline: [await runLog(0.1, 4, "baseline")],
      search: [{ ...input.search[0], runs: [await runLog(0.2, 3.5, "search")] }],
    } });
    const ok = validateTuningReport(JSON.parse(serializeTuningReport(report)));
    assert.equal(ok.baseline[0].recordedStats?.estimator, "madg");
    assert.equal(ok.selection.deltaMeanDeg, -0.5);
    const fake = structuredClone(report);
    const stats = fake.baseline[0].recordedStats!;
    delete stats.estimator;
    assert.throws(() => validateTuningReport(fake), /baseline.*配对/);
    stats.estimator = "mahony";
    assert.throws(() => validateTuningReport(fake), /baseline.*配对/);
    stats.estimator = "madg";
    fake.baseline[0].metrics = baseline.run.metrics.filter(metric => metric.id === "mahony").map(metric => JSON.parse(JSON.stringify(metric)));
    assert.throws(() => validateTuningReport(fake), /baseline.*配对/);
  }
});

test("报告：拒绝非有限数值、循环引用、错误任务与坏头部", () => {
  const report = reportOf();
  assert.throws(() => validateTuningReport({ ...report, schema: 2 }), /schema/);
  assert.throws(() => validateTuningReport({ ...report, createdAtIso: "bad" }), /生成时间/);
  const bad = structuredClone(report);
  bad.baseline[0].metrics[0].rmse = NaN;
  assert.throws(() => validateTuningReport(bad), /有限/);
  const cycle = structuredClone(report) as TuningReport & { self?: unknown };
  cycle.self = cycle;
  assert.throws(() => validateTuningReport(cycle), /循环/);
  assert.throws(() => validateTuningReport({ ...report, task: { ...task, source: "recorded-imu" } }), /任务非法/);
  assert.throws(() => validateTuningReport({ ...report, buildId: "" }), /构建身份/);
  assert.throws(() => validateTuningReport({ ...report, selection: { kind: "best" } }), /结论/);
  assert.throws(() => validateTuningReport({ ...report, mode: "done" }), /模式/);
});
