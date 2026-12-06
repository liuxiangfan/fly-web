/** 预先声明的验收配置；工况、种子与阈值均不由实测结果反推。 */
import { defaultExperimentConfig, type ExperimentConfig } from "../../src/core/experiment-config";
import type { ImuParams } from "../../src/core/imu";
import { TUNING_SCHEMA, tuningSeedGroups, type KalmanTuningTask, type KalmanValues } from "../../src/core/tuning-spec";

export function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// 独立于生产常量写明固定门槛，防止测试与实现一起放宽。
export const POLICY = freeze({
  id: "kalman-two-noise/v1", durationSec: 20, searchSeedCount: 3, holdoutSeedCount: 8,
  grid: { gyroNoiseDps: 4, obsNoise: 3 }, maxCandidates: 12,
  ranges: { gyroNoiseDps: { min: 0.01, max: 2 }, obsNoise: { min: 0.005, max: 1 } },
  improvement: { absoluteDeg: 0.02, baselineFraction: 0.05 },
  scenarioRegression: { absoluteDeg: 0.05, baselineFraction: 0.1 },
  peakRegression: { absoluteDeg: 1, baselineFraction: 0.2 },
  frozen: "all-other-parameters-and-switches", ranking: "scenario-equal-steady-rmse",
  incompleteOrUnstable: "insufficient", convergence: "reject-baseline-converged-candidate-unconverged",
  consistency: "diagnostic-only", covarianceReset: "preserve-and-record",
} as const);
export const SEEDS = freeze(tuningSeedGroups(23122, "kalman"));
export const POOR_BASE: KalmanValues = freeze({ gyroNoiseDps: 2, obsNoise: 0.005 });
export const POSITIVE_BEST: KalmanValues = freeze({ gyroNoiseDps: 0.01, obsNoise: 1 });

export interface RobustnessCase { caseId: string; description: string; config: ExperimentConfig }
function makeCase(caseId: string, scenario: string, description: string, imu: Partial<ImuParams> = {}, magEnabled = true): RobustnessCase {
  const config = defaultExperimentConfig();
  Object.assign(config, { seed: 23122, scenario, durationSec: 20, solveRateHz: 100, steadyFromSec: 6,
    autoCoarseAlign: false, initialAttitude: { kind: "level" }, manualTargetDeg: [0, 0, 0] });
  Object.assign(config.imu, { gyroBiasDps: 0.35, gyroWalkDps: 0.01, gyroNoiseDps: 0.2,
    linAccel: 0, vibration: 0, accelNoise: 0.1, magNoise: 0.8 }, imu);
  config.estimators.kalman.magEnabled = magEnabled;
  return { caseId, description, config };
}

// 同一运动可有不同 IMU/磁开关；评分分组必须使用 caseId 而非 config.scenario。
export const CASES = freeze([
  makeCase("manual-noisy", "manual", "含噪静止与零偏游走", { gyroNoiseDps: 0.4, accelNoise: 0.4 }),
  makeCase("pitch-slow", "pitch", "俯仰摆动"),
  makeCase("hover", "hover", "缓倾与悬停微扰", { linAccel: 0.6, vibration: 0.1 }),
  makeCase("roll-cycle", "roll360", "20 秒内重复 360 度横滚", { linAccel: 0.2 }),
  makeCase("constant-accel", "constantAccel", "运动学一致的恒加速平动"),
  makeCase("coordinated-turn", "coordinatedTurn", "运动学一致的协调转弯"),
  makeCase("composite-mag-disturbed", "composite", "复合机动与交变磁扰/硬铁", { linAccel: 1, vibration: 0.2, disturbMag: 0.7, hardIron: 0.2 }),
  makeCase("hover-mag-off", "hover", "磁关闭的悬停", { linAccel: 0.6, vibration: 0.1 }, false),
]);

// 保留已有 task()/真实 Worker 正例的全部数值设置，单独验证可推荐能力。
const positive = makeCase("poor-baseline-positive", "manual", "已有劣基线正例", {
  gyroBiasDps: 0, gyroWalkDps: 0, gyroNoiseDps: 0.2, accelNoise: 1, magNoise: 0.8,
});
positive.config.estimators.kalman.kalmanResetCov = true;
positive.config.estimators.kalman.params = { gyroNoiseDps: POOR_BASE.gyroNoiseDps, obsNoise: POOR_BASE.obsNoise };
export const POSITIVE = freeze(positive);

export function taskFor(config: ExperimentConfig): KalmanTuningTask {
  return freeze({
    schema: TUNING_SCHEMA, estimator: "kalman", source: "simulation", evaluation: "physical",
    baseConfig: structuredClone(config), policy: structuredClone(POLICY),
    parameters: {
      gyroNoiseDps: { control: { min: 0.01, max: 2, step: 0.01 }, search: { min: 0.01, max: 2 } },
      obsNoise: { control: { min: 0.005, max: 1, step: 0.005 }, search: { min: 0.005, max: 1 } },
    },
    simulation: { scenarios: [config.scenario], ...structuredClone(SEEDS) },
    budget: { maxCandidates: 12 }, minImprovementDeg: 0.02,
  });
}

export const OUTAGES = freeze([
  { id: "accel-missing", accel: true, mag: false },
  { id: "mag-missing", accel: false, mag: true },
  { id: "both-missing", accel: true, mag: true },
]);
export const GAP = freeze({ fromSec: 8, toSec: 12, recoveryFromSec: 18, recoveryRmseDeg: 2 });
