/**
 * 真实 IMU 日志的无 DOM 复算：复用生产 SolveLoop、估计器、校准与真值插值。
 * 完整喂入源帧，仅统计所选估计器；不修改日志，不把算法输出当物理真值。
 */
import { applyAccelCalibration } from "./accelcal";
import { applyMagCalibration } from "./magcal";
import { initialAttitudeOf, type ExperimentConfig } from "./experiment-config";
import { applyTuning } from "./tuning";
import { DEG, qAngleBetween, qConj, qMul, type Quat, type V3 } from "./quat";
import { monotonicTimelineMs, type ReplayFrame } from "./replay";
import { MetricAccumulator, type EstimatorRunMetrics, type HeadlessRunResult, type RunTermination } from "./runner";
import { SolveLoop } from "./solve-loop";
import { TruthTrack } from "./truth-track";
import type { TuningEstimator } from "./tuning-spec";
import { KalmanEstimator, createEstimators } from "../estimators";

export interface RecordedDataset {
  id: string;
  sha256: string;
  role: "search" | "holdout";
  frames: ReplayFrame[];
  /** 解析器是否读到了文件末尾；false 时禁止整段评分。 */
  parseComplete: boolean;
  /** 文件声明；null = 未声明，按原始读数处理。 */
  imuCalibrated: boolean | null;
  hasTruth: boolean;
  rejectedRows: number;
}

export interface ObservationCounts {
  applied: number;
  rejected: number;
  invalid: number;
  unobserved: number;
}
export interface RecordedBehavior {
  /** 相对所选估计器首个有效姿态的最大/RMS 变化，度；静止模式只说明本段稳定性。 */
  driftMaxDeg: number;
  driftRmsDeg: number;
  /** 所选估计器相邻源帧姿态的变化率，度/秒。 */
  frameRateMaxDps: number;
  frameRateRmsDps: number;
  /** 加计预测重力与实测方向的夹角（生产遥测 alignErrorDeg）。 */
  accelAlignRmsDeg: number;
  accelAlignMaxDeg: number;
  accel: ObservationCounts;
  mag: ObservationCounts;
  truthSamples: number;
}
export interface RecordedRunStats {
  /** schema=1 的旧 Mahony 报告没有此字段。 */
  estimator?: TuningEstimator;
  frames: number;
  consumedFrames: number;
  substeps: number;
  /** 旧报告可缺省；新运行 null 表示没有执行解算，用于复核日志稳态窗口。 */
  firstSolveSec?: number | null;
  durationSec: number;
  maxSubstepSec: number;
  alignmentCount: number;
  droppedFrames: number;
  /** 解析器拒收的关键列缺失/非有限行；不等于已被静默补 0。 */
  rejectedRows: number;
  reference: "external" | "none";
  behavior: RecordedBehavior;
}
export interface RecordedRunResult extends HeadlessRunResult {
  recordedStats: RecordedRunStats;
}
interface Hooks {
  shouldCancel?: () => boolean;
  /** 每处理多少源帧让出一次；只影响调度。 */
  framesPerSlice?: number;
  onProgress?: (done: number, total: number) => void;
}

const finiteVec = (value: unknown): value is V3 =>
  Array.isArray(value) && value.length === 3 && value.every(item => typeof item === "number" && Number.isFinite(item));
const validQuat = (q: Quat | undefined): q is Quat =>
  Boolean(q && [q.w, q.x, q.y, q.z].every(Number.isFinite) &&
    Math.abs(Math.hypot(q.w, q.x, q.y, q.z) - 1) < 1e-6);

function validateDataset(dataset: RecordedDataset): void {
  if (!dataset || typeof dataset !== "object" || Array.isArray(dataset)) throw new Error("日志数据集必须是普通对象");
  if (!/^[0-9a-f]{64}$/.test(dataset.sha256)) throw new Error("日志 SHA-256 非法");
  if (dataset.role !== "search" && dataset.role !== "holdout") throw new Error("日志角色非法");
  if (dataset.imuCalibrated !== null && typeof dataset.imuCalibrated !== "boolean") throw new Error("日志校准语义非法");
  if (!Array.isArray(dataset.frames) || dataset.frames.length < 20) throw new Error("日志至少需要 20 帧");
  if (!dataset.parseComplete) throw new Error("日志未完整解析，拒绝整段评分");
  if (!Number.isSafeInteger(dataset.rejectedRows) || dataset.rejectedRows < 0) throw new Error("拒绝行计数非法");
  let truthRows = 0;
  for (const [index, frame] of dataset.frames.entries()) {
    if (!frame || !Number.isFinite(frame.tMs) || !finiteVec(frame.gyroDps) || !finiteVec(frame.accelMs2) || !finiteVec(frame.magUt)) {
      throw new Error(`第 ${index + 1} 帧含非有限/缺失读数`);
    }
    if (frame.qTrue) {
      if (!validQuat(frame.qTrue)) throw new Error(`第 ${index + 1} 帧真值四元数非法`);
      truthRows++;
    }
  }
  if (dataset.hasTruth && truthRows !== dataset.frames.length) throw new Error("真值只覆盖部分帧，拒绝整段物理评分");
  if (!dataset.hasTruth && truthRows > 0) throw new Error("真值声明与帧内容不一致");
  const timeline = monotonicTimelineMs(dataset.frames.map(frame => frame.tMs));
  const duration = (timeline[timeline.length - 1] ?? 0) - (timeline[0] ?? 0);
  if (!(duration > 0)) throw new Error("日志有效时长必须大于 0");
}

const identity = (v: V3): V3 => [...v] as V3;
function calibrationChain(config: ExperimentConfig, calibrated: boolean) {
  if (calibrated) return { mag: identity, accel: identity };
  const magCal = config.magCalibrationApplied ? config.magCalibration ?? null : null;
  const accelCal = config.accelCalibrationApplied ? config.accelCalibration ?? null : null;
  return {
    mag: (raw: V3): V3 => applyMagCalibration(raw, magCal),
    accel: (raw: V3): V3 => applyAccelCalibration(raw, accelCal),
  };
}

export async function runRecordedExperiment(
  configIn: ExperimentConfig,
  dataset: RecordedDataset,
  hooks: Hooks = {},
  estimator: TuningEstimator = "mahony",
): Promise<RecordedRunResult> {
  validateDataset(dataset);
  const config = structuredClone(configIn);
  const timeline = monotonicTimelineMs(dataset.frames.map(frame => frame.tMs));
  const first = timeline[0] as number;
  const durationSec = (timeline[timeline.length - 1] as number - first) / 1000;
  const estimators = createEstimators();
  for (const estimator of estimators) applyTuning(estimator, config.estimators[estimator.id as keyof typeof config.estimators]);
  const q0 = initialAttitudeOf(config);
  for (const estimator of estimators) estimator.reset(q0);
  const selected = estimators.find(item => item.id === estimator);
  if (!selected) throw new Error(`${estimator} 估计器缺失`);
  const truth = new TruthTrack();
  const accumulator = new MetricAccumulator({
    plannedEndSec: durationSec,
    steadyFromSec: config.steadyFromSec ?? null,
    trackSteadySpread: estimator === "comp",
  });
  accumulator.setReservoirSeed((config.seed ^ 0x9e3779b9) >>> 0);
  if (selected instanceof KalmanEstimator) {
    selected.trackNumericalHealth = true;
    const reset = selected.reset.bind(selected);
    selected.reset = initial => {
      // 粗对准在 onSolve 前清零本步诊断，先锁存真实故障；其余步仍由累计器收集。
      accumulator.numericalFaults += selected.numericalFaults;
      reset(initial);
    };
  }
  const events: HeadlessRunResult["events"] = [];
  const chain = calibrationChain(config, dataset.imuCalibrated === true);
  let canceled = false;
  let consumedFrames = 0;
  let substeps = 0;
  let maxSubstepSec = 0;
  let firstSolveSec: number | null = null;
  let lastSolveSec: number | null = null;
  let truthSamples = 0;
  let qRef: Quat | null = null;
  let driftMax = 0;
  let driftSumSq = 0;
  let driftN = 0;
  let accelAlignMax = 0;
  let accelAlignSumSq = 0;
  let accelAlignN = 0;
  const accelCounts: ObservationCounts = { applied: 0, rejected: 0, invalid: 0, unobserved: 0 };
  const magCounts: ObservationCounts = { applied: 0, rejected: 0, invalid: 0, unobserved: 0 };
  const countState = (counts: ObservationCounts, state: string | undefined): void => {
    if (state === "applied") counts.applied++;
    else if (state === "rejected") counts.rejected++;
    else if (state === "invalid") counts.invalid++;
    else counts.unobserved++;
  };
  let frameRateMax = 0;
  let frameRateSumSq = 0;
  let frameRateN = 0;
  let previousQ: Quat | null = null;
  let previousT = NaN;
  let currentHasMag = true;
  const solveLoop = new SolveLoop({
    estimators,
    solveRateHz: 0,
    calibrate: {
      // 日志已声明 calibrated 时整链旁路；缺磁帧也不进入硬铁/软铁修正。
      mag: raw => currentHasMag ? chain.mag(raw) : [0, 0, 0],
      accel: raw => chain.accel(raw),
    },
    magEnabled: config.estimators.comp.magEnabled,
    autoCoarseAlign: config.autoCoarseAlign !== false,
    onAlign: event => events.push({ t: event.t, type: "align", estimator: "all" }),
    onSolve: ctx => {
      substeps++;
      maxSubstepSec = Math.max(maxSubstepSec, ctx.dt);
      firstSolveSec ??= ctx.t;
      lastSolveSec = ctx.t;
      const reference = dataset.hasTruth ? truth.at(ctx.t) : null;
      if (reference) {
        truthSamples++;
        accumulator.add(qAngleBetween(selected.q, reference) * DEG, qMul(reference, qConj(selected.q)), ctx.t);
      } else {
        accumulator.observe(ctx.t);
      }
      if (selected instanceof KalmanEstimator) accumulator.addKalmanDiagnostics(selected, ctx.t, reference ?? undefined);
      if (selected.telemetry.detail.gateMode === 1) accumulator.gateRejects++;
      if (!qRef) qRef = { ...selected.q };
      const drift = qAngleBetween(qRef, selected.q) * DEG;
      driftMax = Math.max(driftMax, drift);
      driftSumSq += drift * drift;
      driftN++;
      const align = selected.telemetry.detail.alignErrorDeg;
      if (Number.isFinite(align)) {
        accelAlignMax = Math.max(accelAlignMax, align);
        accelAlignSumSq += align * align;
        accelAlignN++;
      }
      countState(accelCounts, selected.telemetry.accelState);
      countState(magCounts, selected.telemetry.magState);
    },
    onFrame: () => { truth.commit(); consumedFrames++; },
  });
  solveLoop.reset();
  const framesPerSlice = Number.isFinite(hooks.framesPerSlice) ? Math.max(1, Math.floor(hooks.framesPerSlice!)) : 8;
  for (let index = 0; index < dataset.frames.length; index++) {
    if (hooks.shouldCancel?.()) { canceled = true; break; }
    const frame = dataset.frames[index] as ReplayFrame;
    currentHasMag = frame.hasMag;
    const tSec = ((timeline[index] as number) - first) / 1000;
    const dtSec = index === 0 ? 0 : tSec - ((timeline[index - 1] as number) - first) / 1000;
    const sample = {
      gyro: frame.gyroDps.map(value => value * Math.PI / 180) as V3,
      accel: [...frame.accelMs2] as V3,
      mag: currentHasMag ? [...frame.magUt] as V3 : [0, 0, 0] as V3,
    };
    truth.push(tSec, frame.qTrue ?? null);
    if (!solveLoop.enqueueFrame(sample, dtSec, tSec)) throw new Error(`第 ${index + 1} 帧无法进入解算队列`);
    // 0dt 首帧也要提交真值；长空洞分片处理，取消时不把半帧算作消费完成。
    do {
      solveLoop.drain(0.05, 128);
      if (solveLoop.pendingSec > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (hooks.shouldCancel?.()) { canceled = true; break; }
      }
    } while (solveLoop.pendingSec > 0);
    if (canceled) break;
    const q = selected.q;
    if (previousQ && tSec > previousT) {
      const rate = qAngleBetween(previousQ, q) * DEG / (tSec - previousT);
      frameRateMax = Math.max(frameRateMax, rate);
      frameRateSumSq += rate * rate;
      frameRateN++;
    }
    previousQ = { ...q };
    previousT = tSec;
    hooks.onProgress?.(index + 1, dataset.frames.length);
    if ((index + 1) % framesPerSlice === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  canceled ||= hooks.shouldCancel?.() === true;
  const completed = !canceled && consumedFrames === dataset.frames.length && solveLoop.pendingSec === 0;
  const processedT = completed ? durationSec : Math.max(Number.isFinite(previousT) ? previousT : 0, lastSolveSec ?? 0);
  // 无真值时仅 Kalman 保留诊断行：误差 n=0/NaN，不能参与物理评分。
  const metrics: EstimatorRunMetrics[] = dataset.hasTruth || selected instanceof KalmanEstimator
    ? [accumulator.summary(selected, config.steadyFromSec ?? null, completed)]
    : [];
  const finalQuats: Record<string, Quat> = {};
  for (const estimator of estimators) finalQuats[estimator.id] = { ...estimator.q };
  const termination: RunTermination = {
    reason: completed ? "completed" : "cancelled",
    requestedEndSec: durationSec,
    endSec: processedT,
    lastSolveSec,
    pendingTailSec: 0,
    ...(completed ? {} : { cancelledAtSec: processedT }),
  };
  return {
    config,
    window: { startSec: 0, endSec: processedT },
    metrics,
    finalQuats: finalQuats as HeadlessRunResult["finalQuats"],
    events,
    termination,
    recordedStats: {
      estimator,
      frames: dataset.frames.length,
      consumedFrames,
      substeps,
      firstSolveSec,
      durationSec,
      maxSubstepSec,
      alignmentCount: events.filter(event => event.type === "align").length,
      droppedFrames: 0,
      rejectedRows: dataset.rejectedRows,
      reference: dataset.hasTruth ? "external" : "none",
      behavior: {
        driftMaxDeg: driftMax,
        driftRmsDeg: driftN ? Math.sqrt(driftSumSq / driftN) : NaN,
        frameRateMaxDps: frameRateMax,
        frameRateRmsDps: frameRateN ? Math.sqrt(frameRateSumSq / frameRateN) : NaN,
        accelAlignRmsDeg: accelAlignN ? Math.sqrt(accelAlignSumSq / accelAlignN) : NaN,
        accelAlignMaxDeg: accelAlignN ? accelAlignMax : NaN,
        accel: { ...accelCounts },
        mag: { ...magCounts },
        truthSamples,
      },
    },
  };
}
