import type { Quat, V3 } from "../core/quat";
import { qConj, qFromEuler, qId, qIntegrate, qMul, qNorm, qRot, qRotInv, qSlerp, qToEuler } from "../core/quat";
import { MAG_WORLD_NED } from "../core/imu";
import type { ObservationState } from "../core/observability";

/**
 * 估计器内部量（玻璃盒可视化用）。
 * 约定：全部机体系；重力方向向量不归一化到单位长度时,length 字段说明实际模长；
 * 角速度单位 rad/s，显示层再转 °/s。
 */
export interface EstimatorTelemetry {
  /** 本帧实际用于积分的总角速度（纯积分 = 陀螺，融合 = 陀螺 + 修正） */
  rate: V3;
  /** 原始陀螺输入（未经修正），供对比「修正量」 */
  rawGyro: V3;
  /** 算法附加的修正角速度 = rate − rawGyro（纯积分恒为 0） */
  correction: V3;
  /** 预测重力方向（机体系）：当前姿态认为「下」在哪里，Rᵀ(q)·ẑ */
  predictedGravity: V3;
  /** 实测重力方向（机体系）：加计测得的「下」方向；‖a‖≈0 时置 [0,0,0] */
  measuredGravity: V3;
  /** 加计模长（m/s²），供 UI 判断受扰/失效 */
  accelNorm: number;
  /** 加计是否可信（‖a‖ 偏离 g 不超过 35%） */
  accelValid: boolean;
  /** 磁力计是否可信（‖m‖ 偏离期望场强不超过 40%）；magEnabled=false 时恒 false */
  magValid: boolean;
  /** 本帧重力观测是否**实际通过门控并成功应用**（比 accelValid 更接近“用了没有”） */
  accelAccepted?: boolean;
  /** 本帧磁观测是否实际通过门控并成功应用 */
  magAccepted?: boolean;
  /**
   * 本帧加计观测状态（F-03 显式语义，由估计器自己给出，UI 不猜）：
   * 纯积分 `not-applicable`；固定增益算法区分 applied/rejected/invalid/disabled/unrecorded；
   * 卡尔曼沿用 accelAccepted 与拒绝码的既有语义。
   */
  accelState?: ObservationState;
  /** 本帧磁观测状态，语义同 accelState */
  magState?: ObservationState;
  /** 与 accelState 配套的稳定原因码；`null` 表示没有可报告的额外原因 */
  accelReasonCode?: string | null;
  /** 与 magState 配套的稳定原因码 */
  magReasonCode?: string | null;
  /** 算法专属细节（互补：权重与两路倾角；Mahony：P/I 占比；Madgwick：残差），任意结构 */
  detail: Record<string, number>;
}

/** 供四个估计器复用的空遥测（数值框显示占位） */
export function emptyTelemetry(): EstimatorTelemetry {
  return {
    rate: [0, 0, 0],
    rawGyro: [0, 0, 0],
    correction: [0, 0, 0],
    predictedGravity: [0, 0, 0],
    measuredGravity: [0, 0, 0],
    accelNorm: 0,
    accelValid: false,
    magValid: false,
    // 尚未执行 update：不伪造“已应用/未应用”，用显式未记录状态占位。
    accelState: "unrecorded",
    magState: "unrecorded",
    accelReasonCode: "not-recorded",
    magReasonCode: "not-recorded",
    detail: {},
  };
}

/** 纯积分的占位遥测：两个观测通道都“本来就不适用”，不是 disabled/rejected */
function pureTelemetry(): EstimatorTelemetry {
  const t = emptyTelemetry();
  t.accelState = "not-applicable";
  t.magState = "not-applicable";
  t.accelReasonCode = "no-correction-channel";
  t.magReasonCode = "no-correction-channel";
  return t;
}

/** 磁修正形态（Mahony / Madgwick 共有）：
 *  - `yaw`：只用磁场约束偏航（本装置最初的简化，见文档「磁力计与 MARG」）
 *  - `full`：完整磁场向量 + 磁倾角补偿参考场（Madgwick 2011 / Mahony 2008 的标准做法） */
export type MagMode = "yaw" | "full";

/** 可选的 Mahony 单子步诊断；仅显式挂 sink 时产生，供教材手算与生产值对照。 */
export interface MahonyStepSnapshot {
  dt: number;
  qInput: Quat;
  qFinal: Quat;
  gyro: V3;
  predictedGravity: V3;
  measuredGravity: V3;
  /** 候选重力叉积；拒绝帧也只作几何说明，不代表已应用。 */
  gravityCross: V3;
  /** 实际进入积分/P/I 的合成误差；拒绝时为零。 */
  appliedError: V3;
  magMode: MagMode;
  /** 本步执行了磁场强度检查；是否采用看 magContribution，缺列看源帧 hasMag。 */
  magEvaluated: boolean;
  magContribution: V3 | null;
  eIntBefore: V3;
  eIntAfter: V3;
  iScale: number;
  kp: number;
  ki: number;
  kP: number;
  pTerm: V3;
  iTerm: V3;
  omega: V3;
  accelUsed: boolean;
  wouldReject: boolean;
  forceAccept: boolean;
}

export interface Estimator {
  id: "truth" | "pure" | "comp" | "mahony" | "madg" | "kalman";  label: string;
  color: string;
  q: Quat;
  /** 最近一帧 update() 填充的内部量（玻璃盒可视化只读） */
  telemetry: EstimatorTelemetry;
  /** magEnabled=true 时启用磁力计（MARG），偏航由磁场约束 */
  magEnabled: boolean;
  update(gyro: V3, accel: V3, mag: V3, dt: number): void;
  /**
   * 重置到初始状态。initial 缺省 = 单位姿态（水平）；传入非单位姿态即
   * 「初始姿态偏差」演示——观察各算法从错误初值收敛到观测（初始对准的逆过程）。
   */
  reset(initial?: Quat): void;
  /** 可调参数快照（A/B 对比用）：键名各算法不同（α / Kp,Ki / β / Q,R） */
  getParams(): Record<string, number>;
  setParams(p: Record<string, number>): void;
  /**
   * 复制**运行期状态**（姿态之外的历史）：A/B 的 online-fork 模式用。
   * 配置（参数/门控阈值/磁形态）由调用方另行复制；这里只管 q、积分器、门控历史、协方差与零偏。
   */
  copyRuntimeFrom?(other: Estimator): void;
}

/**
 * 启动增益 ramp（Fusion 库同款思想）：reset 后 RAMP_SEC 秒内把修正增益从
 * RAMP_BOOST 倍线性降回 1 倍——初始姿态偏差大时快速「拉」到观测，之后恢复
 * 用户整定的稳态增益。只放大比例/梯度修正，不放大积分项（避免暂态 windup）。
 */
const RAMP_SEC = 2.5;
const RAMP_BOOST = 6;
function rampK(age: number, enabled: boolean): number {
  return enabled && age < RAMP_SEC ? 1 + (RAMP_BOOST - 1) * (1 - age / RAMP_SEC) : 1;
}

/**
 * 加速度计观测门控（互补/Mahony/Madgwick，卡尔曼用自己的 40° 新息门控）：
 * ① 幅度门控——‖a‖ 偏离 g 超 `gateMagPct`（默认 35%，线加速度沿重力分量/自由落体）；
 * ② 方向门控——实测方向与预测重力夹角超过 `gateDeg`（默认 20°）——垂直于重力的污染
 *    对范数只有二阶影响（4 m/s² 侧向 → 范数仅偏 8%），幅度门控看不见它，
 *    Fusion 库同样以方向拒绝为主手段。
 * 启动 ramp 期间（Fusion 同款语义）两类拒绝都关闭——初始偏差演示里的收敛
 * 正需要「硬拉」，此时拒绝会把估计卡死在错误姿态上。
 *
 * 两个阈值都是**实例字段**（`gateDeg` / `gateMagPct`），面板滑块可实时改：
 * 阈值太松污染穿堂而过，太紧正常机动被误拒——这条 U 形权衡本身就是教学点。
 */
export const ACCEL_GATE_DEG = 20;
export const ACCEL_GATE_MAG_PCT = 0.35;
function accelGateActive(gateOn: boolean, rampEnabled: boolean, age: number): boolean {
  return gateOn && !(rampEnabled && age < RAMP_SEC);
}

/* --------------------------------------------------------------------------
   观测拒绝的**滞回恢复**（Fusion 库同款思想）
   -------------------------------------------------------------------------- */

/** 统计窗口（秒）与窗口内分桶数 */
const GATE_WIN_SEC = 5;
const GATE_BUCKETS = 20;
const GATE_BUCKET_SEC = GATE_WIN_SEC / GATE_BUCKETS;
/** 窗口内拒绝时间占比超此值 → 判定「估计已经跑偏」，开启恢复窗 */
const GATE_RECOVER_RATIO = 0.9;
/** 恢复窗时长（秒）：期间无条件放行观测，把姿态拉回观测后再交还门控 */
const GATE_RECOVER_SEC = 1.5;
/** 窗口内至少积累这么多秒才有统计意义 */
const GATE_MIN_SAMPLES_SEC = GATE_WIN_SEC * 0.8;

/**
 * 门控的状态机（每估计器一份）：
 *
 *   正常（0）──窗口拒绝占比 > 90%，且恢复开关已开──▶ 恢复（2，1.5 s 无条件放行）──▶ 正常
 *        └──本帧被拒──▶ 拒绝（1）
 *
 * 为什么需要它：纯阈值门控在阈值边界会**抖振**——同一段机动里观测一帧收一帧拒，
 * 估计在「信观测」与「信陀螺」之间来回横跳。而真正的危险场景（传感器装反、器件故障）
 * 会让观测被长时间连续拒绝，此时陀螺零偏照常累积、估计越跑越偏，门控却因为
 * 「反正观测不可信」永远不松口。工业库（Fusion）的做法是：拒绝太久就承认
 * 「可能是我自己偏了」，主动放行一段时间重新收敛。这就是滞回。
 *
 * **默认关闭**（`gateRecovery = false`），因为它是双刃剑：持续单向线加速度（协调转弯）
 * 同样会触发恢复窗，于是被污染的观测被放进来、姿态反而被拉偏——本装置的
 * 「方向门控救场」实验要的正是「拒绝到底」。因此做成显式开关，两种行为都能在面板上
 * 当场对照（这本身就是一个值得讲的工程取舍）。
 */
class GateRecovery {
  private rej = new Float64Array(GATE_BUCKETS);
  private tot = new Float64Array(GATE_BUCKETS);
  private acc = 0;
  private idx = 0;
  /** > 0 表示恢复窗剩余秒数 */
  recovering = 0;
  /** 上一次判定的窗口拒绝占比（遥测/教学读数） */
  ratio = 0;

  /** 每帧调用：传入「按纯阈值本帧是否该拒」，返回「是否应当强制放行」 */
  step(dt: number, wouldReject: boolean, gateOn: boolean, recoveryEnabled: boolean): boolean {
    if (this.recovering > 0) {
      this.recovering = Math.max(0, this.recovering - dt);
      this.ratio = 1;
      return true;
    }
    this.acc += dt;
    this.tot[this.idx] += dt;
    if (wouldReject) this.rej[this.idx] += dt;
    while (this.acc >= GATE_BUCKET_SEC) {
      this.acc -= GATE_BUCKET_SEC;
      this.idx = (this.idx + 1) % GATE_BUCKETS;
      this.rej[this.idx] = 0;
      this.tot[this.idx] = 0;
    }
    let r = 0;
    let t = 0;
    for (let i = 0; i < GATE_BUCKETS; i++) {
      r += this.rej[i];
      t += this.tot[i];
    }
    this.ratio = t > 1e-9 ? r / t : 0;
    if (recoveryEnabled && gateOn && t >= GATE_MIN_SAMPLES_SEC && this.ratio > GATE_RECOVER_RATIO) {
      this.recovering = GATE_RECOVER_SEC;
      this.rej.fill(0);
      this.tot.fill(0);
      this.acc = 0;
      return true;
    }
    return false;
  }

  /** 状态码：0 正常 / 1 本帧拒绝 / 2 恢复窗（供玻璃盒读数与曲线标注） */
  mode(wouldReject: boolean): number {
    if (this.recovering > 0) return 2;
    return wouldReject ? 1 : 0;
  }

  reset(): void {
    this.rej.fill(0);
    this.tot.fill(0);
    this.acc = 0;
    this.idx = 0;
    this.recovering = 0;
    this.ratio = 0;
  }

  /** 运行期快照（A/B online-fork 用）：包含拒绝窗口与恢复窗剩余时间 */
  snapshot(): { rej: number[]; tot: number[]; acc: number; idx: number; recovering: number; ratio: number } {
    return {
      rej: [...this.rej],
      tot: [...this.tot],
      acc: this.acc,
      idx: this.idx,
      recovering: this.recovering,
      ratio: this.ratio,
    };
  }

  restore(s: ReturnType<GateRecovery["snapshot"]>): void {
    for (let i = 0; i < GATE_BUCKETS; i++) {
      this.rej[i] = s.rej[i] ?? 0;
      this.tot[i] = s.tot[i] ?? 0;
    }
    this.acc = s.acc;
    this.idx = s.idx;
    this.recovering = s.recovering;
    this.ratio = s.ratio;
  }
}

/* --------------------------------------------------------------------------
   完整 MARG 的磁参考场构造（磁倾角补偿）
   -------------------------------------------------------------------------- */

/**
 * 由**当前姿态 + 磁测量本身**构造世界系参考磁场 b = [0, bx, 0, bz]。
 *
 * 这是 Madgwick 2011 报告与 Mahony MARG 的标准做法，也是本装置曾经的简化版
 * （「磁只约束偏航」）与文献实现的**唯一实质性差别**：
 *
 *   1. 把机体系磁测量旋到世界系：h = q ⊗ m ⊗ q⁻¹
 *   2. 丢掉水平面内的 y 分量（世界 y = 东）：bx = √(hx² + hy²)，bz = hz
 *   3. 归一化成单位参考场 b
 *
 * 第 2 步就是「磁倾角补偿」：参考场与**实测场具有相同的倾角**，于是磁场误差里
 * 「倾角不一致」的成分被结构性地消掉了（硬铁/软铁造成的倾角畸变不再被误读成
 * 姿态误差），磁场只在偏航上说话——而且不再需要外部的磁场参考常量。
 * 只用「倾斜补偿磁航向取一个 yaw 角」的简化版做不到这一点，还额外依赖欧拉角。
 */
function magReferenceFromMeasurement(q: Quat, m: V3): { bx: number; bz: number } {
  const h = qRot(q, m);
  const bx = Math.hypot(h[0], h[1]);
  const bz = h[2];
  const n = Math.hypot(bx, bz);
  if (!(n > 1e-9)) return { bx: 1, bz: 0 };
  return { bx: bx / n, bz: bz / n };
}

/** 世界磁场参考模长（μT），用于磁力计可信度判定 */
const MAG_REF = Math.hypot(MAG_WORLD_NED[0], MAG_WORLD_NED[1], MAG_WORLD_NED[2]);

/**
 * 倾斜补偿磁航向（弧度）：用加计给出的横滚/俯仰把机体系磁向量转到水平面，
 * 再取水平分量的航向角。这是 MARG 补偏航的标准做法——磁力计只能约束偏航，
 * 横滚/俯仰仍由加计提供。
 */
function tiltCompensatedYaw(roll: number, pitch: number, mx: number, my: number, mz: number): number {
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  // 把机体系磁向量经 R(roll)·R(pitch) 的逆变换转到水平系
  const mxH = mx * cp + my * sr * sp + mz * cr * sp;
  const myH = my * cr - mz * sr;
  return Math.atan2(-myH, mxH); // NED 约定：北=0，东=+90°
}

/** 磁力计可信判定：‖m‖ 偏离参考场强不超过 40% */
function magIsPlausible(m: V3): boolean {
  const n = Math.hypot(m[0], m[1], m[2]);
  return n > 1e-6 && Math.abs(n - MAG_REF) < 0.4 * MAG_REF;
}

/**
 * 粗对准（三段式初始对准第一段）：静止时由加计直接解出横滚/俯仰（AN4248 公式），
 * 磁力计经倾斜补偿补偏航——与互补滤波的观测公式完全同源。
 * 静止检测确认机体不动后调用，把明显漂移/带偏差的估计直接摆回观测姿态。
 */
export function coarseAlign(accel: V3, mag: V3, magEnabled: boolean): Quat {
  const norm = Math.hypot(accel[0], accel[1], accel[2]);
  if (norm < 1e-6) return qId();
  const ax = accel[0] / norm, ay = accel[1] / norm, az = accel[2] / norm;
  const roll = Math.atan2(ay, az);
  const pitch = Math.atan2(-ax, Math.hypot(ay, az));
  const yaw = magEnabled && magIsPlausible(mag)
    ? tiltCompensatedYaw(roll, pitch, mag[0], mag[1], mag[2])
    : 0;
  return qFromEuler(roll, pitch, yaw);
}

const G = 9.80665;

/**
 * 计算两根重力方向向量的夹角（度），任一为零向量返回 NaN。
 * 用 atan2 而非 acos 以避免小角度下的浮点精度问题。
 */
function angleBetweenDeg(a: V3, b: V3): number {
  const cross = Math.hypot(
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  );
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return Math.atan2(cross, dot) * (180 / Math.PI);
}

/** 1. 纯陀螺积分：q ← q ⊗ Δq(ω·dt)。无校正，零偏与噪声逐步累积 → 漂移 */
export class PureGyroEstimator implements Estimator {
  id = "pure" as const;
  label = "纯陀螺仪积分";
  color = "#f85149";
  q = qId();
  telemetry = pureTelemetry();
  magEnabled = false;
  update(gyro: V3, accel: V3, _mag: V3, dt: number): void {
    this.q = qIntegrate(this.q, gyro, dt);
    const { w, x, y, z } = this.q;
    // 遥测：correction 恒为零——这正是「漂移只增不减」的原因
    const norm = Math.hypot(accel[0], accel[1], accel[2]);
    this.telemetry = {
      rate: [gyro[0], gyro[1], gyro[2]],
      rawGyro: [gyro[0], gyro[1], gyro[2]],
      correction: [0, 0, 0],
      predictedGravity: [2 * (x * z - w * y), 2 * (w * x + y * z), 1 - 2 * x * x - 2 * y * y],
      measuredGravity: norm > 1e-6 ? [accel[0] / norm, accel[1] / norm, accel[2] / norm] : [0, 0, 0],
      accelNorm: norm,
      accelValid: Math.abs(norm - G) < 0.35 * G,
      magValid: false, // 纯积分无修正通道，磁力计对它无意义
      accelState: "not-applicable",
      magState: "not-applicable",
      accelReasonCode: "no-correction-channel",
      magReasonCode: "no-correction-channel",
      detail: { alignErrorDeg: angleBetweenDeg(this.telemetry.predictedGravity, this.telemetry.measuredGravity) },
    };
  }
  reset(initial?: Quat): void {
    this.q = initial ? { ...initial } : qId();
    this.telemetry = pureTelemetry();
  }
  copyRuntimeFrom(other: Estimator): void {
    this.q = { ...other.q };
  }
  getParams(): Record<string, number> {
    return {};
  }
  setParams(): void {
    /* 纯积分无参数 */
  }
}

/** 2. 互补滤波：陀螺积分提供高频，加计倾角提供低频，按 α 速率融合。偏航不可观，随陀螺漂移 */
export class ComplementaryEstimator implements Estimator {
  id = "comp" as const;
  label = "互补滤波";
  color = "#ffa657";
  q = qId();
  alpha = 1; // 加计融合速率（1/s）
  /** 启动增益 ramp 开关（自检 A/B 对照用）：reset 后 RAMP_SEC 秒内增益放大后线性衰减 */
  rampEnabled = true;
  /** 加速度计观测门控：幅度（‖a‖ 偏 g 超 gateMagPct）+ 方向（与预测重力夹角超 gateDeg）双重拒绝 */
  accelGate = true;
  /** 方向门控阈值（度）——面板可调 */
  gateDeg = ACCEL_GATE_DEG;
  /** 幅度门控阈值（相对 g 的比例）——面板可调 */
  gateMagPct = ACCEL_GATE_MAG_PCT;
  /** 滞回恢复窗开关（默认关，见 GateRecovery 注释）：拒绝太久是否自动放行 */
  gateRecovery = false;
  private gate = new GateRecovery();
  private age = 0;
  telemetry = emptyTelemetry();
  magEnabled = false;
  update(gyro: V3, accel: V3, mag: V3, dt: number): void {
    this.age += dt;
    const qGyro = qIntegrate(this.q, gyro, dt);
    const norm = Math.hypot(accel[0], accel[1], accel[2]);
    const accelValid = Math.abs(norm - G) < this.gateMagPct * G;
    const axN = norm > 1e-6 ? [accel[0] / norm, accel[1] / norm, accel[2] / norm] : [0, 0, 0];
    const { w: pw, x: px, y: py, z: pz } = qGyro;
    const predicted: V3 = [2 * (px * pz - pw * py), 2 * (pw * px + py * pz), 1 - 2 * px * px - 2 * py * py];
    const alignDeg = angleBetweenDeg(predicted, axN as V3);
    const gateActive = accelGateActive(this.accelGate, this.rampEnabled, this.age);
    const wouldReject = gateActive && !(accelValid && alignDeg < this.gateDeg);
    const forceAccept = this.gate.step(dt, wouldReject, gateActive, this.gateRecovery);
    const usable = norm > 1e-6 && (!wouldReject || forceAccept);
    if (!usable) {
      // 受扰（幅度/方向门控拦截）或近似自由落体：跳过加计修正——磁航向的倾斜补偿
      // 依赖可信姿态，一并跳过，本帧退化为纯陀螺仪积分
      this.q = qGyro;
      // 状态语义：模长退化 => invalid；有效观测被方向门控拒绝 => rejected；
      // 磁分支根本没执行（加计早退）=> unrecorded，不把“没评估”说成“磁测量退化”。
      let accelState: ObservationState;
      let accelReasonCode: string;
      if (!(norm > 1e-6) || !accelValid) {
        accelState = "invalid";
        accelReasonCode = !Number.isFinite(norm)
          ? "accel-norm-invalid"
          : norm <= 1e-6
            ? "accel-norm-zero"
            : "accel-norm-out-of-range";
      } else {
        accelState = "rejected";
        accelReasonCode = "gate-direction";
      }
      const magState: ObservationState = this.magEnabled ? "unrecorded" : "disabled";
      const magReasonCode = this.magEnabled ? "mag-not-evaluated" : "mag-disabled";
      this.telemetry = {
        rate: [gyro[0], gyro[1], gyro[2]],
        rawGyro: [gyro[0], gyro[1], gyro[2]],
        correction: [0, 0, 0],
        predictedGravity: predicted,
        measuredGravity: axN as V3,
        accelNorm: norm,
        accelValid,
        magValid: false,
        accelState,
        magState,
        accelReasonCode,
        magReasonCode,
        detail: { accelWeight: 0, alignErrorDeg: alignDeg, gateMode: this.gate.mode(wouldReject), rejectRatio: this.gate.ratio },
      };
      return;
    }
    const ax = accel[0] / norm, ay = accel[1] / norm, az = accel[2] / norm;
    const rollAcc = Math.atan2(ay, az);
    const pitchAcc = Math.atan2(-ax, Math.hypot(ay, az));
    // 偏航来源：IMU 模式沿用陀螺（加计看不出偏航）；MARG 模式用倾斜补偿磁航向
    let yaw: number;
    let yawMag: number | undefined;
    const magOk = this.magEnabled && magIsPlausible(mag);
    if (magOk) {
      const eAcc = qToEuler(qGyro); // 倾斜补偿用陀螺短时姿态（扰动最小）
      yawMag = tiltCompensatedYaw(eAcc.roll, eAcc.pitch, mag[0], mag[1], mag[2]);
      yaw = yawMag;
    } else {
      yaw = qToEuler(qGyro).yaw;
    }
    const qAcc = qFromEuler(rollAcc, pitchAcc, yaw);
    const wAcc = 1 - Math.exp(-this.alpha * rampK(this.age, this.rampEnabled) * dt);
    this.q = qSlerp(qGyro, qAcc, wAcc);

    const { w, x, y, z } = this.q;
    const euGyro = qToEuler(qGyro);
    // 走到这里说明加计分支真的执行了（门控关闭/ramp/恢复窗或观测通过）：
    // 模长异常仍标 invalid（观测本身不可信），但不再声称“被拒绝”。
    // FIX-03：只有有效增益（alpha·ramp·dt > 0）才把“已接受”升级为 applied；
    // alpha=0 时观测虽通过门控，本步修正量恒为零，如实报告 accepted-not-applied。
    const accelApplied = accelValid && wAcc > 0;
    const accelState: ObservationState = accelValid
      ? accelApplied ? "applied" : "accepted-not-applied"
      : "invalid";
    const accelReasonCode = accelValid
      ? accelApplied ? "applied" : "zero-gain"
      : "accel-norm-out-of-range";
    const magApplied = magOk && wAcc > 0;
    const magState: ObservationState = !this.magEnabled
      ? "disabled"
      : magOk
        ? magApplied ? "applied" : "accepted-not-applied"
        : "invalid";
    const magReasonCode = !this.magEnabled
      ? "mag-disabled"
      : magOk
        ? magApplied ? "applied" : "zero-gain"
        : "mag-norm-out-of-range";
    this.telemetry = {
      rate: [gyro[0], gyro[1], gyro[2]],
      rawGyro: [gyro[0], gyro[1], gyro[2]],
      // 互补没有显式角速度修正，用「本帧姿态被加计/磁拉动的角度 / dt」作为等效修正量
      correction: [
        wAcc * (rollAcc - euGyro.roll) / dt,
        wAcc * (pitchAcc - euGyro.pitch) / dt,
        yawMag !== undefined ? wAcc * (yaw - euGyro.yaw) / dt : 0,
      ],
      predictedGravity: [2 * (x * z - w * y), 2 * (w * x + y * z), 1 - 2 * x * x - 2 * y * y],
      measuredGravity: [ax, ay, az],
      accelNorm: norm,
      accelValid,
      magValid: magOk,
      accelState,
      magState,
      accelReasonCode,
      magReasonCode,
      detail: {
        accelWeight: wAcc,
        rollAccDeg: rollAcc * (180 / Math.PI),
        pitchAccDeg: pitchAcc * (180 / Math.PI),
        // 用本帧预测方向（qGyro），不能读 this.telemetry——那是上一帧的旧值（曾有一帧滞后）
        alignErrorDeg: angleBetweenDeg(predicted, [ax, ay, az]),
        gateMode: this.gate.mode(wouldReject),
        rejectRatio: this.gate.ratio,
        ...(yawMag !== undefined
          ? { yawMagDeg: yawMag * (180 / Math.PI), magEnabled: 1 }
          : { magEnabled: 0 }),
      },
    };
  }
  reset(initial?: Quat): void {
    this.q = initial ? { ...initial } : qId();
    this.age = 0;
    this.gate.reset();
    this.telemetry = emptyTelemetry();
  }
  copyRuntimeFrom(other: Estimator): void {
    const s = other as ComplementaryEstimator;
    this.q = { ...s.q };
    this.age = s.age;
    this.gate.restore(s.gate.snapshot());
  }
  getParams(): Record<string, number> {
    return { alpha: this.alpha };
  }  setParams(p: Record<string, number>): void {
    if (Number.isFinite(p.alpha)) this.alpha = p.alpha;
  }
}

/** 3. Mahony：加计方向 × 预测重力方向 = 误差，P/I 反馈修正角速度 */
export class MahonyEstimator implements Estimator {
  id = "mahony" as const;
  label = "Mahony";
  color = "#58a6ff";
  q = qId();
  kp = 1;
  ki = 0.05;
  /** 启动增益 ramp 开关：只放大比例项（Kp），不放大积分项（避免暂态 windup） */
  rampEnabled = true;
  /** 加速度计幅度门控：受扰时跳过整帧修正（比例/积分/磁误差都不注入） */
  accelGate = true;
  private eInt: V3 = [0, 0, 0];
  private age = 0;
  telemetry = emptyTelemetry();
  diagnostics?: (snapshot: MahonyStepSnapshot) => void;
  magEnabled = false;
  /** 磁修正形态：`yaw` = 只用 (m×m̂)_z 约束偏航（本装置最初的简化）；
   *  `full` = 完整磁场向量叉积 + 磁倾角补偿参考场（Mahony MARG 的标准做法） */
  magMode: MagMode = "yaw";
  /** 方向门控阈值（度）/ 幅度门控阈值（相对 g）——面板可调 */
  gateDeg = ACCEL_GATE_DEG;
  gateMagPct = ACCEL_GATE_MAG_PCT;
  /** 滞回恢复窗开关（默认关，见 GateRecovery 注释） */
  gateRecovery = false;
  private gate = new GateRecovery();
  update(gyro: V3, accel: V3, mag: V3, dt: number): void {
    this.age += dt;
    const capture = this.diagnostics;
    const qInput = capture ? { ...this.q } : null;
    const eIntBefore = capture ? [...this.eInt] as V3 : null;
    let gravityCross: V3 | null = null;
    let appliedError: V3 | null = null;
    let magContribution: V3 | null = null;
    let iScale = 1;
    const kP = this.kp * rampK(this.age, this.rampEnabled);
    const { w, x, y, z } = this.q;
    const norm = Math.hypot(accel[0], accel[1], accel[2]);
    let omega: V3 = [gyro[0], gyro[1], gyro[2]];
    const predicted: V3 = [2 * (x * z - w * y), 2 * (w * x + y * z), 1 - 2 * x * x - 2 * y * y];
    const measured: V3 = norm > 1e-6 ? [accel[0] / norm, accel[1] / norm, accel[2] / norm] : [0, 0, 0];
    if (capture) gravityCross = [
      measured[1] * predicted[2] - measured[2] * predicted[1],
      measured[2] * predicted[0] - measured[0] * predicted[2],
      measured[0] * predicted[1] - measured[1] * predicted[0],
    ];
    let pTerm: V3 = [0, 0, 0];
    let iTerm: V3 = [0, 0, 0];
    let iUsage = 0;
    let magOk = false;
    let yawMagDeg = NaN;
    const accelValid = Math.abs(norm - G) < this.gateMagPct * G;
    const alignDeg = angleBetweenDeg(predicted, measured);
    const gateActive = accelGateActive(this.accelGate, this.rampEnabled, this.age);
    const wouldReject = gateActive && !(accelValid && alignDeg < this.gateDeg);
    const forceAccept = this.gate.step(dt, wouldReject, gateActive, this.gateRecovery);
    let magErrMag = 0;
    const accelUsed = norm > 1e-6 && (!wouldReject || forceAccept);
    if (accelUsed) {
      const ax = measured[0], ay = measured[1], az = measured[2];
      const vx = predicted[0], vy = predicted[1], vz = predicted[2];
      // 误差 = 实测 × 预测（叉积）
      let ex = ay * vz - az * vy;
      let ey = az * vx - ax * vz;
      let ez = ax * vy - ay * vx;
      if (capture) gravityCross = [ex, ey, ez];

      magOk = this.magEnabled && magIsPlausible(mag);
      if (magOk) {
        const mn = Math.hypot(mag[0], mag[1], mag[2]);
        const magWeight = 0.5; // 两种模式都对单位向量叉积施加同一磁观测权重 k₂/k₁
        if (this.magMode === "full") {
          // 标准 MARG（Mahony 2008 的推广形式）：参考场由**测量本身**构造
          //（磁倾角补偿），误差取实测磁场与预测磁场的**完整向量叉积**——
          // 三个分量都参与修正，因此磁场也会修正倾角，而不是只拽偏航。
          const { bx, bz } = magReferenceFromMeasurement(this.q, mag);
          // 世界系参考场向量 = (bx, 0, bz)：北向水平分量 + 向下垂直分量（东向恒为 0）。
          // 不能写成 (0, bx, bz)——那是「东-下」平面，修正会被推错轴（实测：静态就偏 22°）。
          const mPred = qRotInv(this.q, [bx, 0, bz]);
          const mHat: V3 = [mag[0] / mn, mag[1] / mn, mag[2] / mn];
          const mex = mHat[1] * mPred[2] - mHat[2] * mPred[1];
          const mey = mHat[2] * mPred[0] - mHat[0] * mPred[2];
          const mez = mHat[0] * mPred[1] - mHat[1] * mPred[0];
          ex += magWeight * mex;
          ey += magWeight * mey;
          ez += magWeight * mez;
          if (capture) magContribution = [magWeight * mex, magWeight * mey, magWeight * mez];
          magErrMag = Math.hypot(mex, mey, mez);
        } else {
          // 简化版只取机体 Z 分量。固定参考场也以 μT 表示，叉积须除以两侧模长。
          const mPred = qRotInv(this.q, MAG_WORLD_NED);
          const mez = (mag[0] * mPred[1] - mag[1] * mPred[0]) / (mn * MAG_REF);
          ez += magWeight * mez;
          if (capture) magContribution = [0, 0, magWeight * mez];
          // 教学读数：倾斜补偿磁航向
          const eu = qToEuler(this.q);
          yawMagDeg = tiltCompensatedYaw(eu.roll, eu.pitch, mag[0], mag[1], mag[2]) * (180 / Math.PI);
        }
      }

      if (capture) appliedError = [ex, ey, ez];
      this.eInt = [this.eInt[0] + ex * dt, this.eInt[1] + ey * dt, this.eInt[2] + ez * dt];
      const iCap = Math.hypot(this.eInt[0], this.eInt[1], this.eInt[2]);
      const scale = iCap > 5 ? 5 / iCap : 1; // 积分限幅
      iScale = scale;
      pTerm = [kP * ex, kP * ey, kP * ez];
      iTerm = [this.ki * this.eInt[0] * scale, this.ki * this.eInt[1] * scale, this.ki * this.eInt[2] * scale];
      iUsage = Math.min(1, iCap / 5); // 限幅用量：0 表示积分项空载，1 表示已顶格
      omega = [gyro[0] + pTerm[0] + iTerm[0], gyro[1] + pTerm[1] + iTerm[1], gyro[2] + pTerm[2] + iTerm[2]];
    }
    this.q = qIntegrate(this.q, omega, dt);
    const magP = Math.hypot(pTerm[0], pTerm[1], pTerm[2]);
    const magI = Math.hypot(iTerm[0], iTerm[1], iTerm[2]);
    // 与互补同源：只有分支真的执行（accelUsed）才谈 applied/rejected；
    // 模长异常优先标 invalid；加计早退时磁力计未被评估 => unrecorded。
    // FIX-03：Kp 与 Ki 同时为 0 时比例/积分修正都恒为零，通过门控的观测应报告
    // accepted-not-applied，而不是 applied。
    const correctionEnabled = kP !== 0 || this.ki !== 0;
    const accelState: ObservationState = accelUsed
      ? accelValid
        ? correctionEnabled ? "applied" : "accepted-not-applied"
        : "invalid"
      : !(norm > 1e-6) || !accelValid
        ? "invalid"
        : "rejected";
    const accelReasonCode = accelUsed
      ? accelValid
        ? correctionEnabled ? "applied" : "zero-gain"
        : "accel-norm-out-of-range"
      : !Number.isFinite(norm)
        ? "accel-norm-invalid"
        : norm <= 1e-6
          ? "accel-norm-zero"
          : !accelValid
            ? "accel-norm-out-of-range"
            : "gate-direction";
    const magState: ObservationState = !this.magEnabled
      ? "disabled"
      : !accelUsed
        ? "unrecorded"
        : magOk
          ? correctionEnabled ? "applied" : "accepted-not-applied"
          : "invalid";
    const magReasonCode = !this.magEnabled
      ? "mag-disabled"
      : !accelUsed
        ? "mag-not-evaluated"
        : magOk
          ? correctionEnabled ? "applied" : "zero-gain"
          : "mag-norm-out-of-range";
    this.telemetry = {
      rate: [omega[0], omega[1], omega[2]],
      rawGyro: [gyro[0], gyro[1], gyro[2]],
      correction: [omega[0] - gyro[0], omega[1] - gyro[1], omega[2] - gyro[2]],
      predictedGravity: predicted,
      measuredGravity: measured,
      accelNorm: norm,
      accelValid,
      magValid: magOk,
      accelState,
      magState,
      accelReasonCode,
      magReasonCode,
      detail: {
        pShare: magP + magI > 1e-12 ? magP / (magP + magI) : 0, // 比例项占比（供双色条）
        iUsage,
        eIntMag: Math.hypot(this.eInt[0], this.eInt[1], this.eInt[2]),
        alignErrorDeg: alignDeg,
        gateMode: this.gate.mode(wouldReject),
        rejectRatio: this.gate.ratio,
        magErrDeg: magErrMag,
        ...(magOk && this.magMode === "full"
          ? { magModeFull: 1, magEnabled: 1 }
          : magOk
            ? { yawMagDeg, magEnabled: 1 }
            : { magEnabled: 0 }),
      },
    };
    if (capture && qInput && eIntBefore && gravityCross) {
      capture({
        dt, qInput, qFinal: { ...this.q }, gyro: [...gyro], predictedGravity: [...predicted], measuredGravity: [...measured],
        gravityCross, appliedError: appliedError ?? [0, 0, 0], magMode: this.magMode, magEvaluated: accelUsed && this.magEnabled,
        magContribution, eIntBefore, eIntAfter: [...this.eInt], iScale, kp: this.kp, ki: this.ki, kP,
        pTerm: [...pTerm], iTerm: [...iTerm], omega: [...omega], accelUsed, wouldReject, forceAccept,
      });
    }
  }
  reset(initial?: Quat): void {
    this.q = initial ? { ...initial } : qId();
    this.eInt = [0, 0, 0];
    this.age = 0;
    this.gate.reset();
    this.telemetry = emptyTelemetry();
  }
  copyRuntimeFrom(other: Estimator): void {
    const s = other as MahonyEstimator;
    this.q = { ...s.q };
    this.eInt = [...s.eInt];
    this.age = s.age;
    this.gate.restore(s.gate.snapshot());
  }
  getParams(): Record<string, number> {
    return { kp: this.kp, ki: this.ki };
  }
  setParams(p: Record<string, number>): void {
    if (Number.isFinite(p.kp)) this.kp = p.kp;
    if (Number.isFinite(p.ki)) this.ki = p.ki;
  }
}

/** 4. Madgwick：以梯度下降最小化「预测重力方向 vs 实测加计方向」，β 控制步长 */
export class MadgwickEstimator implements Estimator {
  id = "madg" as const;
  label = "Madgwick";
  color = "#7ee787";
  q = qId();
  beta = 0.1;
  /** 启动增益 ramp 开关：放大梯度下降步长 */
  rampEnabled = true;
  /** 加速度计幅度门控：受扰时跳过梯度步 */
  accelGate = true;
  /** 磁修正形态：`yaw` = 独立偏航方向分量（本装置最初的简化）；`full` = 标准 6 维梯度 */
  magMode: MagMode = "yaw";
  /** 方向门控阈值（度）/ 幅度门控阈值（相对 g）——面板可调 */
  gateDeg = ACCEL_GATE_DEG;
  gateMagPct = ACCEL_GATE_MAG_PCT;
  /** 滞回恢复窗开关（默认关，见 GateRecovery 注释） */
  gateRecovery = false;
  private gate = new GateRecovery();
  private age = 0;
  telemetry = emptyTelemetry();
  magEnabled = false;
  update(gyro: V3, accel: V3, mag: V3, dt: number): void {
    this.age += dt;
    const betaEff = this.beta * rampK(this.age, this.rampEnabled);
    const { w, x, y, z } = this.q;
    // 陀螺微分项：q̇ = ½ q ⊗ ω（此处不乘 dt，最后统一乘）
    const gdW = 0.5 * (-x * gyro[0] - y * gyro[1] - z * gyro[2]);
    const gdX = 0.5 * (w * gyro[0] + y * gyro[2] - z * gyro[1]);
    const gdY = 0.5 * (w * gyro[1] - x * gyro[2] + z * gyro[0]);
    const gdZ = 0.5 * (w * gyro[2] + x * gyro[1] - y * gyro[0]);

    // 观测修正项单独累计（**不含**陀螺项）：遥测要如实回答"这一步修正了多少"，
    // 把陀螺微分项混进去会让零观测修正的场景也报出非零修正（复核 SW-02）。
    let cdw = 0, cdx = 0, cdy = 0, cdz = 0;
    const norm = Math.hypot(accel[0], accel[1], accel[2]);
    const predicted: V3 = [2 * (x * z - w * y), 2 * (w * x + y * z), 1 - 2 * x * x - 2 * y * y];
    const measured: V3 = norm > 1e-6 ? [accel[0] / norm, accel[1] / norm, accel[2] / norm] : [0, 0, 0];
    let residual = 0;
    let magOk = false;
    let yawMagDeg = NaN;
    let magResidual = 0;
    /** 本步重力梯度模长（FIX-03：用于区分 applied 与梯度退化） */
    let gradientNorm = 0;
    const accelValid = Math.abs(norm - G) < this.gateMagPct * G;
    const alignDeg = angleBetweenDeg(predicted, measured);
    const gateActive = accelGateActive(this.accelGate, this.rampEnabled, this.age);
    const wouldReject = gateActive && !(accelValid && alignDeg < this.gateDeg);
    const forceAccept = this.gate.step(dt, wouldReject, gateActive, this.gateRecovery);
    const accelUsed = norm > 1e-6 && (!wouldReject || forceAccept);
    if (accelUsed) {
      const ax = measured[0], ay = measured[1], az = measured[2];
      magOk = this.magEnabled && magIsPlausible(mag);

      if (magOk && this.magMode === "full") {
        // ---- 标准 Madgwick MARG（2011 报告 的 6 维目标函数）----
        // 目标函数前三维同 IMU 版（重力残差）；后三维用**磁倾角补偿参考场** b：
        //   h = q ⊗ m ⊗ q⁻¹（磁测量旋到世界系）→ bx = √(hx²+hy²), bz = hz
        // 于是参考场与实测场倾角一致，硬铁/软铁造成的倾角畸变不会被误读成姿态误差。
        const mn = Math.hypot(mag[0], mag[1], mag[2]);
        const mx = mag[0] / mn, my = mag[1] / mn, mz = mag[2] / mn;
        const { bx, bz } = magReferenceFromMeasurement(this.q, mag);
        const f1 = 2 * (x * z - w * y) - ax;
        const f2 = 2 * (w * x + y * z) - ay;
        const f3 = 2 * (0.5 - x * x - y * y) - az;
        const f4 = 2 * bx * (0.5 - y * y - z * z) + 2 * bz * (x * z - w * y) - mx;
        const f5 = 2 * bx * (x * y - w * z) + 2 * bz * (w * x + y * z) - my;
        const f6 = 2 * bx * (w * y + x * z) + 2 * bz * (0.5 - x * x - y * y) - mz;
        residual = Math.hypot(f1, f2, f3);
        magResidual = Math.hypot(f4, f5, f6);
        // 梯度 Jᵀf （J 为 6×4，公式与 Madgwick 参考实现 AHRS.c 的 MARG 分支一致）
        const s0 = -2 * y * f1 + 2 * x * f2
          - 2 * bz * y * f4 + (-2 * bx * z + 2 * bz * x) * f5 + 2 * bx * y * f6;
        const s1 = 2 * z * f1 + 2 * w * f2 - 4 * x * f3
          + 2 * bz * z * f4 + (2 * bx * y + 2 * bz * w) * f5 + (2 * bx * z - 4 * bz * x) * f6;
        const s2 = -2 * w * f1 + 2 * z * f2 - 4 * y * f3
          + (-4 * bx * y - 2 * bz * w) * f4 + (2 * bx * x + 2 * bz * z) * f5 + (2 * bx * w - 4 * bz * y) * f6;
        const s3 = 2 * x * f1 + 2 * y * f2
          + (-4 * bx * z + 2 * bz * x) * f4 + (-2 * bx * w + 2 * bz * y) * f5 + 2 * bx * x * f6;
        const sNorm = Math.hypot(s0, s1, s2, s3);
        gradientNorm = sNorm;
        if (sNorm > 1e-9) {
          cdw -= (betaEff * s0) / sNorm;
          cdx -= (betaEff * s1) / sNorm;
          cdy -= (betaEff * s2) / sNorm;
          cdz -= (betaEff * s3) / sNorm;
        }
      } else {
        // ---- IMU 版（或简化 MARG）：只用重力梯度 ----
        const f1 = 2 * (x * z - w * y) - ax;
        const f2 = 2 * (w * x + y * z) - ay;
        const f3 = 2 * (0.5 - x * x - y * y) - az;
        residual = Math.hypot(f1, f2, f3);
        let s0 = -2 * y * f1 + 2 * x * f2;
        let s1 = 2 * z * f1 + 2 * w * f2 - 4 * x * f3;
        let s2 = -2 * w * f1 + 2 * z * f2 - 4 * y * f3;
        let s3 = 2 * x * f1 + 2 * y * f2;
        // 简化 MARG：磁场只约束偏航——构造「绕机体系 z 轴」的梯度方向分量，
        // 与重力梯度**并列**参与同一次归一化（而不是独立的 dt 缩放步）：
        // 绕 z 转 δ 的下降方向是 ½·q⊗(0,0,δ)，对 (dw,dx,dy,dz) 的贡献与陀螺微分项同构。
        // δ 取偏航最短角差 yawErr（已是角度而非角速度），与重力残差无量纲化后等权竞争。
        if (magOk) {
          const eu = qToEuler({ w, x, y, z });
          const yawMag = tiltCompensatedYaw(eu.roll, eu.pitch, mag[0], mag[1], mag[2]);
          yawMagDeg = yawMag * (180 / Math.PI);
          let yawErr = yawMag - eu.yaw;
          while (yawErr > Math.PI) yawErr -= 2 * Math.PI;
          while (yawErr < -Math.PI) yawErr += 2 * Math.PI;
          const dir = yawErr > 0 ? 1 : -1;
          const magS = 0.5 * Math.min(1, Math.abs(yawErr)); // 修正强度随误差饱和（避免过冲）
          cdw += dir * magS * (-z);
          cdx += dir * magS * (y);
          cdy += dir * magS * (-x);
          cdz += dir * magS * (w);
        }
        const sNorm = Math.hypot(s0, s1, s2, s3);
        gradientNorm = sNorm;
        if (sNorm > 1e-9) {
          s0 /= sNorm; s1 /= sNorm; s2 /= sNorm; s3 /= sNorm;
          cdw -= betaEff * s0;
          cdx -= betaEff * s1;
          cdy -= betaEff * s2;
          cdz -= betaEff * s3;
        }
      }
    }
    // 积分 = 陀螺微分项 + 观测修正项（与旧实现逐位一致：旧代码只是在同一个累加器里加这两项）
    const dw = gdW + cdw, dx = gdX + cdx, dy = gdY + cdy, dz = gdZ + cdz;
    this.q = qNorm({ w: w + dw * dt, x: x + dx * dt, y: y + dy * dt, z: z + dz * dt });
    /**
     * 修正对应的**机体系**等效角速度：q̇_corr = ½·q ⊗ ω_corr，故 ω_corr = 2·vec(q* ⊗ q̇_corr)。
     *
     * 旧实现有两个错：① 把含陀螺项的 q̇ 当成修正导数，于是"零修正"也报 gyro/2；
     * ② 用 `vec(q̇ ⊗ q*)`（世界系）并额外乘 ½，量纲与坐标系都不对——单位姿态下就少一半，
     * 非单位姿态下还会把修正指到世界系方向。这里用与 `rawGyro` 同一套约定（机体系）计算，
     * 未修正时 correction 恰为 0、rate 恰为 gyro。**只改遥测，不改积分轨迹。**
     */
    const cx = w * cdx - x * cdw - y * cdz + z * cdy;
    const cy = w * cdy - y * cdw - z * cdx + x * cdz;
    const cz = w * cdz - z * cdw - x * cdy + y * cdx;
    // 状态语义与 Mahony 一致：只有梯度分支执行才谈 applied/rejected；
    // 模长异常优先 invalid；加计早退导致磁未评估时用 unrecorded。
    // FIX-03：β=0 时梯度步长恒为零；β>0 但梯度退化（sNorm≤1e-9）且仍有残差时，
    // 下降方向不存在，本步无法修正——两种情况都如实报告 accepted-not-applied。
    // 残差≈0（已经与观测一致）时梯度同样为 0，但此时没有需要修正的量，仍按 applied 记。
    const hasResidual = residual > 1e-6 || (this.magMode === "full" && magResidual > 1e-6);
    const gradStepEnabled = betaEff !== 0 && (gradientNorm > 1e-9 || !hasResidual);
    const accelState: ObservationState = accelUsed
      ? accelValid
        ? gradStepEnabled ? "applied" : "accepted-not-applied"
        : "invalid"
      : !(norm > 1e-6) || !accelValid
        ? "invalid"
        : "rejected";
    const accelReasonCode = accelUsed
      ? accelValid
        ? gradStepEnabled ? "applied" : betaEff === 0 ? "zero-gain" : "update-degenerate"
        : "accel-norm-out-of-range"
      : !Number.isFinite(norm)
        ? "accel-norm-invalid"
        : norm <= 1e-6
          ? "accel-norm-zero"
          : !accelValid
            ? "accel-norm-out-of-range"
            : "gate-direction";
    // 简化 MARG（yaw 模式）的磁修正是独立的绕 z 分量，不依赖 β 或重力梯度；
    // 标准 MARG（full 模式）与重力共用同一次归一化梯度，因此跟随 gradStepEnabled。
    const magEffective = this.magMode === "full" ? gradStepEnabled : true;
    const magState: ObservationState = !this.magEnabled
      ? "disabled"
      : !accelUsed
        ? "unrecorded"
        : magOk
          ? magEffective ? "applied" : "accepted-not-applied"
          : "invalid";
    const magReasonCode = !this.magEnabled
      ? "mag-disabled"
      : !accelUsed
        ? "mag-not-evaluated"
        : magOk
          ? magEffective ? "applied" : betaEff === 0 ? "zero-gain" : "update-degenerate"
          : "mag-norm-out-of-range";
    this.telemetry = {
      rate: [gyro[0] + 2 * cx, gyro[1] + 2 * cy, gyro[2] + 2 * cz],
      rawGyro: [gyro[0], gyro[1], gyro[2]],
      correction: [2 * cx, 2 * cy, 2 * cz],
      predictedGravity: predicted,
      measuredGravity: measured,
      accelNorm: norm,
      accelValid,
      magValid: magOk,
      accelState,
      magState,
      accelReasonCode,
      magReasonCode,
      detail: {
        residual,
        // 梯度步长只反映**修正项**（旧实现把陀螺项也算进去，"没有修正的直线积分"会显得步子很大）
        stepNorm: Math.hypot(cdw, cdx, cdy, cdz) * dt,
        alignErrorDeg: alignDeg,
        gateMode: this.gate.mode(wouldReject),
        rejectRatio: this.gate.ratio,
        magResidual,
        ...(magOk && this.magMode === "full"
          ? { magModeFull: 1, magEnabled: 1 }
          : magOk
            ? { yawMagDeg, magEnabled: 1 }
            : { magEnabled: 0 }),
      },
    };
  }
  reset(initial?: Quat): void {
    this.q = initial ? { ...initial } : qId();
    this.age = 0;
    this.gate.reset();
    this.telemetry = emptyTelemetry(); // 与其它估计器一致：重置后不残留上一轮读数
  }
  copyRuntimeFrom(other: Estimator): void {
    const s = other as MadgwickEstimator;
    this.q = { ...s.q };
    this.age = s.age;
    this.gate.restore(s.gate.snapshot());
  }
  getParams(): Record<string, number> {
    return { beta: this.beta };
  }
  setParams(p: Record<string, number>): void {
    if (Number.isFinite(p.beta)) this.beta = p.beta;
  }
}

/* ==========================================================================
   5. 误差状态卡尔曼滤波（MEKF 风格）
   状态 = 姿态四元数 q + 陀螺仪零偏 b；协方差维护在 6 维误差状态上：
   x = [δθ(3), δb(3)]，δθ 为机体系小角误差（q_true ≈ q ⊗ [1, δθ/2]）。
   预测：陀螺积分 + F·P·Fᵀ + Q；观测：加速度计重力方向 / 磁场方向（独立门控）。
   卡尔曼增益 = 预测方差与观测方差的最优加权——这就是它区别于固定增益
   （Kp/β/α）融合的本质：不确定度大时多信观测，小时多信预测。
   ========================================================================== */

/** 3x3 反对称矩阵（行主序）：skew(v)·x = v×x */
function skew(v: V3): number[] {
  return [0, -v[2], v[1], v[2], 0, -v[0], -v[1], v[0], 0];
}

/**
 * FIX-02 诊断导出：右乘误差注入后的协方差重置一阶雅可比。
 *
 * 误差定义 `q_true ≈ q ⊗ [1, δθ/2]`，注入 `q⁺ = q ⊗ [1, δθ̂/2]` 后
 * `δθ⁺ ≈ (I − ½[δθ̂]×)·δθ`（忽略注入本身带来的均值平移）。
 * 返回 6×6 行主序 G，姿态块 = I − ½[δθ̂]×，零偏块保持单位。
 *
 * 仅供契约测试/离线诊断读取；生产路径也调用同一构造，避免测试复制一份公式。
 */
export function resetJacobianG(dTheta: V3): number[] {
  const sk = skew(dTheta);
  const G = new Array<number>(36).fill(0);
  for (let i = 0; i < 6; i++) G[i * 6 + i] = 1;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) G[i * 6 + j] -= 0.5 * sk[i * 3 + j];
  }
  return G;
}

/** 行主序稠密矩阵乘 (n×m)·(m×p) */
function matMul(a: ArrayLike<number>, b: ArrayLike<number>, n: number, m: number, p: number): number[] {
  const out = new Array<number>(n * p).fill(0);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < m; k++) {
      const aik = a[i * m + k];
      if (aik === 0) continue;
      for (let j = 0; j < p; j++) out[i * p + j] += aik * b[k * p + j];
    }
  }
  return out;
}

/** 行主序矩阵转置 (n×m) → (m×n) */
function matTranspose(a: ArrayLike<number>, n: number, m: number): number[] {
  const out = new Array<number>(n * m).fill(0);
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) out[j * n + i] = a[i * m + j];
  return out;
}

/** 3x3 求逆（伴随法）。奇异/病态返回 null——调用方必须显式处理，
 *  不能用一个“看起来正常”的单位阵把求解失败伪装成一次有效更新。 */
function mat3Inverse(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = c * h - b * i, C = b * f - c * e;
  const det = a * A + b * B + c * C;
  // 相对阈值：P 的姿态块 ~1e-3、零偏块 ~1e-8，绝对阈值会把后者误判为奇异。
  const scale = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d), Math.abs(e), Math.abs(f), Math.abs(g), Math.abs(h), Math.abs(i));
  const eps = 1e-18 * Math.max(1e-30, scale * scale * scale);
  if (!Number.isFinite(det) || Math.abs(det) < eps) return null;
  const s = 1 / det;
  return [
    A * s, B * s, C * s,
    (f * g - d * i) * s, (a * i - c * g) * s, (c * d - a * f) * s,
    (d * h - e * g) * s, (b * g - a * h) * s, (a * e - b * d) * s,
  ];
}

/** 观测矩阵 H = [skew(v) | 0(3x3)]（3x6 行主序：前 3 列对姿态小角，后 3 列对零偏恒为零） */
function obsMatrix(v: V3): number[] {
  const sk = skew(v);
  return [
    sk[0], sk[1], sk[2], 0, 0, 0,
    sk[3], sk[4], sk[5], 0, 0, 0,
    sk[6], sk[7], sk[8], 0, 0, 0,
  ];
}

/** 零偏物理限幅（rad/s）：真实 MEMS 零偏远小于 1 rad/s（≈57°/s），
 *  限幅只在异常数据/数值发散时兜底，正常教学范围内绝不触发。 */
const BIAS_LIMIT = 1.0;
/** 协方差对角线下限：限制长时间运行后的对角数值下溢；
 *  它**不保证** P 永远正定——对称性与半正定性另行检查（Joseph 更新负责数值上更稳）。 */
const P_FLOOR = 1e-12;
/** 卡尔曼新息夹角门控阈值（度，原基线语义） */
const KALMAN_ANGLE_GATE_DEG = 40;

/**
 * F-07：单个观测通道在一次 Kalman 更新中的只读诊断快照。
 * 所有数组都是副本；S 为**新息协方差** S = H·P·Hᵀ + R（不是它的逆），
 * K 为 6×3 增益，dx 为实际注入的 6 维误差状态（已含姿态小角限幅）。
 */
export interface KalmanObservationSnapshot {
  channel: "accel" | "mag";
  available: boolean;
  predicted: V3 | null;
  measured: V3 | null;
  innovation: V3 | null;
  innovationAngleDeg: number | null;
  nis: number | null;
  gate: { kind: string; threshold: number | null; accepted: boolean; reason: string };
  S: number[] | null;
  K: number[] | null;
  dx: number[] | null;
  applied: boolean;
  qBefore: Quat;
  qAfter: Quat;
  biasBeforeRad: V3;
  biasAfterRad: V3;
  pDiagBefore: number[];
  pDiagAfter: number[];
  /** 仅在 diagFullP=true 时记录的 6×6 行主序独立副本 */
  pFullBefore?: number[];
  pFullAfter?: number[];
  covarianceResetApplied: boolean;
}

/**
 * F-07：一次 KalmanEstimator.update() 的只读诊断快照。
 * `update()` 没有绝对时间参数，因此不伪造 `t`；调用方按自己的数据时钟打时间戳。
 * 所有 q/bias/P 对角数组均为深拷贝，不含估计器内部可变引用。
 */
export interface KalmanStepSnapshot {
  dt: number;
  qInput: Quat;
  biasInputRad: V3;
  pDiagInput: number[];
  pFullInput?: number[];
  correctedGyroRad: V3;
  qPredicted: Quat;
  pDiagPredicted: number[];
  pFullPredicted?: number[];
  /** 生产顺序：先加计、后磁；未启用/无效的通道也有记录（available=false + 真实原因） */
  observations: KalmanObservationSnapshot[];
  qFinal: Quat;
  biasFinalRad: V3;
  pDiagFinal: number[];
  pFullFinal?: number[];
  /** 本步是否有任一被接受观测执行了 P ← G·P·Gᵀ */
  covarianceResetApplied: boolean;
}

/** 诊断采集用的状态副本（仅 sink 已设置时创建） */
interface KalmanDiagState {
  q: Quat;
  biasRad: V3;
  pDiag: number[];
  pFull?: number[];
}

/** applyUpdate 的可选输出：仅在诊断 sink 存在时创建并填充 */
interface KalmanUpdateCapture {
  S: number[] | null;
  K: number[] | null;
  dx: number[] | null;
  applied: boolean;
  before: KalmanDiagState;
  after: KalmanDiagState | null;
  covarianceResetApplied: boolean;
}

function copyV3(v: V3): V3 {
  return [v[0], v[1], v[2]];
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function normReason(channel: "accel" | "mag", norm: number): string {
  if (!Number.isFinite(norm)) return `${channel}-norm-invalid`;
  return norm <= 1e-6 ? `${channel}-norm-zero` : `${channel}-norm-out-of-range`;
}

/** 组装一条观测快照；所有数组/四元数在此处深拷贝，调用方之后改快照不影响估计器。 */
function makeObservationSnapshot(
  channel: "accel" | "mag",
  available: boolean,
  predicted: V3 | null,
  measured: V3 | null,
  innovation: V3 | null,
  innovationAngleDeg: number,
  nis: number,
  gate: KalmanObservationSnapshot["gate"],
  before: KalmanDiagState,
  after: KalmanDiagState,
  applied: boolean,
  S: number[] | null,
  K: number[] | null,
  dx: number[] | null,
  covarianceResetApplied: boolean,
): KalmanObservationSnapshot {
  const snapshot: KalmanObservationSnapshot = {
    channel,
    available,
    predicted: predicted ? copyV3(predicted) : null,
    measured: measured ? copyV3(measured) : null,
    innovation: innovation ? copyV3(innovation) : null,
    innovationAngleDeg: finiteOrNull(innovationAngleDeg),
    nis: finiteOrNull(nis),
    gate: { ...gate },
    S: S ? [...S] : null,
    K: K ? [...K] : null,
    dx: dx ? [...dx] : null,
    applied,
    qBefore: { ...before.q },
    qAfter: { ...after.q },
    biasBeforeRad: copyV3(before.biasRad),
    biasAfterRad: copyV3(after.biasRad),
    pDiagBefore: [...before.pDiag],
    pDiagAfter: [...after.pDiag],
    covarianceResetApplied,
  };
  if (before.pFull) snapshot.pFullBefore = [...before.pFull];
  if (after.pFull) snapshot.pFullAfter = [...after.pFull];
  return snapshot;
}

export class KalmanEstimator implements Estimator {
  id = "kalman" as const;
  label = "卡尔曼滤波";
  color = "#e05fb0";
  q = qId();
  /** 过程噪声：陀螺仪角速度噪声 σ（°/s）——预测有多不可信 */
  gyroNoiseDps = 0.2;
  /** 观测噪声：加速度计方向噪声 σ（单位 g）——观测有多不可信 */
  obsNoise = 0.05;
  /** 野值门控形态：`angle` = 固定 40° 新息夹角（原基线）；`mahalanobis` = χ² 马氏距离门控 */
  gateMode: "angle" | "mahalanobis" = "angle";
  /** χ² 门控阈值：3 自由度 99% 分位 ≈ 11.345（观测维数为 3） */
  gateChi2 = 11.345;
  /**
   * 误差注入后的协方差重置（P ← G·P·Gᵀ，G = I − ½[δθ̂]×）。
   * 默认关：教学尺度的小角注入下 G≈I，开启是为了给「完整 ESKF」提供一个可对照的现场。
   */
  resetCovOnInject = false;
  /** 零偏随机游走强度 σ_b（rad/s/√s）：固定小值，让积分通道慢慢「学会」零偏 */
  private readonly biasWalk = 0.004;
  private bias: V3 = [0, 0, 0];
  /** 6x6 误差状态协方差 P = Cov([δθ, δb])，行主序 */
  private P: number[] = [];
  telemetry = emptyTelemetry();
  magEnabled = false;
  /** runner 调参时按需启用，只读检查，不修复/改写滤波状态。 */
  trackNumericalHealth = false;
  /** 最近一次 update 中失败的状态检查点数；不含 NIS/NEES（由 runner 独立统计）。 */
  numericalFaults = 0;
  /**
   * F-07 可选单步诊断回调：只有设置时才创建快照，未设置时更新路径不分配额外对象。
   * runner 不设置它；UI/教学层按需挂载并在回调里复制/打时间戳。
   */
  diagnostics?: (snap: KalmanStepSnapshot) => void;
  /** 按需附带完整 6×6 P；关闭时不复制完整矩阵，也不新增 pFull 字段。 */
  diagFullP = false;

  constructor() {
    this.initCovariance();
  }

  /** P 的 6 个对角元（新数组，调用方无内部引用） */
  private pDiag(): number[] {
    return [this.P[0], this.P[7], this.P[14], this.P[21], this.P[28], this.P[35]];
  }

  /** 诊断用状态深拷贝：仅 sink 已设置时调用 */
  private diagState(): KalmanDiagState {
    const state: KalmanDiagState = {
      q: { ...this.q },
      biasRad: [this.bias[0], this.bias[1], this.bias[2]],
      pDiag: this.pDiag(),
    };
    if (this.diagFullP) state.pFull = [...this.P];
    return state;
  }

  private initCovariance(): void {
    // 初始不确定度：姿态误差 σ≈5°（0.087 rad），零偏 σ≈0.5°/s（0.0087 rad/s）
    const dTheta = 0.087 * 0.087;
    const dBias = 0.0087 * 0.0087;
    this.P = new Array<number>(36).fill(0);
    for (let i = 0; i < 3; i++) {
      this.P[i * 6 + i] = dTheta;
      this.P[(i + 3) * 6 + i + 3] = dBias;
    }
  }

  /** q 必须有限且近似单位范数；P 的正对角不足以证明正定，需完整 6×6 Cholesky。 */
  private numericallyHealthy(): boolean {
    const { w, x, y, z } = this.q;
    if (![w, x, y, z].every(Number.isFinite) || Math.abs(Math.hypot(w, x, y, z) - 1) > 1e-6) return false;
    if (!this.bias.every(Number.isFinite) || this.P.length !== 36 || !this.P.every(Number.isFinite)) return false;
    const L = new Array<number>(36).fill(0);
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j <= i; j++) {
        const a = this.P[i * 6 + j], b = this.P[j * 6 + i];
        const scale = Math.max(Math.abs(a), Math.abs(b), Math.sqrt(Math.abs(this.P[i * 6 + i])) * Math.sqrt(Math.abs(this.P[j * 6 + j])));
        if (Math.abs(a - b) > 1e-10 * scale) return false;
        let value = a;
        for (let k = 0; k < j; k++) value -= L[i * 6 + k] * L[j * 6 + k];
        if (!Number.isFinite(value) || (i === j && value <= 0)) return false;
        L[i * 6 + j] = i === j ? Math.sqrt(value) : value / L[j * 6 + j];
        if (!Number.isFinite(L[i * 6 + j])) return false;
      }
    }
    return true;
  }

  private recordNumericalHealth(): void {
    if (this.trackNumericalHealth && !this.numericallyHealthy()) this.numericalFaults++;
  }

  update(gyro: V3, accel: V3, mag: V3, dt: number): void {
    this.numericalFaults = 0;
    this.recordNumericalHealth();
    const sig = this.gyroNoiseDps * (Math.PI / 180); // °/s → rad/s
    const w: V3 = [gyro[0] - this.bias[0], gyro[1] - this.bias[1], gyro[2] - this.bias[2]];
    // 诊断 sink 未设置时以下全部为 null/空分支：预测/观测/更新顺序与旧实现逐位一致。
    const diagSink = this.diagnostics;
    const qInput = diagSink ? { ...this.q } : null;
    const biasInputRad = diagSink ? copyV3(this.bias) : null;
    const pDiagInput = diagSink ? this.pDiag() : null;
    const pFullInput = diagSink && this.diagFullP ? [...this.P] : null;
    const observations: KalmanObservationSnapshot[] | null = diagSink ? [] : null;

    // ---- 预测：姿态积分 + 协方差传播 ----
    this.q = qIntegrate(this.q, w, dt);
    // Φ = I + A·dt，A = [[−[ω]×, −I],[0, 0]]（机体系误差状态转移矩阵）
    const Phi = new Array<number>(36).fill(0);
    for (let i = 0; i < 6; i++) Phi[i * 6 + i] = 1;
    const sk = skew(w);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) Phi[i * 6 + j] -= sk[i * 3 + j] * dt;
      Phi[i * 6 + (i + 3)] = -dt; // δθ̇ 中的 −δb 项
    }
    const PhiT = matTranspose(Phi, 6, 6);
    this.P = matMul(matMul(Phi, this.P, 6, 6, 6), PhiT, 6, 6, 6);
    // Q·dt：陀螺噪声注入 δθ，零偏随机游走注入 δb
    for (let i = 0; i < 3; i++) {
      this.P[i * 6 + i] += sig * sig * dt;
      this.P[(i + 3) * 6 + i + 3] += this.biasWalk * this.biasWalk * dt;
    }
    this.recordNumericalHealth();
    const qPredicted = diagSink ? { ...this.q } : null;
    const pDiagPredicted = diagSink ? this.pDiag() : null;
    const pFullPredicted = diagSink && this.diagFullP ? [...this.P] : null;

    // ---- 观测：重力（横滚/俯仰）与磁场（偏航），共用同一套增益公式 ----
    const norm = Math.hypot(accel[0], accel[1], accel[2]);
    const accelValid = norm > 1e-6 && Math.abs(norm - G) < 0.35 * G;
    const gateThreshold = this.gateMode === "mahalanobis" ? this.gateChi2 : KALMAN_ANGLE_GATE_DEG;
    let innoAccelDeg = NaN;
    let nisAccel = NaN;
    let accelAccepted = false;
    let accelReject: "none" | "norm" | "angle" | "mahalanobis" | "degenerate" = "norm";
    if (accelValid) {
      const aHat: V3 = [accel[0] / norm, accel[1] / norm, accel[2] / norm];
      const gPred = qRotInv(this.q, [0, 0, 1]);
      innoAccelDeg = angleBetweenDeg(aHat, gPred);
      const H = obsMatrix(gPred);
      const zAccel: V3 = [aHat[0] - gPred[0], aHat[1] - gPred[1], aHat[2] - gPred[2]];
      const rVar = this.obsNoise * this.obsNoise;
      const nis = this.innovationNis(H, zAccel, rVar);
      nisAccel = Number.isFinite(nis) ? nis : NaN;
      const pass = this.gateMode === "mahalanobis" ? Number.isFinite(nis) && nis < this.gateChi2 : innoAccelDeg < KALMAN_ANGLE_GATE_DEG;
      if (pass) {
        accelReject = "none";
        const capture: KalmanUpdateCapture | undefined = diagSink
          ? { S: null, K: null, dx: null, applied: false, before: this.diagState(), after: null, covarianceResetApplied: false }
          : undefined;
        accelAccepted = this.applyUpdate(H, zAccel, rVar, capture);
        if (!accelAccepted) accelReject = "degenerate";
        if (observations && capture) {
          observations.push(makeObservationSnapshot(
            "accel", true, gPred, aHat, zAccel, innoAccelDeg, nisAccel,
            {
              kind: this.gateMode,
              threshold: gateThreshold,
              accepted: true,
              reason: accelAccepted ? "applied" : "update-degenerate",
            },
            capture.before,
            capture.after ?? this.diagState(),
            accelAccepted,
            capture.S,
            capture.K,
            capture.dx,
            capture.covarianceResetApplied,
          ));
        }
      } else {
        accelReject = this.gateMode === "mahalanobis" ? "mahalanobis" : "angle";
        if (observations) {
          const state = this.diagState();
          observations.push(makeObservationSnapshot(
            "accel", true, gPred, aHat, zAccel, innoAccelDeg, nisAccel,
            {
              kind: this.gateMode,
              threshold: gateThreshold,
              accepted: false,
              reason: this.gateMode === "mahalanobis" ? "gate-mahalanobis" : "gate-direction",
            },
            state, state, false, null, null, null, false,
          ));
        }
      }
    } else if (observations) {
      const state = this.diagState();
      observations.push(makeObservationSnapshot(
        "accel", false, null, null, null, NaN, NaN,
        { kind: "norm", threshold: null, accepted: false, reason: normReason("accel", norm) },
        state, state, false, null, null, null, false,
      ));
    }
    this.recordNumericalHealth();
    const magOk = this.magEnabled && magIsPlausible(mag);
    let innoMagDeg = NaN;
    let nisMag = NaN;
    let magAccepted = false;
    let magReject: "none" | "disabled" | "norm" | "angle" | "mahalanobis" | "degenerate" = "disabled";
    if (magOk) {
      const mHat = qRotInv(this.q, MAG_WORLD_NED);
      const mh = Math.hypot(mHat[0], mHat[1], mHat[2]);
      const mm = Math.hypot(mag[0], mag[1], mag[2]);
      const mHatN: V3 = [mHat[0] / mh, mHat[1] / mh, mHat[2] / mh];
      const mMeasN: V3 = [mag[0] / mm, mag[1] / mm, mag[2] / mm];
      innoMagDeg = angleBetweenDeg(mMeasN, mHatN);
      const H = obsMatrix(mHatN);
      const zMag: V3 = [mMeasN[0] - mHatN[0], mMeasN[1] - mHatN[1], mMeasN[2] - mHatN[2]];
      const sigmaM = Math.max(2 * this.obsNoise, 0.04); // 磁方向噪声（归一化）
      const rVar = sigmaM * sigmaM;
      const nis = this.innovationNis(H, zMag, rVar);
      nisMag = Number.isFinite(nis) ? nis : NaN;
      const pass = this.gateMode === "mahalanobis" ? Number.isFinite(nis) && nis < this.gateChi2 : innoMagDeg < KALMAN_ANGLE_GATE_DEG;
      if (pass) {
        magReject = "none";
        const capture: KalmanUpdateCapture | undefined = diagSink
          ? { S: null, K: null, dx: null, applied: false, before: this.diagState(), after: null, covarianceResetApplied: false }
          : undefined;
        magAccepted = this.applyUpdate(H, zMag, rVar, capture);
        if (!magAccepted) magReject = "degenerate";
        if (observations && capture) {
          observations.push(makeObservationSnapshot(
            "mag", true, mHatN, mMeasN, zMag, innoMagDeg, nisMag,
            {
              kind: this.gateMode,
              threshold: gateThreshold,
              accepted: true,
              reason: magAccepted ? "applied" : "update-degenerate",
            },
            capture.before,
            capture.after ?? this.diagState(),
            magAccepted,
            capture.S,
            capture.K,
            capture.dx,
            capture.covarianceResetApplied,
          ));
        }
      } else {
        magReject = this.gateMode === "mahalanobis" ? "mahalanobis" : "angle";
        if (observations) {
          const state = this.diagState();
          observations.push(makeObservationSnapshot(
            "mag", true, mHatN, mMeasN, zMag, innoMagDeg, nisMag,
            {
              kind: this.gateMode,
              threshold: gateThreshold,
              accepted: false,
              reason: this.gateMode === "mahalanobis" ? "gate-mahalanobis" : "gate-direction",
            },
            state, state, false, null, null, null, false,
          ));
        }
      }
    } else if (observations) {
      const state = this.diagState();
      observations.push(makeObservationSnapshot(
        "mag", false, null, null, null, NaN, NaN,
        {
          kind: this.magEnabled ? "norm" : "disabled",
          threshold: null,
          accepted: false,
          reason: this.magEnabled ? normReason("mag", Math.hypot(mag[0], mag[1], mag[2])) : "mag-disabled",
        },
        state, state, false, null, null, null, false,
      ));
    }

    this.recordNumericalHealth();
    const predicted: V3 = qRotInv(this.q, [0, 0, 1]);
    const measured: V3 = accelValid ? [accel[0] / norm, accel[1] / norm, accel[2] / norm] : [0, 0, 0];
    let accelState: ObservationState;
    let accelReasonCode: string;
    if (accelAccepted) {
      accelState = "applied";
      accelReasonCode = "applied";
    } else if (!accelValid) {
      accelState = "invalid";
      accelReasonCode = normReason("accel", norm);
    } else if (accelReject === "degenerate") {
      // FIX-08：门控已放行、失败发生在 S 求逆（数值奇异），不是门控拦截。
      // 报告 accepted-not-applied，避免事件记录器把它误讲成 gate-reject。
      accelState = "accepted-not-applied";
      accelReasonCode = "update-degenerate";
    } else {
      accelState = "rejected";
      accelReasonCode = this.gateMode === "mahalanobis" ? "gate-mahalanobis" : "gate-direction";
    }
    let magState: ObservationState;
    let magReasonCode: string;
    if (magAccepted) {
      magState = "applied";
      magReasonCode = "applied";
    } else if (!this.magEnabled) {
      magState = "disabled";
      magReasonCode = "mag-disabled";
    } else if (!magOk) {
      magState = "invalid";
      magReasonCode = normReason("mag", Math.hypot(mag[0], mag[1], mag[2]));
    } else if (magReject === "degenerate") {
      // FIX-08：同加计——数值奇异是“已接受但未应用”，不是门控拒绝。
      magState = "accepted-not-applied";
      magReasonCode = "update-degenerate";
    } else {
      magState = "rejected";
      magReasonCode = this.gateMode === "mahalanobis" ? "gate-mahalanobis" : "gate-direction";
    }
    this.telemetry = {
      rate: [w[0], w[1], w[2]],
      rawGyro: [gyro[0], gyro[1], gyro[2]],
      // 等效修正角速度 = −零偏估计（滤波增益修正在姿态域完成，不落在角速度通道）
      correction: [-this.bias[0], -this.bias[1], -this.bias[2]],
      predictedGravity: predicted,
      measuredGravity: measured,
      accelNorm: norm,
      accelValid,
      magValid: magOk,
      accelAccepted,
      magAccepted,
      accelState,
      magState,
      accelReasonCode,
      magReasonCode,
      detail: {
        biasXDps: this.bias[0] * (180 / Math.PI),
        biasYDps: this.bias[1] * (180 / Math.PI),
        biasZDps: this.bias[2] * (180 / Math.PI),
        biasNormDps: Math.hypot(this.bias[0], this.bias[1], this.bias[2]) * (180 / Math.PI),
        innoAccelDeg,
        innoMagDeg,
        nisAccel,
        nisMag,
        kalmanGateMode: this.gateMode === "mahalanobis" ? 1 : 0,
        accelAccepted: accelAccepted ? 1 : 0,
        magAccepted: magAccepted ? 1 : 0,
        accelRejectCode: { none: 0, norm: 1, angle: 2, mahalanobis: 3, degenerate: 4 }[accelReject],
        magRejectCode: { none: 0, disabled: 1, norm: 2, angle: 3, mahalanobis: 4, degenerate: 5 }[magReject],
        covTrace: this.P[0] + this.P[7] + this.P[14],
        alignErrorDeg: angleBetweenDeg(predicted, measured),
        ...(magOk ? { magEnabled: 1 } : { magEnabled: 0 }),
      },
    };
    if (diagSink && observations && qInput && biasInputRad && pDiagInput && qPredicted && pDiagPredicted) {
      const finalState = this.diagState();
      const snapshot: KalmanStepSnapshot = {
        dt,
        qInput,
        biasInputRad,
        pDiagInput,
        correctedGyroRad: copyV3(w),
        qPredicted,
        pDiagPredicted,
        observations,
        qFinal: finalState.q,
        biasFinalRad: finalState.biasRad,
        pDiagFinal: finalState.pDiag,
        covarianceResetApplied: observations.some((o) => o.covarianceResetApplied),
      };
      if (pFullInput) snapshot.pFullInput = pFullInput;
      if (pFullPredicted) snapshot.pFullPredicted = pFullPredicted;
      if (finalState.pFull) snapshot.pFullFinal = finalState.pFull;
      diagSink(snapshot);
    }
  }

  /** 新息协方差 S = H·P·Hᵀ + R 的逆与新息马氏距离 NIS = zᵀ·S⁻¹·z（奇异返回 NaN） */
  private innovationNis(H: number[], z: V3, rVar: number): number {
    const PHt = matMul(this.P, matTranspose(H, 3, 6), 6, 6, 3);
    const HPHt = matMul(H, PHt, 3, 6, 3);
    const S = mat3Inverse(HPHt.map((v, i) => (i % 4 === 0 ? v + rVar : v)));
    if (!S) return NaN;
    const Sz: V3 = [
      S[0] * z[0] + S[1] * z[1] + S[2] * z[2],
      S[3] * z[0] + S[4] * z[1] + S[5] * z[2],
      S[6] * z[0] + S[7] * z[1] + S[8] * z[2],
    ];
    return z[0] * Sz[0] + z[1] * Sz[1] + z[2] * Sz[2];
  }

  /**
   * 单次观测更新：K = P·Hᵀ·(H·P·Hᵀ+R)⁻¹，δx = K·z，回填姿态/零偏并收缩 P。
   * 返回 false 表示 S 奇异、本次更新被安全跳过（计入遥测，不伪装成成功）。
   * `capture` 仅在 F-07 诊断 sink 存在时传入；它只读地记录本次实际使用的 S/K/dx
   * 与更新前后状态，不改变任何运算顺序或数值。
   */
  private applyUpdate(H: number[], z: V3, rVar: number, capture?: KalmanUpdateCapture): boolean {
    const PHt = matMul(this.P, matTranspose(H, 3, 6), 6, 6, 3); // (6x3)
    const HPHt = matMul(H, PHt, 3, 6, 3); // (3x3)
    const Sfull = HPHt.map((v, i) => (i % 4 === 0 ? v + rVar : v));
    const Sinv = mat3Inverse(Sfull);
    if (!Sinv) {
      if (capture) {
        capture.S = null;
        capture.K = null;
        capture.dx = null;
        capture.applied = false;
        capture.after = this.diagState();
        capture.covarianceResetApplied = false;
      }
      return false;
    }
    const K = matMul(PHt, Sinv, 6, 3, 3); // (6x3)
    const dx = [
      K[0] * z[0] + K[1] * z[1] + K[2] * z[2],
      K[3] * z[0] + K[4] * z[1] + K[5] * z[2],
      K[6] * z[0] + K[7] * z[1] + K[8] * z[2],
      K[9] * z[0] + K[10] * z[1] + K[11] * z[2],
      K[12] * z[0] + K[13] * z[1] + K[14] * z[2],
      K[15] * z[0] + K[16] * z[1] + K[17] * z[2],
    ];
    // 野值保护：小角修正限幅
    for (let i = 0; i < 3; i++) dx[i] = Math.max(-0.35, Math.min(0.35, dx[i]));
    // q ← q ⊗ [1, δθ/2]（机体系误差右乘）
    const { w: qw, x: qx, y: qy, z: qz } = this.q;
    const hw = 1, hx = dx[0] / 2, hy = dx[1] / 2, hz = dx[2] / 2;
    this.q = qNorm({
      w: qw * hw - qx * hx - qy * hy - qz * hz,
      x: qw * hx + qx * hw + qy * hz - qz * hy,
      y: qw * hy - qx * hz + qy * hw + qz * hx,
      z: qw * hz + qx * hy - qy * hx + qz * hw,
    });
    let bx = this.bias[0] + dx[3];
    let by = this.bias[1] + dx[4];
    let bz = this.bias[2] + dx[5];
    // 限幅按**向量模长**（逐分量限幅的模长上限是 √3·LIMIT，仍可能飞出）
    const bn = Math.hypot(bx, by, bz);
    if (bn > BIAS_LIMIT) {
      const k = BIAS_LIMIT / bn;
      bx *= k;
      by *= k;
      bz *= k;
    }
    this.bias = [bx, by, bz];
    // Joseph 形式协方差更新：P ← (I−KH)·P·(I−KH)ᵀ + K·R·Kᵀ
    // 比教科书简写 (I−KH)·P 多一次转置乘法，但**对任意 K 都保持对称正定**——
    // 长时间运行、强非线性观测（磁场翻转/门控边界）时不会把 P 推出正定域。
    const KH = matMul(K, H, 6, 3, 6);
    const IKH = new Array<number>(36).fill(0);
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 6; j++) IKH[i * 6 + j] = (i === j ? 1 : 0) - KH[i * 6 + j];
    const IKHt = matTranspose(IKH, 6, 6);
    const Pn = matMul(matMul(IKH, this.P, 6, 6, 6), IKHt, 6, 6, 6);
    // K·R·Kᵀ（R = rVar·I₃）
    const KR = K.map((v) => v * rVar);
    const KRKt = matMul(KR, matTranspose(K, 6, 3), 6, 3, 6);
    for (let i = 0; i < 36; i++) Pn[i] += KRKt[i];
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < i; j++) {
        const avg = (Pn[i * 6 + j] + Pn[j * 6 + i]) / 2;
        Pn[i * 6 + j] = avg;
        Pn[j * 6 + i] = avg;
      }
    for (let i = 0; i < 6; i++) Pn[i * 6 + i] = Math.max(P_FLOOR, Pn[i * 6 + i]);
    this.P = Pn;
    if (this.resetCovOnInject) this.applyResetJacobian([dx[0], dx[1], dx[2]]);
    if (capture) {
      capture.S = [...Sfull];
      capture.K = [...K];
      capture.dx = [...dx];
      capture.applied = true;
      capture.after = this.diagState();
      capture.covarianceResetApplied = this.resetCovOnInject;
    }
    return true;
  }

  /**
   * 误差注入后的协方差重置（可选）：δθ' ≈ G·δθ，G = I − ½[δθ̂]×（一阶）。
   * 零偏块不变。只做一次 6×6 相似变换并沿用对称化与对角下限。
   */
  private applyResetJacobian(dTheta: V3): void {
    const G = resetJacobianG(dTheta);
    const Gt = matTranspose(G, 6, 6);
    let Pn = matMul(matMul(G, this.P, 6, 6, 6), Gt, 6, 6, 6);
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < i; j++) {
        const avg = (Pn[i * 6 + j] + Pn[j * 6 + i]) / 2;
        Pn[i * 6 + j] = avg;
        Pn[j * 6 + i] = avg;
      }
    for (let i = 0; i < 6; i++) Pn[i * 6 + i] = Math.max(P_FLOOR, Pn[i * 6 + i]);
    this.P = Pn;
  }

  /**
   * NEES（归一化估计误差平方）：需要仿真真值。
   *  - δθ = 2·vec(q_est⁻¹ ⊗ q_true) 的机体系小角误差（与滤波器右乘误差定义一致）
   *  - 姿态 NEES = δθᵀ·Pθθ⁻¹·δθ（3 维，卡方自由度为 3）
   *  - 零偏 NEES = δbᵀ·Pbb⁻¹·δb，δb = trueBias − bias
   * 返回 NaN 表示协方差块奇异或输入非法。
   */
  neesAgainst(qTrue: Quat, trueBiasRad: V3): { theta: number; bias: number } {
    const rel = qMul(qConj(this.q), qTrue);
    const s = rel.w < 0 ? -1 : 1;
    const dTheta: V3 = [2 * s * rel.x, 2 * s * rel.y, 2 * s * rel.z];
    const Pth = [this.P[0], this.P[1], this.P[2], this.P[6], this.P[7], this.P[8], this.P[12], this.P[13], this.P[14]];
    const Pb = [this.P[21], this.P[22], this.P[23], this.P[27], this.P[28], this.P[29], this.P[33], this.P[34], this.P[35]];
    const invTh = mat3Inverse(Pth);
    const invB = mat3Inverse(Pb);
    const quad = (inv: number[] | null, v: V3): number => {
      if (!inv) return NaN;
      const iv: V3 = [
        inv[0] * v[0] + inv[1] * v[1] + inv[2] * v[2],
        inv[3] * v[0] + inv[4] * v[1] + inv[5] * v[2],
        inv[6] * v[0] + inv[7] * v[1] + inv[8] * v[2],
      ];
      return v[0] * iv[0] + v[1] * iv[1] + v[2] * iv[2];
    };
    const dBias: V3 = [trueBiasRad[0] - this.bias[0], trueBiasRad[1] - this.bias[1], trueBiasRad[2] - this.bias[2]];
    return { theta: quad(invTh, dTheta), bias: quad(invB, dBias) };
  }

  reset(initial?: Quat): void {
    this.q = initial ? { ...initial } : qId();
    this.bias = [0, 0, 0];
    this.initCovariance();
    this.numericalFaults = 0;
    this.telemetry = emptyTelemetry();
  }
  copyRuntimeFrom(other: Estimator): void {
    const s = other as KalmanEstimator;
    this.q = { ...s.q };
    this.bias = [...s.bias];
    this.P = [...s.P];
    this.numericalFaults = 0;
    this.telemetry = emptyTelemetry();
  }
  getParams(): Record<string, number> {
    return { gyroNoiseDps: this.gyroNoiseDps, obsNoise: this.obsNoise };
  }
  setParams(p: Record<string, number>): void {
    if (Number.isFinite(p.gyroNoiseDps)) this.gyroNoiseDps = p.gyroNoiseDps;
    if (Number.isFinite(p.obsNoise)) this.obsNoise = p.obsNoise;
  }
  /** 协方差矩阵只读快照（自检/诊断用）：验证对称性与正定性 */
  getCovariance(): number[] {
    return [...this.P];
  }
}

/** 唯一的五算法装配顺序，供在线、A/B 克隆和 runner 共用。 */
export function createEstimators(): Estimator[] {
  return [PureGyroEstimator, ComplementaryEstimator, MahonyEstimator, MadgwickEstimator, KalmanEstimator].map((Ctor) => new Ctor());
}
