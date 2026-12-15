/** Mahony 单帧手算视图：只读生产快照，独立 qIntegrate 核对，不重跑估计器。 */
import { DEG, qAngleBetween, qConj, qIntegrate, qMul, type Quat, type V3 } from "../core/quat";
import { axisErrorView } from "../core/observability";
import { escapeHtml } from "../core/html-escape";
import type { ReviewFrame } from "../core/review-buffer";

function fmt(value: number | null | undefined, digits = 6): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "不可用" : value.toFixed(digits);
}
function vec(value: V3 | null | undefined): string {
  return value ? `[${value.map(v => fmt(v)).join(", ")}]` : "未评估";
}
function quat(value: Quat): string {
  return `[${[value.w, value.x, value.y, value.z].map(v => fmt(v)).join(", ")}]`;
}
function row(label: string, value: string, unit = ""): string {
  return `<tr><th>${escapeHtml(label)}</th><td class="num">${escapeHtml(value)}${unit ? ` ${unit}` : ""}</td></tr>`;
}

export function mahonyWorkedHtml(frame: ReviewFrame): string {
  const step = frame.mahony;
  if (!step || frame.estimate.id !== "mahony") {
    const note = frame.estimate.id !== "mahony" ? "当前算法不适用" : "本帧未记录手算快照，请开启手算并重新采集";
    return `<p class="dim">Mahony 单帧手算：${note}。</p>`;
  }
  const independent = qIntegrate(step.qInput, step.omega, step.dt);
  const difference = qAngleBetween(independent, step.qFinal) * DEG;
  const { raw, consumed } = frame.input;
  const imu = (v: typeof consumed) => `${vec(v.gyro)} / ${vec(v.accel)} / ${raw.hasMag === false ? "缺磁" : vec(v.mag)}`;
  const magnetic = raw.hasMag === false ? "缺磁" : frame.estimate.magEnabled === false ? "磁力计已禁用"
    : step.magEvaluated && !step.magContribution ? "磁场强度异常，未应用" : vec(step.magContribution);
  const truth = frame.truth.q;
  const ordinary = truth && axisErrorView(qMul(truth, qConj(step.qFinal)));
  const errors = (e: ReviewFrame["errors"] | null) => e && truth
    ? `${fmt(e.totalDeg)}° / ${fmt(e.tiltDeg)}° / ${fmt(e.yawDeg)}°` : "不可用";
  const gate = step.accelUsed
    ? `观测通过（拒绝候选 ${step.wouldReject}，强制放行 ${step.forceAccept}）`
    : `${step.wouldReject ? "门控拒绝" : "加计无效"}：重力叉积、比例和积分项未应用，磁项未评估，陀螺继续积分`;
  const aligned = frame.aligned
    ? `<p class="warn">本帧先更新再粗对准，qFinal 为对准前姿态。</p>`
    : "";
  return `<section class="review-block mahony-worked" data-mahony-worked>
    <h4>Mahony 单帧手算 · 生产快照</h4>
    <p class="dim">${escapeHtml(gate)}。I 缩放不回写积分器。</p>
    ${aligned}
    <div class="tscroll"><table class="docs-table"><tbody>
      ${row("源帧原始陀螺 / 加计 / 磁", imu(raw), "rad/s · m/s² · μT")}
      ${row("实际消费陀螺 / 加计 / 磁", imu(consumed), "rad/s · m/s² · μT")}
      ${row("预测重力 / 实测重力", `${vec(step.predictedGravity)} / ${vec(step.measuredGravity)}`)}
      ${row("候选重力叉积（实测×预测）", vec(step.gravityCross))}
      ${row("实际加权磁贡献", magnetic)}
      ${row("实际合成误差", vec(step.appliedError))}
      ${row("积分器 before → after", `${vec(step.eIntBefore)} → ${vec(step.eIntAfter)}`)}
      ${row("I 输出缩放", fmt(step.iScale))}
      ${row("Kp / Ki / 本步有效 Kp", `${fmt(step.kp)} / ${fmt(step.ki)} / ${fmt(step.kP)}`)}
      ${row("比例项 P / 积分项 I", `${vec(step.pTerm)} / ${vec(step.iTerm)}`, "rad/s")}
      ${row("最终角速度 ω", vec(step.omega), "rad/s")}
      ${row("步长 dt", fmt(step.dt), "s")}
      ${row("更新前 qInput", quat(step.qInput))}
      ${row("生产 qFinal", quat(step.qFinal))}
      ${row("独立 qIntegrate 核对", quat(independent))}
      ${row("独立核对角差", `${fmt(difference, 9)}°（${difference <= 1e-6 ? "一致" : "需检查"}）`)}
      ${row("同帧参考 q", truth ? quat(truth) : "不可用")}
      ${row("普通更新误差（总角 / 倾角 / 偏航）", errors(ordinary))}
      ${frame.aligned ? row("粗对准后 q", quat(frame.estimate.q)) + row("粗对准后误差（总角 / 倾角 / 偏航）", errors(frame.errors)) : ""}
    </tbody></table></div>
    <p class="dim">${step.magContribution ? `磁模式：${escapeHtml(step.magMode)}，权重 0.5。` : ""}</p>
  </section>`;
}
