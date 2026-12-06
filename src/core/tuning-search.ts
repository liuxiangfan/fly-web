/** 固定顺序的网格；有效值相同的候选只运行一次。 */
import { acceptCandidate, candidateKey, effectiveBaselineValues, tuningSearchTicks, kalmanGridProposals, KALMAN_AI_TUNING_POLICY, TUNING_PARAMETERS, type EffectiveCandidate, type ComplementaryTuningTask, type MadgwickTuningTask, type TuningOrigin, type TuningProposal, type TuningResult, type TuningTask } from "./tuning-spec";

type MahonyCounts = Record<(typeof TUNING_PARAMETERS)[number], number>;
function gridValue({ min, max }: { min: number; max: number }, index: number, count: number): number {
  if (count <= 1) return min;
  return min > 0 ? Math.exp(Math.log(min) + (Math.log(max) - Math.log(min)) * index / (count - 1)) : min + (max - min) * index / (count - 1);
}

function singleParameterGrid(task: MadgwickTuningTask | ComplementaryTuningTask): TuningResult<TuningProposal[]> {
  const baseline = effectiveBaselineValues(task);
  if (!baseline.ok) return baseline;
  const key = task.estimator === "comp" ? "alpha" : "beta";
  const spec = task.parameters[key]!;
  const { min, step } = spec.control;
  const [first, last] = tuningSearchTicks(spec);
  const baselineTick = Math.round((baseline.value[key]! - min) / step);
  const skip = baselineTick >= first && baselineTick <= last;
  const available = last - first + 1 - Number(skip);
  const count = Math.min(12, task.budget.maxCandidates, available);
  if (count === 0) return { ok: true, value: [] };
  const at = (rank: number): number => min + (first + rank + Number(skip && first + rank >= baselineTick)) * step;
  const range = { min: at(0), max: at(available - 1) };
  // 正增益用对数等距覆盖数量级；按控件刻度取最近点，保留足够刻度供后续点，避免舍入撞点。
  let previous = -1;
  return { ok: true, value: Array.from({ length: count }, (_, i) => {
    const desiredTick = Math.round((gridValue(range, i, count) - min) / step);
    const desiredRank = desiredTick - first - Number(skip && desiredTick > baselineTick);
    previous = Math.min(available - count + i, Math.max(previous + 1, desiredRank));
    return { [key]: at(previous) };
  }) };
}

export function gridProposals(task: TuningTask, counts: MahonyCounts = { kp: 6, ki: 6 }): TuningResult<TuningProposal[]> {
  if (task.estimator === "kalman") {
    // v2 的累计预算不扩展网格；两版均保持 4×3，再排除基线与量化重合值。
    return { ok: true, value: kalmanGridProposals(task) };
  }
  if (task.estimator !== "mahony") return singleParameterGrid(task);
  for (const key of TUNING_PARAMETERS) if (!Number.isSafeInteger(counts[key]) || counts[key] < 1 || counts[key] > 32) return { ok: false, error: `${key} 网格点数必须是 1–32 的整数` };
  const axes = TUNING_PARAMETERS.map(key => {
    const spec = task.parameters[key];
    if (key === "ki" && spec.search.min === 0) {
      const positive = { min: spec.control.step, max: spec.search.max };
      return [0, ...Array.from({ length: Math.max(1, counts[key] - 1) }, (_, i) => gridValue(positive, i, Math.max(1, counts[key] - 1)))];
    }
    return Array.from({ length: counts[key] }, (_, i) => gridValue(spec.search, i, counts[key]));
  });
  const proposals: TuningProposal[] = [];
  for (const kp of axes[0]) for (const ki of axes[1]) proposals.push({ kp, ki });
  return { ok: true, value: proposals };
}

export function generateFromProposals(task: TuningTask, proposals: readonly TuningProposal[], origin: TuningOrigin = "grid"): TuningResult<EffectiveCandidate[]> {
  if (task.estimator === "kalman" && task.policy.id === KALMAN_AI_TUNING_POLICY.id && origin === "ai" &&
      proposals.length > KALMAN_AI_TUNING_POLICY.ai.candidatesPerRound) return { ok: false, error: "Kalman v2 每轮 AI 候选最多 4 组" };
  const accepted: EffectiveCandidate[] = [];
  const seen = new Set<string>();
  for (const proposed of proposals) {
    const result = acceptCandidate(task, proposed, origin, seen);
    if (!result.ok) {
      // 固定网格超出预算时截断，而不是让整个任务失败；用户/AI 显式超限仍由 accept 报错。
      if (origin === "grid" && seen.size >= task.budget.maxCandidates && result.error.includes("预算")) continue;
      return result;
    }
    if (result.value) {
      seen.add(candidateKey(result.value.effective));
      accepted.push(result.value);
    }
  }
  return { ok: true, value: accepted };
}

/** count 指每轴建议点数；预算按量化后且不同于基线的有效候选计。 */
export function generateGrid(task: TuningTask, counts?: MahonyCounts): TuningResult<EffectiveCandidate[]> {
  const proposals = gridProposals(task, counts);
  return proposals.ok ? generateFromProposals(task, proposals.value) : proposals;
}
