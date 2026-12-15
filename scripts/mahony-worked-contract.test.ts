import assert from "node:assert/strict";
import test from "node:test";
import { MathUtils, Quaternion, Vector3 } from "three";
import { MahonyEstimator, type MagMode, type MahonyStepSnapshot } from "../src/estimators";
import type { ImuSample } from "../src/core/imu";
import { axisErrorView } from "../src/core/observability";
import { qConj, qMul, type Quat, type V3 } from "../src/core/quat";
import { buildReviewFrame } from "../src/core/review-buffer";
import { SolveLoop, type SolveContext } from "../src/core/solve-loop";
import { TruthTrack } from "../src/core/truth-track";
import { mahonyWorkedHtml } from "../src/ui/mahony-frame-worked";

const dt = 0.05, kp = 1.3, ki = 0.2;
const parts = (q: Quat) => [q.w, q.x, q.y, q.z];
const fixed = (v: number) => v.toFixed(6);
const vec = (v: number[]) => `[${v.map(fixed).join(", ")}]`;
const truthAt = (angle: number) => new Quaternion().setFromAxisAngle(new Vector3(1, -2, 3).normalize(), angle);
function near(label: string, actual: number[], expected: number[]): void {
  assert.equal(actual.length, expected.length, label);
  for (const [i, v] of expected.entries()) {
    assert(Math.abs(actual[i] - v) < 1e-12, `${label}[${i}]: ${actual[i]} ≠ ${v}`);
  }
}

// 生产路径：先积累非零历史，再取回放源帧 [0.05, 0.15] 的第一个子步。粗对准由 SolveLoop 触发。
function capture(mode: MagMode | "拒绝" | "对准" | "禁磁" | "缺磁" | "异常" = "full") {
  const estimator = new MahonyEstimator();
  estimator.setParams({ kp, ki });
  estimator.rampEnabled = mode !== "拒绝";
  estimator.magMode = mode === "yaw" ? "yaw" : "full";
  estimator.magEnabled = mode !== "禁磁";
  estimator.update([0.4, -0.1, 0.7], [0, 2.8, 9.6], [30, 0, 40], dt);
  const raw: ImuSample = {
    gyro: [0.01, -0.02, 0.03], accel: mode === "拒绝" ? [10.4, 0.1, 0.1] : [2.4, -0.7, 9.7],
    mag: mode === "缺磁" ? [0, 0, 0] : mode === "异常" ? [200, 14, 41] : [29, 14, 41], hasMag: mode !== "缺磁",
  };
  const track = new TruthTrack();
  track.push(dt, { w: 1, x: 0, y: 0, z: 0 });
  track.commit();
  const { w, x, y, z } = truthAt(0.6);
  track.push(0.15, { w, x, y, z });
  let source!: MahonyStepSnapshot, ctx!: SolveContext;
  estimator.diagnostics = s => { source = s; };
  new SolveLoop({
    estimators: [estimator], solveRateHz: 0, magEnabled: estimator.magEnabled,
    autoCoarseAlign: mode === "对准", stillSec: dt,
    calibrate: { accel: ([x, y, z]) => [x - 0.4, y - 0.1, z - 0.1], mag: ([x, y, z]) => [x - 1, y - 3, z - 1] },
    onSolve: c => { ctx = c; },
  }).applyFrame(raw, 0.1, 0.15, dt, 1);
  assert(source && ctx);
  const truthQ = track.at(ctx.t)!;
  const errors = axisErrorView(qMul(truthQ, qConj(estimator.q)))!;
  const consumed = { gyro: ctx.sample.gyro, accel: ctx.accel, mag: ctx.mag };
  const frame = buildReviewFrame({
    runId: 1, seq: 0, t: ctx.t, sourceT: ctx.sourceT, truthKind: "external", truthQ,
    estimateId: estimator.id, estimateQ: estimator.q, magEnabled: estimator.magEnabled,
    raw, consumed, telemetry: estimator.telemetry, ...errors, mahony: source, aligned: ctx.aligned,
  });
  assert(frame.mahony);
  const html = mahonyWorkedHtml(frame);
  const rows = Object.fromEntries([...html.matchAll(/<th>([^<]+)<\/th><td class="num">([^<]+)<\/td>/g)].map(([, k, v]) => [k, v]));
  return { frame, s: frame.mahony, source, truthQ, raw, consumed, html, rows };
}

// 独立参照只用 Three.js 的向量、轴角和四元数运算，不调用生产旋转、积分或误差函数。
function increment(omega: Vector3): Quaternion {
  return new Quaternion().setFromAxisAngle(omega.clone().normalize(), omega.length() * dt);
}
function errorsOf(q: Quaternion): number[] {
  const truth = truthAt(0.3); // 子步在两端点正中，不能用 0.6 rad 的源帧终点。
  const total = MathUtils.radToDeg(truth.angleTo(q));
  const { x, y, z } = truth.multiply(q.clone().invert());
  const k = total / Math.hypot(x, y, z);
  return [total, k * Math.hypot(x, y), k * Math.abs(z)];
}
const degrees = (v: number[]) => v.map(n => `${fixed(n)}°`).join(" / ");

for (const mode of ["full", "yaw", "拒绝", "对准"] as const) {
  test(`Mahony ${mode}：从消费 IMU 独立复算到同帧误差，逐项核对快照及六位显示`, t => {
    const { frame, s, html, rows } = capture(mode);
    const rejected = mode === "拒绝", aligned = mode === "对准";
    const gyro: V3 = [0.01, -0.02, 0.03], accel: V3 = rejected ? [10, 0, 0] : [2, -0.8, 9.6], mag: V3 = [28, 11, 40];
    const gain = (age: number) => kp * (rejected ? 1 : 6 - 2 * age);
    // 初始单位姿态，首步重力叉积 [0.28, 0, 0]，磁叉积为零。
    const before = new Vector3(0.28 * dt, 0, 0);
    const input = increment(new Vector3(0.4 + 0.28 * gain(dt) + ki * before.x, -0.1, 0.7));
    const inv = input.clone().invert();
    const predicted = new Vector3(0, 0, 1).applyQuaternion(inv);
    const measured = new Vector3(...accel).normalize();
    const cross = measured.clone().cross(predicted);
    const m = new Vector3(...mag).normalize();
    const h = m.clone().applyQuaternion(input);
    const dip = mode === "yaw" ? MathUtils.degToRad(49) : Math.atan2(h.z, Math.hypot(h.x, h.y));
    const magnetic = m.cross(new Vector3(Math.cos(dip), 0, Math.sin(dip)).applyQuaternion(inv)).multiplyScalar(0.5);
    if (mode === "yaw") magnetic.set(0, 0, magnetic.z);
    const error = rejected ? new Vector3() : cross.clone().add(magnetic);
    const after = before.clone().addScaledVector(error, dt);
    const p = error.clone().multiplyScalar(gain(2 * dt));
    const i = rejected ? new Vector3() : after.clone().multiplyScalar(ki);
    const omega = new Vector3(...gyro).add(p).add(i);
    const final = input.clone().multiply(increment(omega)).normalize();
    const ordinaryErrors = errorsOf(final);

    near("子步 / 源帧 / dt / 增益 / I 缩放", [frame.t, frame.input.sourceT!, s.dt, s.kp, s.ki, s.kP, s.iScale], [0.1, 0.15, dt, kp, ki, gain(0.1), 1]);
    near("同帧真值", parts(frame.truth.q!), parts(truthAt(0.3)));
    near("qInput", parts(s.qInput), parts(input));
    near("qFinal", parts(s.qFinal), parts(final));
    assert.match(html, /Mahony 单帧手算/);
    assert.equal(frame.aligned, aligned);
    assert.equal(s.accelUsed, !rejected);
    assert.equal(s.wouldReject, rejected);
    assert.equal(s.forceAccept, false);
    assert.equal(s.magMode, mode === "yaw" ? "yaw" : "full");
    assert.equal(s.magEvaluated, !rejected);
    assert(cross.length() > 0.1 && Math.abs(magnetic.z) > 0.01);
    if (rejected) {
      assert.equal(s.magContribution, null);
      assert.deepEqual(s.eIntAfter, s.eIntBefore);
      assert.match(html, /门控拒绝.*比例.*积分.*未应用.*磁项未评估/);
      assert.equal(rows["实际加权磁贡献"], "未评估");
    } else {
      near("加权磁项", s.magContribution!, magnetic.toArray());
      assert.equal(rows["实际加权磁贡献"], vec(magnetic.toArray()));
      assert(html.includes(`磁模式：${s.magMode}，权重 0.5`));
    }
    const expected = { predictedGravity: predicted, measuredGravity: measured, gravityCross: cross, appliedError: error,
      eIntBefore: before, eIntAfter: after, pTerm: p, iTerm: i, omega };
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) near(key, s[key], expected[key].toArray());
    assert.deepEqual(s.gyro, gyro);
    near("消费加计", frame.input.consumed.accel, accel);
    near("消费磁", frame.input.consumed.mag, mag);
    const imu = (a: V3, m: V3) => `${vec(gyro)} / ${vec(a)} / ${vec(m)} rad/s · m/s² · μT`;
    assert.equal(rows["源帧原始陀螺 / 加计 / 磁"], imu(rejected ? [10.4, 0.1, 0.1] : [2.4, -0.7, 9.7], [29, 14, 41]));
    assert.equal(rows["实际消费陀螺 / 加计 / 磁"], imu(accel, mag));
    assert.equal(rows["预测重力 / 实测重力"], `${vec(predicted.toArray())} / ${vec(measured.toArray())}`);
    assert.equal(rows["候选重力叉积（实测×预测）"], vec(cross.toArray()));
    assert.equal(rows["实际合成误差"], vec(error.toArray()));
    assert.equal(rows["积分器 before → after"], `${vec(before.toArray())} → ${vec(after.toArray())}`);
    assert.equal(rows["I 输出缩放"], fixed(1));
    assert.equal(rows["Kp / Ki / 本步有效 Kp"], [kp, ki, gain(0.1)].map(fixed).join(" / "));
    assert.equal(rows["比例项 P / 积分项 I"], `${vec(p.toArray())} / ${vec(i.toArray())} rad/s`);
    assert.equal(rows["最终角速度 ω"], `${vec(omega.toArray())} rad/s`);
    assert.equal(rows["步长 dt"], `${fixed(dt)} s`);
    assert.equal(rows["更新前 qInput"], vec(parts(input)));
    assert.equal(rows["生产 qFinal"], vec(parts(final)));
    assert.equal(rows["独立 qIntegrate 核对"], vec(parts(final)));
    assert.equal(rows["独立核对角差"], "0.000000000°（一致）");
    assert.equal(rows["同帧参考 q"], vec(parts(truthAt(0.3))));
    assert.equal(rows["普通更新误差（总角 / 倾角 / 偏航）"], degrees(ordinaryErrors));
    const { w, x, y, z } = frame.estimate.q;
    const estimate = new Quaternion(x, y, z, w);
    const errors = frame.errors;
    near("回看误差", [errors.totalDeg!, errors.tiltDeg!, errors.yawDeg!], errorsOf(estimate));
    if (aligned) {
      assert(estimate.angleTo(final) > 0.1);
      near("对准重力", measured.applyQuaternion(estimate).toArray(), [0, 0, 1]);
      const field = new Vector3(...mag).applyQuaternion(estimate);
      assert(field.x > 0 && Math.abs(field.y) < 1e-12);
      assert.equal(rows["粗对准后 q"], vec(parts(estimate)));
      assert.equal(rows["粗对准后误差（总角 / 倾角 / 偏航）"], degrees(errorsOf(estimate)));
      t.diagnostic(`C4 粗对准前 ${degrees(ordinaryErrors)}，对准后 ${degrees(errorsOf(estimate))}`);
    } else {
      assert.deepEqual(frame.estimate.q, s.qFinal);
      near("遥测角速度", frame.telemetry.rate, omega.toArray());
      assert.doesNotMatch(html, /粗对准后误差/);
    }
    if (mode === "full") {
      const maxDiff = Math.max(...parts(final).map((v, j) => Math.abs(v - parts(s.qFinal)[j])));
      t.diagnostic(`C4 full t=${fixed(frame.t)} s，sourceT=${fixed(frame.input.sourceT!)} s，独立复算 qFinal 最大分量差 ${maxDiff.toExponential(3)}\n` +
        Object.entries(rows).map(([k, v]) => `${k} ${v}`).join("\n"));
    }
  });
}

test("积分限幅只缩放输出，下一步仍读到未截断的积分器", () => {
  const e = new MahonyEstimator();
  e.accelGate = false;
  e.kp = e.ki = 0;
  const step = () => e.update([0, 0, 0], [0, 9.80665, 0], [0, 0, 0], 1 / 32);
  for (let n = 0; n < 161; n++) step();
  e.ki = ki;
  let s!: MahonyStepSnapshot;
  e.diagnostics = snapshot => { s = snapshot; };
  step();
  near("I 限幅", [s.eIntBefore[0], s.eIntAfter[0], s.iScale, ...s.iTerm], [161 / 32, 162 / 32, 160 / 162, 5 * ki, 0, 0]);
});

for (const mode of ["禁磁", "缺磁", "异常"] as const) {
  test(`磁项状态：${mode}，不编造零修正`, () => {
    const { s, rows } = capture(mode);
    assert.equal(s.magEvaluated, mode !== "禁磁"); // 缺磁时 SolveLoop 仍向估计器传零占位，来源由 hasMag 区分。
    assert.equal(s.magContribution, null);
    assert.deepEqual(s.appliedError, s.gravityCross);
    assert.equal(rows["实际加权磁贡献"], mode === "禁磁" ? "磁力计已禁用" : mode === "缺磁" ? "缺磁" : "磁场强度异常，未应用");
    if (mode === "缺磁") {
      for (const key of ["源帧原始陀螺 / 加计 / 磁", "实际消费陀螺 / 加计 / 磁"]) {
        assert.match(rows[key], /\/ 缺磁/);
        assert.doesNotMatch(rows[key], /\[0\.000000, 0\.000000, 0\.000000\]/);
      }
    }
  });
}

test("直接检查 buildReviewFrame 产物与源快照、IMU、真值隔离，缺真值或快照不补值", () => {
  const { frame, source, raw, consumed, truthQ, html } = capture();
  assert.notEqual(frame.mahony, source);
  assert.deepEqual(frame.mahony, source);
  for (const key of Object.keys(source) as (keyof MahonyStepSnapshot)[]) {
    const v = source[key];
    if (!v || typeof v !== "object") continue;
    assert.notEqual(frame.mahony![key], v, key);
    if (Array.isArray(v)) v[0] = 99;
    else v.w = 99;
  }
  raw.mag[0] = consumed.accel[0] = truthQ.w = 99;
  assert.notEqual(frame.mahony!.qInput.w, 99);
  assert.notEqual(frame.mahony!.eIntAfter[0], 99);
  assert.equal(mahonyWorkedHtml(frame), html);
  const missing = mahonyWorkedHtml({ ...frame, truth: { kind: "mahony", q: null } });
  assert.match(missing, /普通更新误差[^<]*<\/th><td class="num">不可用</);
  assert.match(mahonyWorkedHtml({ ...frame, mahony: null }), /未记录手算快照/);
  assert.match(mahonyWorkedHtml({ ...frame, estimate: { ...frame.estimate, id: "madg" } }), /不适用/);
});
