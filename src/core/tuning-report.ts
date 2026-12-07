/** 调参只读报告：不含原始 IMU/密钥；导入不得恢复配置或触发运行。 */
import type { HeadlessRunResult, RunTermination } from "./runner";
import { RUN_H } from "./run-constants";
import type { TuningDone, TuningRunRecord } from "./tuning-protocol";
import type { RecordedRunStats } from "./tuning-recorded";
import { evaluateHoldout, sameTuningValues, selectLockedCandidate, type TuningPair } from "./tuning-score";
import { generateGrid } from "./tuning-search";
import { acceptCandidate, applyTuningValues, candidateKey, effectiveBaselineValues, KALMAN_AI_TUNING_POLICY, KALMAN_TUNING_POLICY, parseTuningTask, simulationSeedDependent, tuningRunConfigMatches, type TuningDatasetRef, type TuningEstimator, type TuningTask, type TuningValues } from "./tuning-spec";

export const TUNING_REPORT_SCHEMA = 1;
export const TUNING_REPORT_KIND = "quaternion-attitude-demo/tuning-report";
export const TUNING_REPORT_RESTORE = "read-only";

export interface TuningReportRun {
  origin: TuningRunRecord["origin"];
  values: TuningValues;
  scenario: string;
  seed: number;
  metrics: HeadlessRunResult["metrics"];
  window: HeadlessRunResult["window"];
  termination: RunTermination;
  recordedStats?: RecordedRunStats;
}
export interface TuningReportAiRound {
  index: number;
  candidateCount: number;
  model: string | null;
  best: TuningValues | null;
  meanDeltaDeg: number | null;
}
export interface TuningReportAiSearch {
  requestsUsed: number;
  requestLimit: number;
  candidatesUsed: number;
  candidateLimit: number;
  rounds: TuningReportAiRound[];
}
export interface TuningReportReview {
  schema: 1;
  ai: { index: number; model: string; hypotheses: string[] }[];
  /** null 表示截至导出未成功应用；整个扩展缺失表示旧报告未记录。 */
  appliedAtIso: string | null;
}
export interface TuningReport {
  schema: typeof TUNING_REPORT_SCHEMA;
  kind: typeof TUNING_REPORT_KIND;
  restore: typeof TUNING_REPORT_RESTORE;
  createdAtIso: string;
  buildId: string;
  task: TuningTask;
  baseline: TuningReportRun[];
  search: { candidate: TuningDone["search"][number]["candidate"]; runs: TuningReportRun[] }[];
  locked: TuningValues | null;
  selection: TuningDone["selection"];
  holdout: TuningReportRun[];
  acceptance: TuningDone["acceptance"];
  mode: TuningDone["mode"];
  aiSearch?: TuningReportAiSearch;
  review?: TuningReportReview;
  notes: string[];
}

const NOTES = [
  "本报告只读：导入不会应用参数、不会触发复算，也不包含原始 IMU 数据或 API 密钥。",
  "导入 CSV 只能证明解析/解算完整，不能证明采集层完整；老文件一律标采集完整性未知。",
  "指标只覆盖报告记录的选参/留出数据；无真值或仅探索时不得解释为物理精度提升。",
  "AI 建议（若存在）只是待验证假设，必须与本地实测指标分栏；任何 AI 声称的改善都不能替代本报告指标。",
] as const;

function finiteTree(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} 含非有限数值`);
    return;
  }
  if (typeof value !== "object") throw new Error(`${path} 含不可序列化类型`);
  if (seen.has(value)) throw new Error(`${path} 存在循环引用`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) finiteTree(item, `${path}[${index}]`, seen);
    }
    else for (const [key, item] of Object.entries(value)) finiteTree(item, `${path}.${key}`, seen);
  } finally {
    seen.delete(value);
  }
}
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const compactRun = (run: TuningRunRecord): TuningReportRun => ({
  origin: run.origin, values: { ...run.values }, scenario: run.scenario, seed: run.seed,
  metrics: copy(run.run.metrics), window: copy(run.run.window), termination: copy(run.run.termination),
  ...((run.run as HeadlessRunResult & { recordedStats?: RecordedRunStats }).recordedStats
    ? { recordedStats: copy((run.run as HeadlessRunResult & { recordedStats: RecordedRunStats }).recordedStats) }
    : {}),
});
const iso = (value: string): boolean => value.length > 0 && Number.isFinite(Date.parse(value));

export function buildTuningReport(input: {
  createdAtIso: string;
  buildId: string;
  task: TuningTask;
  result: TuningDone;
  aiSearch?: TuningReportAiSearch;
  review?: TuningReportReview;
}): TuningReport {
  const parsed = parseTuningTask(input.task);
  if (!parsed.ok) throw new Error(`报告任务非法：${parsed.error}`);
  if (input.result.buildId !== input.buildId || input.result.evaluation !== input.task.evaluation) throw new Error("报告运行身份不符");
  for (const record of [...input.result.baseline, ...input.result.search.flatMap(item => item.runs), ...input.result.holdout]) {
    const expected = applyTuningValues(parsed.value.baseConfig, record.values, input.task.estimator);
    if (!tuningRunConfigMatches(expected, input.task.source, record)) throw new Error("报告运行配置违反冻结任务");
  }
  return copy(validateTuningReport({
    schema: TUNING_REPORT_SCHEMA, kind: TUNING_REPORT_KIND, restore: TUNING_REPORT_RESTORE,
    createdAtIso: input.createdAtIso, buildId: input.buildId, task: input.task,
    baseline: input.result.baseline.map(compactRun),
    search: input.result.search.map(item => ({ candidate: item.candidate, runs: item.runs.map(compactRun) })),
    locked: input.result.locked, selection: input.result.selection,
    holdout: input.result.holdout.map(compactRun), acceptance: input.result.acceptance,
    mode: input.result.mode,
    ...(input.aiSearch !== undefined ? { aiSearch: input.aiSearch } : {}),
    ...(input.review !== undefined ? { review: input.review } : {}),
    notes: [...NOTES],
  }));
}

type RunCase = Pick<TuningReportRun, "scenario" | "seed">;
const caseKey = ({ scenario, seed }: RunCase): string => `${scenario}/${seed}`;
const close = (actual: number | undefined, expected: number): boolean =>
  typeof actual === "number" && Math.abs(actual - expected) < 1e-6;
const sameValues = (actual: TuningValues | null | undefined, expected: TuningValues | null): boolean =>
  expected === null ? actual === null : !!actual && typeof actual === "object" && !Array.isArray(actual) && sameTuningValues(expected, actual);
const angleOrNull = (value: unknown): boolean => value === null || (typeof value === "number" && value >= 0);

function reportCases(task: TuningTask, phase: "search" | "holdout"): RunCase[] {
  if (!task.simulation) return task.datasets?.[phase] ? [{ scenario: phase === "search" ? "选参日志" : "留出日志", seed: -1 }] : [];
  const dependent = simulationSeedDependent(task.baseConfig);
  const { scenarios, searchSeeds, holdoutSeeds } = task.simulation;
  const seeds = phase === "holdout" ? (dependent ? holdoutSeeds : []) : (dependent ? searchSeeds : searchSeeds.slice(0, 1));
  return scenarios.flatMap(scenario => seeds.map(seed => ({ scenario, seed })));
}

/** 紧凑报告只保留评分所需的运行字段，不补造 config 或轨迹。 */
function matchRuns(runs: TuningReportRun[], cases: RunCase[], values: TuningValues, origin: TuningReportRun["origin"],
  durationSec: number, estimator: TuningEstimator, ref?: TuningDatasetRef, config?: TuningTask["baseConfig"]): HeadlessRunResult[] {
  const error = (): never => { throw new Error(`报告 ${origin} 运行无法配对`); };
  const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (runs.length !== cases.length) error();
  const expected = new Set(cases.map(caseKey));
  const matched = new Map<string, HeadlessRunResult>();
  for (const run of runs) {
    if (!run || run.origin !== origin || !sameValues(run.values, values) || typeof run.scenario !== "string" ||
        !Number.isSafeInteger(run.seed) || !Array.isArray(run.metrics) || run.termination?.reason !== "completed" ||
        run.window?.startSec !== 0 || !close(run.window.endSec, durationSec) || !close(run.termination.requestedEndSec, durationSec) ||
        !close(run.termination.endSec, durationSec) || run.termination.pendingTailSec !== 0) error();
    const key = caseKey(run);
    if (!expected.delete(key)) error();
    const stats = run.recordedStats;
    if (ref) {
      if (!stats || stats.reference !== ref.reference || (stats.estimator === undefined ? "mahony" : stats.estimator) !== estimator ||
          stats.frames !== ref.frameCount || stats.consumedFrames !== ref.frameCount || stats.droppedFrames !== 0 ||
          !integer(stats.substeps) || stats.substeps < 1 || !integer(stats.alignmentCount) || !integer(stats.rejectedRows) ||
          !nonnegative(stats.maxSubstepSec) || stats.maxSubstepSec <= 0 || stats.maxSubstepSec > 0.05 + 1e-9 ||
          !close(stats.durationSec, durationSec) || !stats.behavior ||
          ![stats.behavior.driftRmsDeg, stats.behavior.driftMaxDeg, stats.behavior.frameRateMaxDps].every(nonnegative) ||
          stats.behavior.truthSamples !== (ref.reference === "external" ? stats.substeps : 0)) error();
    } else if (stats !== undefined) error();
    let found = false;
    for (const metric of run.metrics) {
      if (!metric || typeof metric.id !== "string") error();
      if (metric.id !== estimator) continue;
      if (found || !integer(metric.n) || !angleOrNull(metric.steadyRmse) || !angleOrNull(metric.p95) || !angleOrNull(metric.max)) error();
      if (ref && metric.n !== stats!.behavior.truthSamples) error();
      if (metric.steadyErrorStdDeg !== undefined && (!Number.isFinite(metric.steadyErrorStdDeg) || metric.steadyErrorStdDeg < 0)) error();
      if (metric.convergedAt !== null && (typeof metric.convergedAt !== "number" || metric.convergedAt < 0 || metric.convergedAt > durationSec)) error();
      if (estimator === "kalman") {
        const countLimit = ref ? stats!.substeps : metric.n;
        if (metric.numericalHealthChecked !== true || !integer(metric.numericalFaults) || !integer(metric.covarianceResets) ||
            !integer(metric.nisAccelRejectedCount) || !integer(metric.nisMagRejectedCount) ||
            metric.nisAccelRejectedCount > countLimit || metric.nisMagRejectedCount > countLimit ||
            metric.steadyMode !== "exact" || !nonnegative(metric.steadyFromSec) || metric.steadyFromSec >= durationSec) error();
        if (config) {
          // 日志以真实首个解算时刻为准；仿真仍严格保留 RUN_H 首样本语义。
          const first = ref ? stats!.firstSolveSec : Math.max(1, Math.ceil((1 / config.solveRateHz - 1e-12) / RUN_H)) * RUN_H;
          if (!nonnegative(first) || first >= durationSec) error();
          const cut = config.steadyFromSec == null ? first! + (durationSec - first!) * 0.6 : Math.max(first!, config.steadyFromSec);
          if (!close(metric.steadyFromSec, cut)) error();
        }
        for (const [index, [mean, count, steadyMean, steadyCount]] of [
          [metric.neesThetaMean, metric.neesAttCount, metric.steadyNeesAttMean, metric.steadyNeesAttCount],
          [metric.neesBiasMean, metric.neesBiasCount, metric.steadyNeesBiasMean, metric.steadyNeesBiasCount],
          [metric.nisAccelMean, metric.nisAccelCount, metric.steadyNisAccelMean, metric.steadyNisAccelCount],
          [metric.nisMagMean, metric.nisMagCount, metric.steadyNisMagMean, metric.steadyNisMagCount],
        ].entries()) {
          if (ref && (index === 1 || index === 0 && ref.reference === "none")) {
            if ([mean, count, steadyMean, steadyCount].every(value => value === undefined)) continue;
            if (count !== 0 || steadyCount !== 0 || mean !== null || steadyMean !== null) error();
          }
          if (!integer(count) || !integer(steadyCount) || steadyCount > count || count > countLimit ||
              (count === 0 ? mean !== null : !nonnegative(mean)) ||
              (steadyCount === 0 ? steadyMean !== null : !nonnegative(steadyMean))) error();
        }
        if (config?.estimators.kalman.magEnabled === false && (metric.nisMagCount !== 0 || metric.nisMagRejectedCount !== 0)) error();
      }
      found = true;
    }
    if (ref) {
      // 无姿态真值的 Kalman 仍保留健康/NIS 行，误差样本为 0；旧算法维持原空指标格式。
      if (found !== (ref.reference === "external" || estimator === "kalman") || run.metrics.length !== Number(found)) error();
    } else if (!found) error();
    // 评分使用报告已冻结的配置上下文，不补造轨迹或测量值。
    matched.set(key, { ...run, config } as TuningReportRun & HeadlessRunResult);
  }
  return cases.map(item => matched.get(caseKey(item))!);
}

const pairsOf = (cases: RunCase[], baseline: HeadlessRunResult[], candidate: HeadlessRunResult[]): TuningPair[] =>
  cases.map((item, index) => ({ ...item, baseline: baseline[index], candidate: candidate[index] }));
const sameSelection = (actual: TuningDone["selection"] | null | undefined, expected: TuningDone["selection"]): boolean =>
  actual?.kind === expected.kind && sameValues(actual.candidate, expected.candidate) &&
  actual.deltaMeanDeg === expected.deltaMeanDeg && typeof actual.reason === "string";

function validateAiSearch(ai: TuningReportAiSearch | undefined, candidates: TuningValues[]): void {
  if (ai === undefined && candidates.length <= 1) return; // stage2 单候选复算没有轮次。
  if (!ai || !Number.isSafeInteger(ai.requestLimit) || ai.requestLimit < 1 || ai.requestLimit > 2 ||
      !Number.isSafeInteger(ai.requestsUsed) || ai.requestsUsed < 0 || ai.requestsUsed > ai.requestLimit ||
      !Number.isSafeInteger(ai.candidateLimit) || ai.candidateLimit < 1 || ai.candidateLimit > 8 ||
      !Number.isSafeInteger(ai.candidatesUsed) || ai.candidatesUsed !== candidates.length || ai.candidatesUsed > ai.candidateLimit ||
      ai.candidatesUsed > ai.requestsUsed * 4 ||
      !Array.isArray(ai.rounds) || ai.rounds.length > ai.requestsUsed) throw new Error("报告多轮状态非法");
  let previous = 0, count = 0;
  for (const round of ai.rounds) {
    if (!round || !Number.isSafeInteger(round.index) || round.index <= previous || round.index > ai.requestsUsed ||
        !Number.isSafeInteger(round.candidateCount) || round.candidateCount < 0 || round.candidateCount > 4 ||
        (round.model !== null && typeof round.model !== "string") ||
        (round.best !== null && !candidates.slice(count, count + round.candidateCount).some(values => sameValues(round.best, values))) ||
        (round.meanDeltaDeg !== null && !Number.isFinite(round.meanDeltaDeg))) throw new Error("报告多轮记录非法");
    previous = round.index;
    count += round.candidateCount;
  }
  if (count !== ai.candidatesUsed) throw new Error("报告多轮候选计数不一致");
}

export function validateTuningReport(raw: unknown): TuningReport {
  finiteTree(raw, "report", new Set());
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("报告必须是普通对象");
  const report = raw as Partial<TuningReport>;
  if (report.schema !== TUNING_REPORT_SCHEMA || report.kind !== TUNING_REPORT_KIND || report.restore !== TUNING_REPORT_RESTORE) {
    throw new Error("报告 schema/kind/restore 不识别");
  }
  if (typeof report.createdAtIso !== "string" || !iso(report.createdAtIso) || typeof report.buildId !== "string" || !report.buildId) {
    throw new Error("报告生成时间或构建身份非法");
  }
  const parsed = parseTuningTask(report.task);
  if (!parsed.ok) throw new Error(`报告任务非法：${parsed.error}`);
  const task = parsed.value;
  if (!Array.isArray(report.baseline) || !Array.isArray(report.search) || !Array.isArray(report.holdout)) throw new Error("报告运行记录缺失");
  if (report.mode !== "exploratory" && report.mode !== "validated") throw new Error("报告模式非法");
  if (!Array.isArray(report.notes) || report.notes.some(note => typeof note !== "string")) throw new Error("报告说明非法");

  const cases = reportCases(task, "search");
  const { estimator, minImprovementDeg, maxErrorDeg, evaluation } = task;
  const effective = effectiveBaselineValues(task);
  if (!effective.ok) throw new Error(`报告基线非法：${effective.error}`);
  const base = effective.value;
  const ref = task.datasets?.search;
  const duration = ref?.durationSec ?? task.baseConfig.durationSec;
  const baseline = matchRuns(report.baseline, cases, base, "baseline", duration, estimator, ref, task.baseConfig);
  const kalmanAi = task.estimator === "kalman" && task.policy.id === KALMAN_AI_TUNING_POLICY.id;
  if (estimator === "kalman") {
    const grid = generateGrid(kalmanAi ? { ...task, budget: { maxCandidates: KALMAN_TUNING_POLICY.maxCandidates } } : task);
    if (!grid.ok || report.search.length < grid.value.length || (!kalmanAi && report.search.length !== grid.value.length) ||
        grid.value.some((item, i) => report.search![i]?.candidate?.origin !== "grid" ||
          !sameValues(report.search![i].candidate.effective, item.effective) ||
          !sameValues(report.search![i].candidate.proposed, item.proposed))) throw new Error("报告 Kalman 固定网格不完整或顺序不符");
    if (kalmanAi && (report.search.length - grid.value.length > KALMAN_AI_TUNING_POLICY.ai.candidateLimit ||
        report.search.slice(grid.value.length).some(item => item?.candidate?.origin !== "ai"))) throw new Error("报告 Kalman v2 网格之后仅允许最多 8 个 AI 候选");
  }
  const seen = new Set<string>();
  const aiCandidates: TuningValues[] = [];
  if (report.search.length > task.budget.maxCandidates) throw new Error("报告选参超出任务预算");
  const candidates = report.search.map(item => {
    const candidate = item?.candidate;
    if (!candidate || !["grid", "refine", "user", "ai"].includes(candidate.origin) || !Array.isArray(item.runs)) {
      throw new Error("报告选参候选非法");
    }
    const checked = acceptCandidate(task, candidate.proposed, candidate.origin, seen);
    if (!checked.ok || !checked.value || !sameValues(candidate.effective, checked.value.effective)) throw new Error("报告选参候选非法");
    const values = checked.value.effective;
    seen.add(candidateKey(values));
    if (candidate.origin === "ai") aiCandidates.push(values);
    return { values, pairs: pairsOf(cases, baseline, matchRuns(item.runs, cases, values, "search", duration, estimator, ref, task.baseConfig)) };
  });
  if (report.aiSearch && report.search.slice(candidates.length - aiCandidates.length).some(item => item.candidate.origin !== "ai")) {
    throw new Error("报告 AI 候选必须按轮次追加");
  }
  const selection = selectLockedCandidate(candidates, minImprovementDeg, maxErrorDeg, evaluation, estimator);
  if (!sameSelection(report.selection, selection) || !sameValues(report.locked, selection.candidate) ||
      kalmanAi && report.selection?.reason !== selection.reason) {
    throw new Error("报告结论不符选参实测");
  }
  if (report.mode === "validated") {
    const holdoutCases = reportCases(task, "holdout");
    const locked = selection.candidate;
    if (evaluation !== "physical" || !locked || task.deferHoldout || !holdoutCases.length || report.holdout.length !== holdoutCases.length * 2) {
      throw new Error("报告留出验收缺少锁定候选或独立配对");
    }
    const holdoutRef = task.datasets?.holdout;
    const holdoutDuration = holdoutRef?.durationSec ?? duration;
    const baseRuns = report.holdout.filter(run => sameValues(run?.values, base));
    const lockedRuns = report.holdout.filter(run => sameValues(run?.values, locked));
    const pairs = pairsOf(holdoutCases,
      matchRuns(baseRuns, holdoutCases, base, "holdout", holdoutDuration, estimator, holdoutRef, task.baseConfig),
      matchRuns(lockedRuns, holdoutCases, locked, "holdout", holdoutDuration, estimator, holdoutRef, task.baseConfig));
    const acceptance = evaluateHoldout(pairs, minImprovementDeg, maxErrorDeg, evaluation, estimator);
    if (!sameSelection(report.acceptance, acceptance) || kalmanAi && report.acceptance?.reason !== acceptance.reason) {
      throw new Error("报告留出验收不符实测");
    }
  } else if (report.holdout.length || report.acceptance !== null) {
    throw new Error("仅探索报告不能声称留出验收");
  }
  if (task.estimator === "kalman" && !kalmanAi && (report.aiSearch !== undefined || aiCandidates.length > 0)) {
    throw new Error("ESKF v1 报告不能包含 AI 轮次或候选");
  }
  if (kalmanAi && (!report.aiSearch || report.aiSearch.requestLimit !== KALMAN_AI_TUNING_POLICY.ai.requestLimit ||
      report.aiSearch.candidateLimit !== KALMAN_AI_TUNING_POLICY.ai.candidateLimit) ||
      estimator === "comp" && aiCandidates.length > 0 && !report.aiSearch) throw new Error("报告必须记录累计 aiSearch 账本");
  validateAiSearch(report.aiSearch, aiCandidates);
  if (report.aiSearch) {
    let offset = candidates.length - aiCandidates.length;
    for (const round of report.aiSearch.rounds) {
      const scored = selectLockedCandidate(candidates.slice(offset, offset + round.candidateCount), minImprovementDeg, maxErrorDeg, evaluation, estimator);
      if (!sameValues(round.best, scored.candidate) || round.meanDeltaDeg !== scored.deltaMeanDeg) throw new Error("报告多轮记录不符本轮实测评分");
      offset += round.candidateCount;
    }
  }
  if (report.review !== undefined) {
    const review = report.review;
    if (!review || review.schema !== 1 || Object.keys(review).sort().join() !== "ai,appliedAtIso,schema" ||
        !Array.isArray(review.ai) || review.ai.length > 2) throw new Error("报告复盘字段非法");
    let previous = 0;
    for (const item of review.ai) {
      if (!item || Object.keys(item).sort().join() !== "hypotheses,index,model" ||
          !Number.isSafeInteger(item.index) || item.index <= previous || item.index > (report.aiSearch?.requestsUsed ?? 0) ||
          typeof item.model !== "string" || !item.model.trim() || item.model.length > 500 ||
          !Array.isArray(item.hypotheses) || item.hypotheses.length > 12 || item.hypotheses.some(text => typeof text !== "string" || text.length > 500) ||
          report.aiSearch?.rounds.some(round => round.index === item.index && round.model !== item.model)) throw new Error("报告复盘轮次非法");
      previous = item.index;
    }
    if (review.appliedAtIso !== null && (typeof review.appliedAtIso !== "string" || !iso(review.appliedAtIso) ||
        Date.parse(review.appliedAtIso) > Date.parse(report.createdAtIso) || report.mode !== "validated" ||
        report.acceptance?.kind !== "locked" || !report.locked)) throw new Error("报告应用记录缺少有效时间或留出通过证据");
  }
  return { ...report, task } as TuningReport;
}

export function serializeTuningReport(report: TuningReport): string {
  return JSON.stringify(validateTuningReport(report), null, 2);
}
