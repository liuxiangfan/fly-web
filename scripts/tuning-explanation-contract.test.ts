/** ESKF 解释与锁定的数值契约；运行：npx tsx scripts/tuning-explanation-contract.test.ts。 */
import assert from "node:assert/strict";
import test from "node:test";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { qId } from "../src/core/quat";
import type { EstimatorRunMetrics, HeadlessRunResult } from "../src/core/runner";
import {
  assessKalmanCandidate, selectLockedCandidate, type KalmanCandidateAssessment, type TuningPair,
  type TuningSelection,
} from "../src/core/tuning-score";
import type { KalmanValues } from "../src/core/tuning-spec";

const BASE: KalmanValues = { gyroNoiseDps: 2, obsNoise: 0.005 };
const VALUES: KalmanValues = { gyroNoiseDps: 0.01, obsNoise: 1 };
const channels = [
  ["neesThetaMean", "neesAttCount", "steadyNeesAttMean", "steadyNeesAttCount"],
  ["neesBiasMean", "neesBiasCount", "steadyNeesBiasMean", "steadyNeesBiasCount"],
  ["nisAccelMean", "nisAccelCount", "steadyNisAccelMean", "steadyNisAccelCount"],
  ["nisMagMean", "nisMagCount", "steadyNisMagMean", "steadyNisMagCount"],
] as const;

// 沿用 tuning-kalman-contract 的完整 run 形状，但独立构造，不导入其测试/Worker。
function metric(steadyRmse: number, n: number, steadyN = n * 0.7): EstimatorRunMetrics {
  const row: EstimatorRunMetrics = {
    id: "kalman", label: "ESKF", n, mean: steadyRmse * 0.8, rmse: steadyRmse,
    max: Math.max(3, steadyRmse * 2), p50: steadyRmse * 0.7, p95: steadyRmse * 1.5, steadyRmse,
    tiltRmse: steadyRmse, yawRmse: 0, convergedAt: 1, gateRejects: 0,
    steadyFromSec: 6, steadyMode: "exact", numericalHealthChecked: true,
    numericalFaults: 0, covarianceResets: 0, nisAccelRejectedCount: 0, nisMagRejectedCount: 0,
  };
  for (const [mean, count, steadyMean, steadyCount] of channels) {
    row[mean] = 3; row[count] = n; row[steadyMean] = 3; row[steadyCount] = steadyN;
  }
  return row;
}
function run(steadyRmse: number, scenario: string, seed: number, n: number, values: KalmanValues): HeadlessRunResult {
  const config = defaultExperimentConfig();
  Object.assign(config, { scenario, seed, durationSec: 20, steadyFromSec: 6, solveRateHz: n / 20, autoCoarseAlign: false });
  Object.assign(config.estimators.kalman, { enabled: true, magEnabled: true, params: { ...values } });
  return {
    config, seed, window: { startSec: 0, endSec: 20 }, metrics: [metric(steadyRmse, n)],
    finalQuats: { pure: qId(), comp: qId(), mahony: qId(), madg: qId(), kalman: qId() }, events: [],
    termination: { reason: "completed", requestedEndSec: 20, endSec: 20, lastSolveSec: 20, pendingTailSec: 0 },
  };
}
function pair(baseline: number, candidate: number, scenario = "hover", seed = 1, n = 2000): TuningPair {
  return { scenario, seed, baseline: run(baseline, scenario, seed, n, BASE), candidate: run(candidate, scenario, seed, n, VALUES) };
}
const kalman = (result: HeadlessRunResult): EstimatorRunMetrics => {
  const row = result.metrics.find(item => item.id === "kalman");
  assert.ok(row, "合成 run 必须有 Kalman 指标行");
  return row;
};
function close(actual: number | null, expected: number, label: string): void {
  assert.equal(typeof actual, "number", label);
  assert.ok(Math.abs(actual! - expected) < 1e-13, `${label}：预期 ${expected}，实际 ${actual}`);
}
function means(check: KalmanCandidateAssessment, baseline: number, candidate: number, improvement: number): void {
  close(check.baselineRmse, baseline, "工况等权基线 RMSE");
  close(check.candidateRmse, candidate, "工况等权候选 RMSE");
  close(check.improvementDeg, improvement, "固定策略的最小改善量");
}
function noCompleteMeans(check: KalmanCandidateAssessment): void {
  assert.equal(check.baselineRmse, null, "缺证据不得把剩余试次的基线均值冒充完整均值");
  assert.equal(check.candidateRmse, null, "缺证据不得显示完整候选均值");
  assert.equal(check.improvementDeg, null, "缺证据不得从部分基线推导完整改善门槛");
}
function selection(pairs: readonly TuningPair[], kind: TuningSelection["kind"], delta: number | null, minimum = 0.02): TuningSelection {
  const selected = selectLockedCandidate([{ values: VALUES, pairs }], minimum, undefined, "physical", "kalman");
  assert.equal(selected.kind, kind, selected.reason);
  assert.deepEqual(selected.candidate, kind === "locked" ? VALUES : null);
  if (delta === null) assert.equal(selected.deltaMeanDeg, null);
  else close(selected.deltaMeanDeg, delta, "锁定判定的手算 Δ");
  return selected;
}
function insufficient(pairs: readonly TuningPair[], reason: RegExp): void {
  const check = assessKalmanCandidate(pairs);
  noCompleteMeans(check);
  const selected = selection(pairs, "insufficient", null);
  assert.ok(check.evidenceProblem, "证据不足必须解释原因");
  assert.match(check.evidenceProblem, reason, "解释必须指出实际缺失的证据");
  assert.match(selected.reason, reason, "锁定拒绝原因必须保留同一证据问题");
}
function noMag(result: HeadlessRunResult): void {
  Object.assign(kalman(result), {
    nisMagMean: NaN, nisMagCount: 0, steadyNisMagMean: NaN, steadyNisMagCount: 0, nisMagRejectedCount: 0,
  });
}

// 下列预期值均独立写明；不从生产 policy 读取阈值，也不另写一套排序/评分器。
test("先平均工况内试次，再工况等权；样本数和重复试次不能增加权重", () => {
  const pairs = [
    pair(2, 1, "hover", 11, 2000),
    pair(10, 7, "violent", 21, 10000), pair(10, 7, "violent", 22, 10000), pair(10, 7, "violent", 23, 10000),
  ];
  // (2+10)/2=6，(1+7)/2=4；试次均值为 5.5，样本加权候选均值为 6.625，均不适用。
  const check = assessKalmanCandidate(pairs);
  means(check, 6, 4, 0.3);
  assert.equal(check.evidenceProblem, null); assert.equal(check.rejection, null);
  selection(pairs, "locked", -2);
});

test("各试次误差不同时，工况内也按试次等权；不同样本量不改变解释", () => {
  const pairs = [pair(2, 1, "hover", 1, 2000), pair(6, 3, "hover", 2, 10000), pair(10, 7, "violent", 3, 2000)];
  // hover=4→2，violent=10→7；总体=7→4.5，改善 2.5，门槛 0.35。
  const check = assessKalmanCandidate(pairs);
  means(check, 7, 4.5, 0.35);
  assert.equal(check.rejection, null);
  selection(pairs, "locked", -2.5);
});

test("改善门槛的基线同样工况等权，不能用试次数量放大 5% 门槛", () => {
  const pairs = [pair(0.2, 0.19, "hover"), ...Array.from({ length: 5 }, (_, i) => pair(10, 9.5, "violent", i + 2))];
  // 等权=5.1→4.845，恰好改善 0.255；按试次算基线会得到 8.3666…，门槛过大。
  const check = assessKalmanCandidate(pairs);
  means(check, 5.1, 4.845, 0.255);
  assert.equal(check.rejection, null);
  selection(pairs, "locked", -0.255);
});

for (const [baseline, candidate, required] of [[0.2, 0.18, 0.02], [0.4, 0.38, 0.02], [2, 1.9, 0.1]]) {
  test(`改善 max(0.02°,5%)，基线 ${baseline}°：边界及 1e-12 容差内外`, () => {
    for (const [offset, kind] of [[0, "locked"], [5e-13, "locked"], [2e-12, "keep-baseline"], [1e-6, "keep-baseline"]] as const) {
      const pairs = [pair(baseline, candidate + offset)];
      const check = assessKalmanCandidate(pairs);
      means(check, baseline, candidate + offset, required);
      assert.equal(check.evidenceProblem, null); assert.equal(check.rejection, null, "改善不足不伪装为硬约束退化");
      // 调用方的 0/100 都不能改冻结策略。
      for (const minimum of [0, 100]) {
        const selected = selection(pairs, kind, -required + offset, minimum);
        if (kind === "keep-baseline") assert.match(selected.reason, /未达到最小改善量/);
      }
    }
  });
}

for (const [baseline, candidate, limit] of [[0.2, 0.25, 0.05], [2, 2.2, 0.2]]) {
  test(`工况退化 max(0.05°,10%)，基线 ${baseline}°：整体改善不能掩盖超限`, () => {
    for (const [offset, kind] of [[0, "locked"], [5e-13, "locked"], [2e-12, "keep-baseline"], [1e-6, "keep-baseline"]] as const) {
      const pairs = [pair(baseline, candidate + offset), pair(10, 1, "violent", 2)];
      const check = assessKalmanCandidate(pairs);
      assert.equal(check.evidenceProblem, null);
      assert.ok(check.worstScenario);
      assert.equal(check.worstScenario.scenario, "hover");
      close(check.worstScenario.deltaDeg, limit + offset, "最差工况的实际退化");
      close(check.worstScenario.limitDeg, limit, "工况上限");
      if (kind === "locked") {
        assert.equal(check.rejection, null);
        selection(pairs, kind, (limit + offset - 9) / 2);
      } else {
        assert.match(check.rejection!, /hover.*稳态 RMSE 退化/);
        assert.match(selection(pairs, kind, null).reason, /hover.*稳态 RMSE 退化/);
      }
    }
  });
}

test("工况限制看该工况的试次平均，单试次 RMSE 退化不等于工况超限", () => {
  const pairs = [pair(2, 2.5, "hover", 1), pair(2, 1.9, "hover", 2), pair(10, 1, "violent", 3)];
  const check = assessKalmanCandidate(pairs);
  // hover=2→2.2，退化 0.2 达标；总体=6→1.6。
  means(check, 6, 1.6, 0.3);
  assert.equal(check.rejection, null);
  assert.equal(check.worstScenario?.scenario, "hover");
  close(check.worstScenario!.deltaDeg, 0.2, "工况平均退化");
  selection(pairs, "locked", -4.4);
});

test("最差工况按距各自上限的余量选择，不能只取最大原始 Δ", () => {
  const pairs = [pair(0.2, 0.24, "hover"), pair(10, 10.5, "violent", 2), pair(10, 1, "manual", 3)];
  const check = assessKalmanCandidate(pairs);
  // hover 距 0.05 上限仅余 0.01；violent 虽退化 0.5，但距 1° 上限仍余 0.5。
  assert.equal(check.worstScenario?.scenario, "hover");
  close(check.worstScenario!.deltaDeg, 0.04, "最接近上限的工况 Δ");
  close(check.worstScenario!.limitDeg, 0.05, "该工况自己的门槛");
  assert.equal(check.rejection, null);
  selection(pairs, "locked", -2.82);
});

for (const [baselinePeak, candidatePeak, limit] of [[3, 4, 1], [10, 12, 2]]) {
  test(`逐试次峰值 max(1°,20%)，基线峰值 ${baselinePeak}°：不许平均掩盖且保留 seed`, () => {
    for (const [offset, kind] of [[0, "locked"], [5e-13, "locked"], [2e-12, "keep-baseline"], [1e-6, "keep-baseline"]] as const) {
      const pairs = [pair(2, 1, "hover", 17), pair(2, 0.5, "hover", 18)];
      kalman(pairs[0].baseline).max = baselinePeak; kalman(pairs[0].candidate).max = candidatePeak + offset;
      kalman(pairs[1].baseline).max = baselinePeak; kalman(pairs[1].candidate).max = baselinePeak - 1;
      const check = assessKalmanCandidate(pairs);
      means(check, 2, 0.75, 0.1);
      assert.ok(check.worstPeak);
      assert.equal(check.worstPeak.scenario, "hover"); assert.equal(check.worstPeak.seed, 17);
      close(check.worstPeak.deltaDeg, limit + offset, "该次峰值退化");
      close(check.worstPeak.limitDeg, limit, "该次峰值门槛");
      if (kind === "locked") {
        assert.equal(check.rejection, null); selection(pairs, kind, -1.25);
      } else {
        assert.match(check.rejection!, /hover.*17.*峰值退化/);
        assert.match(selection(pairs, kind, null).reason, /hover.*17.*峰值退化/);
      }
    }
  });
}

test("最差峰值也按各自余量选择，较大原始峰值 Δ 未必最接近超限", () => {
  const pairs = [pair(2, 1, "hover", 17), pair(2, 1, "violent", 18)];
  kalman(pairs[0].baseline).max = 3; kalman(pairs[0].candidate).max = 3.9;
  kalman(pairs[1].baseline).max = 20; kalman(pairs[1].candidate).max = 23;
  const check = assessKalmanCandidate(pairs);
  assert.equal(check.worstPeak?.scenario, "hover"); assert.equal(check.worstPeak?.seed, 17);
  close(check.worstPeak!.deltaDeg, 0.9, "峰值 Δ"); close(check.worstPeak!.limitDeg, 1, "峰值门槛");
  assert.equal(check.rejection, null); selection(pairs, "locked", -1);
});

test("入带丢失逐试次计数：包括基线 t=0；双方未入带或候选更晚入带不算丢失", () => {
  const pairs = Array.from({ length: 5 }, (_, i) => pair(2, 1, "hover", i + 1));
  kalman(pairs[0].candidate).convergedAt = null;
  kalman(pairs[1].baseline).convergedAt = 0; kalman(pairs[1].candidate).convergedAt = null;
  kalman(pairs[2].baseline).convergedAt = null; kalman(pairs[2].candidate).convergedAt = null;
  kalman(pairs[3].baseline).convergedAt = null;
  kalman(pairs[4].candidate).convergedAt = 2;
  const check = assessKalmanCandidate(pairs);
  means(check, 2, 1, 0.1);
  assert.equal(check.baselineConverged, 3); assert.equal(check.candidateConverged, 2);
  assert.equal(check.convergenceLost, 2); assert.equal(check.evidenceProblem, null);
  assert.match(check.rejection!, /2 个试次.*基线已入带.*候选未入带/);
  assert.match(selection(pairs, "keep-baseline", null).reason, /2 个试次.*基线已入带.*候选未入带/);
});

test("双方均未入带时，不额外编造硬约束拒绝", () => {
  const pairs = [pair(2, 1)];
  kalman(pairs[0].baseline).convergedAt = null; kalman(pairs[0].candidate).convergedAt = null;
  const check = assessKalmanCandidate(pairs);
  assert.equal(check.baselineConverged, 0); assert.equal(check.candidateConverged, 0);
  assert.equal(check.convergenceLost, 0); assert.equal(check.rejection, null);
  selection(pairs, "locked", -1);
});

test("相对改善通过不保证所有试次入带或绝对精度，解释必须保留实际入带数量", () => {
  const pairs = [pair(40, 28.96, "violent"), pair(2, 1, "hover", 2)];
  kalman(pairs[0].baseline).convergedAt = null; kalman(pairs[0].candidate).convergedAt = null;
  const check = assessKalmanCandidate(pairs);
  // 基线=(40+2)/2=21，候选=(28.96+1)/2=14.98，改善 6.02，门槛 1.05。
  means(check, 21, 14.98, 1.05);
  assert.equal(check.baselineConverged, 1); assert.equal(check.candidateConverged, 1);
  assert.equal(check.convergenceLost, 0); assert.equal(check.rejection, null);
  selection(pairs, "locked", -6.02);
});

test("没有配对运行：解释缺证据，完整均值、最差工况与峰值均为空", () => {
  const check = assessKalmanCandidate([]);
  insufficient([], /没有配对运行/);
  assert.equal(check.worstScenario, null); assert.equal(check.worstPeak, null);
  assert.equal(check.baselineConverged, 0); assert.equal(check.candidateConverged, 0);
  assert.equal(check.convergenceLost, 0); assert.equal(check.rejection, null);
});

for (const side of ["baseline", "candidate"] as const) {
  test(`${side} 取消：说明运行未完成，不能用另一完整工况显示完整均值`, () => {
    const bad = pair(2, 1, "violent", 42), result = bad[side];
    result.window.endSec = 10;
    result.metrics = [metric(kalman(result).steadyRmse, 1000, 400)];
    result.termination = { reason: "cancelled", requestedEndSec: 20, endSec: 10, lastSolveSec: 10, pendingTailSec: 0, cancelledAtSec: 10 };
    const pairs = [pair(2, 1), bad];
    insufficient(pairs, /运行未完整完成/);
    assert.match(assessKalmanCandidate(pairs).evidenceProblem!, /violent.*42/);
  });

  test(`${side} 未做健康检查：零故障计数也不能冒充已检查且健康`, () => {
    for (const checked of [false, undefined]) {
      const bad = pair(2, 1, "violent", 42);
      kalman(bad[side]).numericalHealthChecked = checked;
      const pairs = [pair(2, 1), bad];
      insufficient(pairs, /未执行数值健康检查/);
      assert.match(assessKalmanCandidate(pairs).evidenceProblem!, /violent.*42/);
    }
  });

  for (const key of ["numericalFaults", "covarianceResets"] as const) {
    test(`${side}.${key} 非零：有故障/恢复的结果不得展示为完整健康均值`, () => {
      const bad = pair(2, 1, "violent", 42); kalman(bad[side])[key] = 1;
      insufficient([pair(2, 1), bad], /数值故障或异常恢复/);
    });
  }

  for (const [, , mean, count] of channels.slice(0, 3)) {
    test(`${side}.${count} 缺稳态证据：完整均值不可由其余好结果补齐`, () => {
      const bad = pair(2, 1, "violent", 42);
      Object.assign(kalman(bad[side]), { [mean]: NaN, [count]: 0 });
      insufficient([pair(2, 1), bad], /NIS\/NEES.*有效样本不足/);
    });
  }

  test(`${side} 冻结磁开但零磁样本：不足原因必须明确指向磁证据`, () => {
    const bad = pair(2, 1, "violent", 42); noMag(bad[side]);
    insufficient([pair(2, 1), bad], /磁|NIS\s*Mag/i);
  });

  test(`${side} 磁关却曾有磁观测：全程证据不能代替缺失的稳态磁证据`, () => {
    const bad = pair(2, 1, "violent", 42);
    for (const result of [bad.baseline, bad.candidate]) { result.config.estimators.kalman.magEnabled = false; noMag(result); }
    Object.assign(kalman(bad[side]), { nisMagMean: 3, nisMagCount: 600 }); // 仅启动段 6 秒有磁证据。
    insufficient([pair(2, 1), bad], /磁|NIS\s*Mag/i);
  });
}

test("磁关闭且全程无磁样本：允许磁诊断 NaN/0，不要求磁证据", () => {
  const pairs = [pair(2, 1)];
  for (const result of [pairs[0].baseline, pairs[0].candidate]) { result.config.estimators.kalman.magEnabled = false; noMag(result); }
  const check = assessKalmanCandidate(pairs);
  means(check, 2, 1, 0.1);
  assert.equal(check.evidenceProblem, null); assert.equal(check.rejection, null);
  selection(pairs, "locked", -1);
});

test("NIS/NEES 量值仅诊断；健康且计数完整时，大值不能改变 RMSE 排名或解释", () => {
  const pairs = [pair(2, 1)], before = assessKalmanCandidate(pairs);
  for (const [mean, , steadyMean] of channels) {
    kalman(pairs[0].candidate)[mean] = 1e12; kalman(pairs[0].candidate)[steadyMean] = 1e12;
  }
  assert.deepEqual(assessKalmanCandidate(pairs), before);
  selection(pairs, "locked", -1);
});

test("缺证据发生在同一工况的一个试次时，也不能展示该工况剩余试次的完整均值", () => {
  const pairs = [pair(2, 1, "hover", 1), pair(6, 3, "hover", 2)];
  kalman(pairs[1].candidate).numericalHealthChecked = false;
  insufficient(pairs, /未执行数值健康检查/);
});

test("解释与锁定均不修改输入；重复调用保持同一解释与锁定候选", () => {
  const pairs = [pair(2, 1), pair(10, 7, "violent", 2)], before = structuredClone(pairs);
  const first = assessKalmanCandidate(pairs);
  selection(pairs, "locked", -2);
  assert.deepEqual(assessKalmanCandidate(pairs), first);
  assert.deepEqual(pairs, before);
});
