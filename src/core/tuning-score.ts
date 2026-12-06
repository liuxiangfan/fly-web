/** 稳态 RMSE 的逐工况配对；缺失、取消和非有限指标不补零。 */
import type { EstimatorRunMetrics, HeadlessRunResult } from "./runner";
import type { RecordedRunResult } from "./tuning-recorded";
import { candidateKey, KALMAN_TUNING_POLICY, tuningKeys, type TuningEstimator, type TuningEvaluation, type TuningValues } from "./tuning-spec";

export interface TuningPair {
  scenario: string;
  seed: number;
  baseline: HeadlessRunResult;
  candidate: HeadlessRunResult;
}
export interface TuningMetric {
  steadyRmse: number;
  p95: number;
  max: number;
  n: number;
  kind: "rmse" | "drift";
}
export interface TuningPairDelta {
  scenario: string;
  seed: number;
  delta: number | null;
  baseline: TuningMetric | null;
  candidate: TuningMetric | null;
}
export interface TuningSelection {
  kind: "locked" | "keep-baseline" | "insufficient" | "diagnostic";
  /** 只有选参锁定返回候选；留出验收永远为 null，不能换第二名。 */
  candidate: TuningValues | null;
  deltaMeanDeg: number | null;
  reason: string;
}

const finite = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);
const own = (object: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key);
const recordedStatsOf = (run: HeadlessRunResult) => (run as Partial<RecordedRunResult>).recordedStats;
const kalmanHealthy = (metric: EstimatorRunMetrics | undefined): boolean =>
  metric?.numericalHealthChecked === true && metric.numericalFaults === 0 && metric.covarianceResets === 0 && metric.steadyMode !== "early-stop";
function recordedComplete(run: HeadlessRunResult, estimator: TuningEstimator): boolean {
  const stats = recordedStatsOf(run);
  return Boolean(stats && (stats.estimator ?? "mahony") === estimator &&
    Number.isSafeInteger(stats.frames) && stats.frames >= 20 && stats.consumedFrames === stats.frames &&
    Number.isSafeInteger(stats.substeps) && stats.substeps > 0 && stats.droppedFrames === 0 && stats.rejectedRows === 0 &&
    finite(stats.durationSec) && stats.durationSec > 0 && run.termination.reason === "completed" &&
    Math.abs(run.window.endSec - stats.durationSec) < 1e-9 && Math.abs(run.termination.endSec - stats.durationSec) < 1e-9 &&
    run.termination.pendingTailSec === 0);
}
function physicalMetric(run: HeadlessRunResult, estimator: TuningEstimator): TuningMetric | null {
  const metric = run.metrics.find(item => item.id === estimator);
  if (!metric) return null;
  const recorded = recordedStatsOf(run);
  if (recorded && (!recordedComplete(run, estimator) || recorded.reference !== "external" ||
      recorded.behavior.truthSamples !== recorded.substeps || metric.n !== recorded.behavior.truthSamples || metric.steadyMode === "early-stop")) return null;
  if (estimator === "kalman") {
    const required = [
      [metric.steadyNeesAttMean, metric.steadyNeesAttCount],
      // 日志没有 bias 真值；仿真仍必须有独立 bias NEES 样本，不能套用日志豁免。
      ...(recorded ? [] : [[metric.steadyNeesBiasMean, metric.steadyNeesBiasCount]]),
      [metric.steadyNisAccelMean, metric.steadyNisAccelCount],
      ...(run.config?.estimators.kalman.magEnabled || (metric.nisMagCount ?? 0) > 0 ? [[metric.steadyNisMagMean, metric.steadyNisMagCount]] : []),
    ];
    if (!kalmanHealthy(metric) || required.some(([mean, count]) => !finite(mean) || mean < 0 || !finite(count) || count <= 0)) return null;
  }
  const { steadyRmse, p95, max, n } = metric;
  return n > 0 && finite(steadyRmse) && finite(p95) && finite(max)
    ? { steadyRmse, p95, max, n, kind: "rmse" }
    : null;
}
export function mahonyMetric(run: HeadlessRunResult): TuningMetric | null {
  return physicalMetric(run, "mahony");
}
export function staticMetric(run: HeadlessRunResult, estimator: TuningEstimator = "mahony"): TuningMetric | null {
  const stats = recordedStatsOf(run);
  if (!stats || !recordedComplete(run, estimator) ||
      estimator === "kalman" && !kalmanHealthy(run.metrics.find(item => item.id === estimator))) return null;
  const { behavior } = stats;
  if (!behavior || !finite(behavior.driftRmsDeg) || !finite(behavior.driftMaxDeg) || !finite(behavior.frameRateMaxDps)) return null;
  return {
    steadyRmse: behavior.driftRmsDeg, p95: behavior.driftMaxDeg, max: behavior.frameRateMaxDps,
    n: behavior.truthSamples > 0 ? behavior.truthSamples : 1, kind: "drift",
  };
}
export function metricOf(run: HeadlessRunResult, evaluation: TuningEvaluation, estimator: TuningEstimator = "mahony"): TuningMetric | null {
  if (evaluation === "diagnostic") return null;
  return evaluation === "static" ? staticMetric(run, estimator) : physicalMetric(run, estimator);
}
export function pairDelta(pair: TuningPair, evaluation: TuningEvaluation = "physical", estimator: TuningEstimator = "mahony"): TuningPairDelta {
  const baseline = metricOf(pair.baseline, evaluation, estimator);
  const candidate = metricOf(pair.candidate, evaluation, estimator);
  const complete = (run: HeadlessRunResult): boolean => run.termination.reason === "completed";
  const delta = baseline && candidate && complete(pair.baseline) && complete(pair.candidate)
    ? candidate.steadyRmse - baseline.steadyRmse
    : null;
  return { scenario: pair.scenario, seed: pair.seed, baseline, candidate, delta: finite(delta) ? delta : null };
}

/** 工况内先对试次取均值，再对工况等权；不让长日志或重复轨迹获得更大权重。 */
export function meanPairDelta(deltas: readonly TuningPairDelta[]): number | null {
  if (!deltas.length || deltas.some(item => item.delta === null)) return null;
  const groups = new Map<string, number[]>();
  for (const item of deltas) {
    const group = groups.get(item.scenario) ?? [];
    group.push(item.delta as number);
    groups.set(item.scenario, group);
  }
  const mean = [...groups.values()].reduce((sum, values) => sum + values.reduce((a, b) => a + b, 0) / values.length, 0) / groups.size;
  return Number.isFinite(mean) ? mean : null;
}

export interface KalmanCandidateAssessment {
  baselineRmse: number | null;
  candidateRmse: number | null;
  improvementDeg: number | null;
  worstScenario: { scenario: string; deltaDeg: number; limitDeg: number } | null;
  worstPeak: { scenario: string; seed: number; deltaDeg: number; limitDeg: number } | null;
  convergenceLost: number;
  baselineConverged: number;
  candidateConverged: number;
  evidenceProblem: string | null;
  rejection: string | null;
}

/** 与排序共用同一份阈值及工况等权统计，供工作台解释实际通过/拒绝原因。 */
export function assessKalmanCandidate(pairs: readonly TuningPair[]): KalmanCandidateAssessment {
  const policy = KALMAN_TUNING_POLICY;
  const deltas = pairs.map(pair => pairDelta(pair, "physical", "kalman"));
  const assessment: KalmanCandidateAssessment = {
    baselineRmse: null, candidateRmse: null, improvementDeg: null,
    worstScenario: null, worstPeak: null, convergenceLost: 0, baselineConverged: 0, candidateConverged: 0, evidenceProblem: null, rejection: null,
  };
  if (!pairs.length) assessment.evidenceProblem = "没有配对运行";
  const groups = new Map<string, { baseline: number; candidate: number; n: number }>();
  for (const [i, pair] of pairs.entries()) {
    const { baseline, candidate, delta } = deltas[i];
    if (!baseline || !candidate || delta === null) {
      const runs = [pair.baseline, pair.candidate];
      const metrics = runs.map(run => run.metrics.find(m => m.id === "kalman"));
      const problem = runs.some(run => run.termination.reason !== "completed") ? "运行未完整完成"
        : runs.some(run => recordedStatsOf(run) && !recordedComplete(run, "kalman")) ? "日志源帧未完整消费或有拒收/丢帧"
        : runs.some(run => {
          const stats = recordedStatsOf(run);
          return stats && (stats.reference !== "external" || stats.behavior.truthSamples !== stats.substeps);
        }) ? "日志缺少完整姿态真值"
        : metrics.some(m => m?.numericalHealthChecked !== true) ? "未执行数值健康检查"
        : metrics.some(m => m?.numericalFaults !== 0 || m?.covarianceResets !== 0) ? "存在数值故障或异常恢复"
        : runs.some((run, index) => {
          const m = metrics[index];
          return (run.config?.estimators.kalman.magEnabled || (m?.nisMagCount ?? 0) > 0) &&
            (!finite(m?.steadyNisMagMean) || m.steadyNisMagMean < 0 || !finite(m?.steadyNisMagCount) || m.steadyNisMagCount <= 0);
        }) ? "磁观测稳态 NIS 有效样本不足"
        : "稳态误差或 NIS/NEES 有效样本不足";
      assessment.evidenceProblem ??= `${pair.scenario} · ${pair.seed}：${problem}`;
      continue;
    }
    const group = groups.get(pair.scenario) ?? { baseline: 0, candidate: 0, n: 0 };
    group.baseline += baseline.steadyRmse; group.candidate += candidate.steadyRmse; group.n++;
    groups.set(pair.scenario, group);
    const peak = { scenario: pair.scenario, seed: pair.seed, deltaDeg: candidate.max - baseline.max,
      limitDeg: Math.max(policy.peakRegression.absoluteDeg, baseline.max * policy.peakRegression.baselineFraction) };
    if (!assessment.worstPeak || peak.deltaDeg - peak.limitDeg > assessment.worstPeak.deltaDeg - assessment.worstPeak.limitDeg) assessment.worstPeak = peak;
    if (peak.deltaDeg > peak.limitDeg + 1e-12) assessment.rejection ??= `${pair.scenario} · ${pair.seed} 峰值退化 ${peak.deltaDeg.toFixed(4)}°，超过 ${peak.limitDeg.toFixed(4)}°`;
    const a = pair.baseline.metrics.find(m => m.id === "kalman")!;
    const b = pair.candidate.metrics.find(m => m.id === "kalman")!;
    if (finite(a.convergedAt)) assessment.baselineConverged++;
    if (finite(b.convergedAt)) assessment.candidateConverged++;
    if (finite(a.convergedAt) && !finite(b.convergedAt)) assessment.convergenceLost++;
  }
  let baselineMean = 0, candidateMean = 0;
  for (const [scenario, group] of groups) {
    const baseline = group.baseline / group.n;
    baselineMean += baseline / groups.size; candidateMean += group.candidate / group.n / groups.size;
    const item = { scenario, deltaDeg: (group.candidate - group.baseline) / group.n,
      limitDeg: Math.max(policy.scenarioRegression.absoluteDeg, baseline * policy.scenarioRegression.baselineFraction) };
    if (!assessment.worstScenario || item.deltaDeg - item.limitDeg > assessment.worstScenario.deltaDeg - assessment.worstScenario.limitDeg) assessment.worstScenario = item;
    if (item.deltaDeg > item.limitDeg + 1e-12) assessment.rejection ??= `${scenario} 稳态 RMSE 退化 ${item.deltaDeg.toFixed(4)}°，超过 ${item.limitDeg.toFixed(4)}°`;
  }
  if (assessment.convergenceLost) assessment.rejection ??= `${assessment.convergenceLost} 个试次基线已入带，候选未入带`;
  if (!assessment.evidenceProblem) {
    assessment.baselineRmse = baselineMean; assessment.candidateRmse = candidateMean;
    assessment.improvementDeg = Math.max(policy.improvement.absoluteDeg, baselineMean * policy.improvement.baselineFraction);
  }
  return assessment;
}

/**
 * 只在选参集调用。硬约束先淘汰，再按冻结顺序选择 Δ 均值最小者；
 * 未达到最小改善量、打平或无完整结果都保留基线，不编造候选。
 */
export function selectLockedCandidate(
  candidates: readonly { values: TuningValues; pairs: readonly TuningPair[] }[],
  minImprovementDeg: number,
  maxErrorDeg?: number,
  evaluation: TuningEvaluation = "physical",
  estimator: TuningEstimator = "mahony",
): TuningSelection {
  if (evaluation === "diagnostic") return { kind: "diagnostic", candidate: null, deltaMeanDeg: null, reason: "行为诊断不生成唯一参数，也不开放应用" };
  let best: { values: TuningValues; mean: number; order: number; improvement: number } | null = null;
  let compared = false;
  let hardRejected = 0;
  let problem: string | null = null;
  const label = evaluation === "static" ? "静止漂移 RMS" : "稳态 RMSE";
  for (const [order, candidate] of candidates.entries()) {
    const deltas = candidate.pairs.map(pair => pairDelta(pair, evaluation, estimator));
    const assessment = estimator === "kalman" && evaluation === "physical" ? assessKalmanCandidate(candidate.pairs) : null;
    if (!deltas.length || deltas.some(item => item.delta === null)) {
      problem ??= assessment?.evidenceProblem ?? null;
      continue;
    }
    compared = true;
    if (assessment?.rejection || maxErrorDeg !== undefined && deltas.some(item => (item.candidate?.max ?? Infinity) > maxErrorDeg)) {
      hardRejected++; problem ??= assessment?.rejection ?? null;
      continue;
    }
    const improvement = assessment?.improvementDeg ?? minImprovementDeg;
    const mean = meanPairDelta(deltas);
    if (mean === null) continue;
    // 严格小于保留冻结序列中的先运行者，作为打平规则。
    if (!best || mean < best.mean) best = { values: { ...candidate.values }, mean, order, improvement };
  }
  if (!compared) return { kind: "insufficient", candidate: null, deltaMeanDeg: null, reason: `没有完整、健康的可比较结果${problem ? `：${problem}` : ""}` };
  if (!best) return { kind: "keep-baseline", candidate: null, deltaMeanDeg: null, reason: `没有候选通过硬约束（淘汰 ${hardRejected} 个）${problem ? `；${problem}` : ""}` };
  const improved = estimator === "kalman" && evaluation === "physical" ? -best.mean >= best.improvement - 1e-12 : best.mean + best.improvement < -1e-12;
  if (improved) {
    return {
      kind: "locked", candidate: best.values, deltaMeanDeg: best.mean,
      reason: `选参集第 ${best.order + 1} 个合格候选的${label}平均改善 ${(-best.mean).toFixed(4)}°`,
    };
  }
  return {
    kind: "keep-baseline", candidate: null, deltaMeanDeg: best.mean,
    reason: `最佳候选${label}平均 Δ ${best.mean.toFixed(4)}°，未达到最小改善量 ${best.improvement.toFixed(4)}°`,
  };
}

/** 留出阶段只能复核已锁定值；没有通过、缺样本或结果退化都不能改试第二名。 */
export function evaluateHoldout(
  pairs: readonly TuningPair[],
  minImprovementDeg: number,
  maxErrorDeg?: number,
  evaluation: TuningEvaluation = "physical",
  estimator: TuningEstimator = "mahony",
): TuningSelection {
  if (evaluation === "static") return { kind: "insufficient", candidate: null, deltaMeanDeg: null, reason: "静止局部稳定性仅供本段行为排序，不能作为物理留出验收或应用依据" };
  const values = estimator === "kalman" ? { gyroNoiseDps: 0, obsNoise: 0 } : estimator === "comp" ? { alpha: 0 } : estimator === "madg" ? { beta: 0 } : { kp: 0, ki: 0 };
  const selection = selectLockedCandidate([{ values, pairs }], minImprovementDeg, maxErrorDeg, evaluation, estimator);
  if (selection.kind === "diagnostic") return selection;
  if (selection.kind === "locked") {
    return { kind: "locked", candidate: null, deltaMeanDeg: selection.deltaMeanDeg, reason: "锁定候选在留出集达到同一改善量，可应用" };
  }
  if (selection.kind === "insufficient") {
    return { kind: "insufficient", candidate: null, deltaMeanDeg: null, reason: `留出集没有完整可比较结果，不得应用${estimator === "kalman" ? `：${selection.reason}` : ""}` };
  }
  return {
    kind: "keep-baseline", candidate: null, deltaMeanDeg: selection.deltaMeanDeg,
    reason: `留出集未通过：${selection.reason}；保留基线，不试第二名`,
  };
}

export const valueKey = candidateKey;
export function sameTuningValues(a: TuningValues, b: TuningValues): boolean {
  const keys = tuningKeys(own(a, "gyroNoiseDps") ? "kalman" : own(a, "alpha") ? "comp" : own(a, "beta") ? "madg" : "mahony");
  return Object.keys(a).length === keys.length && Object.keys(b).length === keys.length &&
    keys.every(key => own(a, key) && own(b, key) && finite(a[key]) && a[key] === b[key]);
}
