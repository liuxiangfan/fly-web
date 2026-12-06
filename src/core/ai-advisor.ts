/** AI 顾问的数据白名单：只发送选参摘要；不发送留出结果、原始 IMU、文件名或密钥。 */
import type { TuningDone, TuningRunRecord } from "./tuning-protocol";
import { acceptCandidate, applyTuningValues, candidateKey, effectiveBaselineValues, KALMAN_AI_TUNING_POLICY, parseTuningTask, simulationSeedDependent, tuningKeys, tuningRunConfigMatches, type TuningEstimator, type TuningParameter, type TuningParameterSpec, type TuningTask, type TuningValues } from "./tuning-spec";
import type { RecordedRunResult } from "./tuning-recorded";
import { generateGrid } from "./tuning-search";

export interface AiSuggestion {
  schema: 1;
  kind: "quaternion-attitude-demo/ai-suggestion";
  observations: string[];
  hypotheses: string[];
  searchSpace: Partial<Record<TuningParameter, [number, number]>> | null;
  candidates: TuningValues[];
  validation: string[];
  risks: string[];
}

export interface AiRoundInfo {
  index: number;
  total: number;
  requestsUsed: number;
  requestLimit: number;
  candidatesUsed: number;
  candidateLimit: number;
}
export interface AiTuningSummary {
  schema: 1;
  estimator: TuningEstimator;
  source: string;
  evaluation: string;
  objective: { minImprovementDeg: number; maxErrorDeg: number | null };
  parameters: TuningTask["parameters"];
  baseline: TuningValues & { runs: Array<Record<string, unknown>> };
  data: Record<string, unknown>;
  search: {
    candidate: TuningValues & { origin: string };
    runs: Array<Record<string, unknown>>;
  }[];
  round?: AiRoundInfo;
  restrictions: string[];
  parameterMeaning?: Partial<Record<TuningParameter, string>>;
}

const shortList = (value: unknown): string[] | null =>
  Array.isArray(value) && value.length <= 12 && value.every(item => typeof item === "string") ? value.map(item => item.slice(0, 500)) : null;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function validateAiSuggestion(raw: unknown, estimator: TuningEstimator = "mahony"): AiSuggestion {
  if (!["mahony", "madg", "comp", "kalman"].includes(estimator)) throw new Error("AI 建议算法非法");
  const keys = tuningKeys(estimator);
  // 外层边界；本地接受候选时还须检查冻结任务的搜索域与步距。
  const inRange = (value: unknown, key: TuningParameter): value is number => {
    const range = estimator === "kalman" ? KALMAN_AI_TUNING_POLICY.ranges[key as "gyroNoiseDps" | "obsNoise"]
      : { min: key === "alpha" ? 0.05 : key === "beta" ? 0.01 : 0, max: key === "alpha" ? 5 : key === "beta" ? 1 : 100 };
    return finite(value) && value >= range.min && value <= range.max;
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("AI 建议必须是对象");
  const item = raw as Record<string, unknown>;
  const allowed = new Set(["schema", "kind", "observations", "hypotheses", "searchSpace", "candidates", "validation", "risks"]);
  if (Object.keys(item).some(key => !allowed.has(key))) throw new Error("AI 建议含未知字段");
  if (item.schema !== 1 || item.kind !== "quaternion-attitude-demo/ai-suggestion") throw new Error("AI 建议算法/身份非法");
  const observations = shortList(item.observations);
  const hypotheses = shortList(item.hypotheses);
  const validation = shortList(item.validation);
  const risks = shortList(item.risks);
  if (!observations || !hypotheses || !validation || !risks) throw new Error("AI 建议数组字段非法");
  let searchSpace: AiSuggestion["searchSpace"] = null;
  if (item.searchSpace !== null && item.searchSpace !== undefined) {
    if (typeof item.searchSpace !== "object" || Array.isArray(item.searchSpace)) throw new Error("AI 搜索范围非法");
    const space = item.searchSpace as Record<string, unknown>;
    if (Object.keys(space).some(key => !keys.includes(key as TuningParameter))) throw new Error("AI 搜索范围含算法外参数");
    searchSpace = {};
    for (const key of keys) {
      if (space[key] === undefined) continue;
      const range = space[key];
      const record = range && typeof range === "object" && !Array.isArray(range)
        ? range as { min?: unknown; max?: unknown }
        : null;
      const pair = Array.isArray(range) && range.length === 2 ? range
        : record && Object.keys(record).sort().join(",") === "max,min" ? [record.min, record.max]
          : null;
      if (!pair || !inRange(pair[0], key) || !inRange(pair[1], key) || pair[0] > pair[1]) {
        throw new Error(`AI 搜索范围 ${key} 非法`);
      }
      searchSpace[key] = [pair[0], pair[1]];
    }
  }
  const rawCandidates = item.candidates ?? [];
  const candidateLimit = estimator === "comp" || estimator === "kalman" ? 4 : 8;
  if (!Array.isArray(rawCandidates) || rawCandidates.length > candidateLimit) throw new Error(`AI 候选必须至多 ${candidateLimit} 组`);
  const candidates = Array.from(rawCandidates, (candidate, index) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
        Object.keys(candidate).length !== keys.length || Object.keys(candidate).some(key => !keys.includes(key as TuningParameter))) {
      throw new Error(`AI 候选 ${index + 1} 非法`);
    }
    const values = candidate as Record<string, unknown>;
    if (!keys.every(key => inRange(values[key], key))) throw new Error(`AI 候选 ${index + 1} 参数越界`);
    return Object.fromEntries(keys.map(key => [key, values[key]])) as TuningValues;
  });
  return {
    schema: 1, kind: "quaternion-attitude-demo/ai-suggestion",
    observations, hypotheses, searchSpace, candidates, validation, risks,
  };
}

const scalar = (value: unknown): number | null => {
  if (value === undefined || value === null || typeof value === "number" && !Number.isFinite(value)) return null;
  if (!finite(value)) throw new Error("AI 摘要指标必须为数值");
  return value;
};
function compactMetrics(run: TuningRunRecord["run"], estimator: TuningEstimator, source: TuningTask["source"]): Record<string, unknown> {
  const metric = run.metrics.find(item => item.id === estimator);
  if (!metric) return {};
  const keys = ["n", "mean", "rmse", "max", "p50", "p95", "steadyRmse", "tiltSo3Rmse", "yawSo3Rmse"] as const;
  return {
    ...Object.fromEntries(keys.map(key => [key, scalar(metric[key])])),
    ...(estimator === "comp" || estimator === "kalman" ? {
      convergedAt: scalar(metric.convergedAt), steadyFromSec: scalar(metric.steadyFromSec),
    } : {}),
    ...(estimator === "comp" ? { steadyErrorStdDeg: scalar(metric.steadyErrorStdDeg) } : {}),
    ...(estimator === "kalman" ? {
      diagnostics: {
        interpretation: "diagnostic-only; no chi-square acceptance",
        neesAtt: { mean: scalar(metric.neesThetaMean), n: scalar(metric.neesAttCount), steadyMean: scalar(metric.steadyNeesAttMean), steadyN: scalar(metric.steadyNeesAttCount) },
        ...(source === "simulation" ? { neesBias: { mean: scalar(metric.neesBiasMean), n: scalar(metric.neesBiasCount), steadyMean: scalar(metric.steadyNeesBiasMean), steadyN: scalar(metric.steadyNeesBiasCount) } } : {}),
        nisAccel: { mean: scalar(metric.nisAccelMean), n: scalar(metric.nisAccelCount), steadyMean: scalar(metric.steadyNisAccelMean), steadyN: scalar(metric.steadyNisAccelCount), rejected: scalar(metric.nisAccelRejectedCount) },
        nisMag: { mean: scalar(metric.nisMagMean), n: scalar(metric.nisMagCount), steadyMean: scalar(metric.steadyNisMagMean), steadyN: scalar(metric.steadyNisMagCount), rejected: scalar(metric.nisMagRejectedCount) },
        health: { checked: metric.numericalHealthChecked === true, numericalFaults: scalar(metric.numericalFaults), covarianceResets: scalar(metric.covarianceResets) },
      },
    } : {}),
  };
}
function compactBehavior(run: TuningRunRecord["run"], estimator: TuningEstimator): Record<string, unknown> | null {
  const stats = (run as RecordedRunResult).recordedStats;
  if (!stats || (stats.estimator === undefined ? "mahony" : stats.estimator) !== estimator) return null;
  const behavior = stats.behavior;
  const counts = (value: typeof behavior.accel) => Object.fromEntries(
    (["applied", "rejected", "invalid", "unobserved"] as const).map(key => [key, scalar(value[key])]),
  );
  return {
    driftMaxDeg: scalar(behavior.driftMaxDeg), driftRmsDeg: scalar(behavior.driftRmsDeg),
    frameRateMaxDps: scalar(behavior.frameRateMaxDps), frameRateRmsDps: scalar(behavior.frameRateRmsDps),
    accelAlignRmsDeg: scalar(behavior.accelAlignRmsDeg), accelAlignMaxDeg: scalar(behavior.accelAlignMaxDeg),
    accel: counts(behavior.accel), mag: counts(behavior.mag),
  };
}
const compactParameter = ({ control: { min, max, step }, search }: TuningParameterSpec): TuningParameterSpec =>
  ({ control: { min, max, step }, search: { min: search.min, max: search.max } });

export function buildAiTuningSummary(task: TuningTask, result: TuningDone, round?: AiRoundInfo): AiTuningSummary {
  if (!task || !result) throw new Error("缺少调参任务或结果");
  const limitedAi = task.estimator === "comp" || task.estimator === "kalman";
  if (task.estimator === "kalman" && task.policy.id !== KALMAN_AI_TUNING_POLICY.id) throw new Error("ESKF v1 暂只支持本地对照，不发送 AI 摘要");
  if (limitedAi) {
    const parsed = parseTuningTask(task);
    if (!parsed.ok) throw new Error(parsed.error);
    task = parsed.value;
    if (result.mode !== "exploratory" || result.holdout.length || result.acceptance !== null) throw new Error("留出已使用，不能继续发送 AI 摘要");
    if (result.evaluation !== task.evaluation) throw new Error("AI 摘要评价模式与任务不符");
  }
  if (round && (!Object.values({ index: round.index, total: round.total, requestsUsed: round.requestsUsed, requestLimit: round.requestLimit,
      candidatesUsed: round.candidatesUsed, candidateLimit: round.candidateLimit }).every(Number.isSafeInteger) ||
      round.index < 1 || round.index > round.total || round.total < 1 || round.total > 8 ||
      round.requestsUsed < 0 || round.requestsUsed > round.requestLimit || round.candidatesUsed < 0 || round.candidatesUsed > round.candidateLimit ||
      limitedAi && (round.total !== 2 || round.requestLimit !== 2 || round.candidateLimit !== 8 ||
        round.index !== round.requestsUsed + 1 || round.candidatesUsed > round.requestsUsed * 4 ||
        round.candidatesUsed !== result.search.filter(item => item.candidate.origin === "ai").length))) {
    throw new Error("多轮状态非法");
  }
  const { estimator } = task;
  const base = effectiveBaselineValues(task);
  if (!base.ok) throw new Error(base.error);
  if (limitedAi) {
    const frozen = task;
    const sim = frozen.simulation;
    const seeds = sim ? simulationSeedDependent(frozen.baseConfig) ? sim.searchSeeds : sim.searchSeeds.slice(0, 1) : [];
    const expected = frozen.source === "simulation" ? sim!.scenarios.flatMap(scenario => seeds.map(seed => `${scenario}/${seed}`)) : ["选参日志/-1"];
    const checkRuns = (runs: TuningRunRecord[], values: TuningValues, origin: "baseline" | "search"): void => {
      const remaining = new Set(expected);
      if (runs.length !== expected.length) throw new Error("AI 摘要选参证据不完整");
      for (const record of runs) {
        if (record.origin !== origin || record.run.termination.reason !== "completed" || !remaining.delete(`${record.scenario}/${record.seed}`) || candidateKey(record.values) !== candidateKey(values)) {
          throw new Error("AI 摘要拒绝非选参证据或留出混入");
        }
        const config = applyTuningValues(frozen.baseConfig, values, frozen.estimator);
        if (frozen.source !== "simulation") {
          const stats = (record.run as RecordedRunResult).recordedStats, ref = frozen.datasets!.search;
          if (!stats || stats.estimator !== frozen.estimator || stats.reference !== ref.reference ||
              stats.frames !== ref.frameCount || stats.consumedFrames !== ref.frameCount || Math.abs(stats.durationSec - ref.durationSec) > 1e-6) {
            throw new Error("AI 摘要日志选参证据不符");
          }
        }
        if (!tuningRunConfigMatches(config, frozen.source, record)) throw new Error("AI 摘要运行配置违反冻结任务");
      }
    };
    checkRuns(result.baseline, base.value, "baseline");
    const grid = generateGrid({ ...frozen, budget: { maxCandidates: 12 } }), seen = new Set<string>();
    if (!grid.ok || result.search.length < grid.value.length || result.search.length > frozen.budget.maxCandidates ||
        result.search.length - grid.value.length > 8) throw new Error("AI 摘要网格或预算非法");
    for (const [index, item] of result.search.entries()) {
      const candidate = item.candidate;
      const accepted = acceptCandidate(frozen, candidate.proposed, candidate.origin, seen);
      if (!accepted.ok || !accepted.value || candidateKey(accepted.value.effective) !== candidateKey(candidate.effective) ||
          (index < grid.value.length ? candidate.origin !== "grid" || candidateKey(candidate.effective) !== candidateKey(grid.value[index].effective) : candidate.origin !== "ai")) {
        throw new Error("AI 摘要候选来源非法");
      }
      seen.add(candidateKey(candidate.effective));
      checkRuns(item.runs, candidate.effective, "search");
    }
  }
  const compactRun = ({ scenario, seed, run }: TuningRunRecord) => ({
    case: scenario, seed, termination: run.termination.reason,
    metrics: compactMetrics(run, estimator, task.source), behavior: task.source === "recorded-imu" ? compactBehavior(run, estimator) : null,
  });
  const data: Record<string, unknown> = task.source === "simulation"
    ? {
        source: "simulation", scenarios: task.simulation?.scenarios ?? [],
        searchSeeds: task.simulation?.searchSeeds ? [...task.simulation.searchSeeds] : [], captureCompleteness: "not-applicable",
        ...(task.estimator === "kalman" ? {
          durationSec: task.baseConfig.durationSec, steadyFromSec: task.baseConfig.steadyFromSec ?? task.baseConfig.durationSec * 0.6,
          magEnabled: task.baseConfig.estimators.kalman.magEnabled,
          gateMode: task.baseConfig.estimators.kalman.kalmanGate,
          covarianceResetEnabled: task.baseConfig.estimators.kalman.kalmanResetCov,
        } : {}),
      }
    : {
        source: "recorded-imu",
        search: task.datasets?.search ? {
          sha256: task.datasets.search.sha256, frameCount: task.datasets.search.frameCount,
          durationSec: task.datasets.search.durationSec, reference: task.datasets.search.reference,
          imuCalibrated: task.datasets.search.imuCalibrated,
        } : null,
        captureCompleteness: "unknown",
      };
  return {
    schema: 1,
    estimator,
    source: task.source,
    evaluation: task.evaluation,
    objective: { minImprovementDeg: task.minImprovementDeg, maxErrorDeg: task.maxErrorDeg ?? null },
    parameters: Object.fromEntries(tuningKeys(estimator).map(key => [key, compactParameter(task.parameters[key]!)])) as unknown as TuningTask["parameters"],
    baseline: { ...base.value, runs: result.baseline.map(compactRun) },
    data,
    search: result.search.map(({ candidate: { effective, origin }, runs }) => {
      const keys = tuningKeys(estimator);
      if (!keys.every(key => finite(effective[key])) || Object.keys(effective).some(key => !keys.includes(key as TuningParameter))) throw new Error("AI 摘要候选与任务算法不符");
      const candidate = { ...Object.fromEntries(keys.map(key => [key, effective[key]])) as TuningValues, origin };
      return { candidate, runs: runs.map(compactRun) };
    }),
    ...(round ? { round: { index: round.index, total: round.total, requestsUsed: round.requestsUsed, requestLimit: round.requestLimit,
      candidatesUsed: round.candidatesUsed, candidateLimit: round.candidateLimit } } : {}),
    ...(estimator === "comp" ? { parameterMeaning: {
      alpha: "α：融合速率，单位 s⁻¹，不是 0–1 权重。入带起点单位 s，稳态误差波动 σ 单位 °；只在有姿态真值时评价，排序仍用当前评价目标。",
    } } : {}),
    ...(estimator === "kalman" ? { parameterMeaning: {
      gyroNoiseDps: "Q σ：陀螺过程噪声标准差，输入单位 °/s；先转 rad/s，再以 σ²·dt 注入姿态协方差。不是 Q 方差，也不是传感器真值噪声。",
      obsNoise: "R σ：归一化重力方向观测的无量纲标准差，R=σ² I；磁方向 σ=max(2σ,0.04)。不是原始加速度或磁场单位，也不是 R 方差。",
    } } : {}),
    restrictions: [
      "只含选参集；最终留出指标、原始 IMU、设备标识和文件名未发送。",
      "AI 建议必须本地复算后由用户决定；不得把建议文本当作实测改进。",
      task.evaluation === "diagnostic"
        ? "行为诊断没有物理真值，不得推断姿态精度赢家。"
        : "结论只适用于本摘要记录的数据与工况。",
      ...(estimator === "comp" ? [
        "只调整 alpha：2 轮，每轮最多 4 个，AI 累计最多 8 个，总候选最多 20 个。其余参数与开关冻结；最终仅验证一组锁定值，留出后停止追加。",
        "入带起点与稳态误差波动需姿态真值；α 增大可能加快纠偏，也可能放大观测噪声。",
      ] : []),
      ...(estimator === "kalman" ? [
        "NIS/NEES 均值均附各自有效样本 n；NIS 为门控前统计，含拒绝观测；无样本为 null/0。仅作诊断，不是严格卡方一致性验收。",
        ...(task.source === "recorded-imu" ? ["日志没有零偏真值，不报告零偏 NEES；姿态 NEES 需要外部姿态参考。"] : []),
        ...(task.evaluation === "physical" ? ["固定验收：改善≥max(0.02°,基线×5%)；每工况退化≤max(0.05°,基线×10%)；逐试次峰值退化≤max(1°,基线×20%)；基线已收敛时不可退为未收敛。"] : []),
        "只可追加 origin=ai 的两项噪声 σ：2 轮，每轮最多 4 个，AI 累计最多 8 个，总候选最多 20 个；其余参数/开关冻结。最终仅验证一组锁定值，留出后停止追加。",
      ] : []),
      ...(round ? [`当前为第 ${round.index}/${round.total} 轮；累计请求 ${round.requestsUsed}/${round.requestLimit}，累计候选 ${round.candidatesUsed}/${round.candidateLimit}。`] : []),
    ],
  };
}

export function serializeAiSummary(summary: AiTuningSummary): string {
  return JSON.stringify(summary, null, 2);
}
