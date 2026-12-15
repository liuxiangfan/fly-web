import assert from "node:assert/strict";
import test from "node:test";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { InsIntegrator } from "../src/core/ins";
import { scenarios } from "../src/core/scenarios";
import { runTrace } from "../src/core/runner";
import { World } from "../src/core/world";

const h = 1 / 500;
const ideal = defaultExperimentConfig().imu;
for (const key of Object.keys(ideal) as (keyof typeof ideal)[]) ideal[key] = 0;

test("恒加速 4 s 的水平位移约 12 m，位置误差接近零", () => {
  const world = new World(scenarios.constantAccel, 7);
  const ins = new InsIntegrator();
  for (let i = 0; i < 4 / h; i++) {
    const sample = world.step(h, ideal);
    ins.step(world.q, sample.accel, h);
  }
  const distance = ins.horizontalDrift();
  const error = ins.positionError(world.posNed);
  assert.ok(Math.abs(distance - 12) < 0.05 && error !== null && error < 1e-6);
  assert.equal(ins.positionError(null), null, "缺少位置真值时不得把位移当误差");
  assert.equal(ins.positionError([ins.p[0], ins.p[1], 3]), 3, "误差包含垂直分量");
  console.log({ distance, error });
});

test("教材 30 s 默认悬停的五算法水平位移来自同一条解算轨迹", () => {
  const trace = runTrace(defaultExperimentConfig());
  assert.equal(trace.steps.length, 15000);
  const actual = trace.estimatorIds.map((id, i) => {
    const ins = new InsIntegrator();
    for (const s of trace.steps) ins.step(s.quats[i], s.consumed.accel, s.dt);
    return [id, ins.horizontalDrift().toFixed(2)];
  });
  assert.deepEqual(actual, [["pure", "700.41"], ["comp", "58.70"], ["mahony", "40.75"], ["madg", "41.83"], ["kalman", "3.33"]]);
});

test("运动中开启 INS，梯形积分从开启时的速度和加速度接续", () => {
  for (const name of ["constantAccel", "coordinatedTurn"]) {
    const world = new World(scenarios[name], 99);
    const ins = new InsIntegrator();
    for (let i = 0; i < 509; i++) world.step(h, ideal);
    const origin = [...world.posNed];
    ins.reset(world.velNed, world.currentAccelWorld);
    for (let i = 0; i < 5000; i++) {
      const sample = world.step(h, ideal);
      ins.step(world.q, sample.accel, h);
    }
    const [n, e, d] = world.posNed.map((v, i) => v - origin[i]);
    assert.ok(ins.positionError([n, e, d])! < 1e-6, name);
  }
});

test("协调转弯使用剧本初速，静止重置不继承速度", () => {
  const world = new World(scenarios.coordinatedTurn, 99);
  const ins = new InsIntegrator(), wrong = new InsIntegrator();
  world.reset();
  ins.reset(world.velNed);
  assert.deepEqual(ins.v, [8, 0, 0]);
  assert.notEqual(ins.v, world.velNed);
  for (let i = 0; i < 10 / h; i++) {
    const sample = world.step(h, ideal);
    ins.step(world.q, sample.accel, h);
    wrong.step(world.q, sample.accel, h);
  }
  const error = ins.positionError(world.posNed), wrongError = wrong.positionError(world.posNed);
  assert.ok(error !== null && error < 1e-3);
  assert.ok(wrongError !== null && Math.abs(wrongError - 80) < 1e-3);
  console.log({ error, wrongError });
  world.setScenario("hover");
  world.reset();
  ins.reset(world.velNed);
  assert.deepEqual(ins.snapshot(), { v: [0, 0, 0], p: [0, 0, 0], t: 0 });
});
