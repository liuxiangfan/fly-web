/** A6：直接运行主界面的开始、结算和实时评分代码，隔离渲染器与硬件。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { ARCHIVE_IMU_CONTROLS, archiveUiSteps } from "../src/core/archive-ui";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import { runExperimentDetailed } from "../src/core/runner";
import { ErrorTracker } from "../src/core/stats";
import { CHALLENGES, type ChallengeSpec } from "../src/ui/challenges";

const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const section = main.slice(main.indexOf("// ---------- 参数整定挑战"), main.indexOf("function buildChallengeList("));
const js = ts.transpileModule(section, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function mount() {
  const metricsA = CHALLENGES.map(() => new ErrorTracker());
  const elements = new Map<string, ReturnType<typeof element>>();
  const events = new Map<string, (() => void)[]>();
  function element(id: string) {
    return {
      id, type: "range", value: "0", checked: false, textContent: "", innerHTML: "", ok: false,
      classList: { add() {}, remove() {}, toggle(_name: string, ok: boolean) { get(id).ok = ok; } },
      getAttribute() { return null; },
      addEventListener(type: string, fn: () => void) { events.set(type, [...events.get(type) ?? [], fn]); },
    };
  }
  function get(id: string) {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id)!;
  }
  const slider = (id: string, value: number | string) => { get(id).value = String(value); };
  const check = (id: string, value: boolean) => { get(id).type = "checkbox"; get(id).checked = value; };
  const host = {
    CHALLENGES, metricsA, ests: CHALLENGES.map(c => ({ id: c.grade.est })), state: { real: false, simTime: 0 },
    solveRunId: 0, abState: { on: false }, taskStripApi: null, archiveProbeDepth: 0, message: "", allowed: [] as string[],
    document: { getElementById: get, querySelectorAll: () => [get("imu-gyro-bias"), get("loop-toggle"), get("magcal-apply")] }, $: get,
    baselineDefaultOf: () => false, solveLoop: { autoCoarseAlign: false },
    DEFAULT_EXPERIMENT_CONFIG: defaultExperimentConfig(), applyNonUiTunings() {},
    toast(text: string) { host.message = text; },
    resetSim() { host.solveRunId++; for (const m of metricsA) m.reset(); },
    resetExperimentBaseline() { check("loop-toggle", false); },
    setSelectValue: slider, setSliderValue: slider, setCheckValue: check,
    setTaskContext(task: { allowedIds: string[] }) { host.allowed = task.allowedIds; },
  };
  const { startChallenge, settleChallenge, updateChallengeUi } = runInNewContext(
    `${js}\n;({startChallenge, settleChallenge, updateChallengeUi})`, host,
  );
  return {
    host, get, start: (c: ChallengeSpec) => startChallenge(c), live: (c: ChallengeSpec) => get(`ch-live-${c.id}`),
    settle(c: ChallengeSpec) { settleChallenge(c); return host.message; },
    samples(n = 375, deg = 1) {
      for (const m of metricsA) for (let i = 1; i <= n; i++) m.add(deg, i / 25);
      updateChallengeUi();
    },
    change(id: string, value: number | boolean | string) {
      if (typeof value === "boolean") check(id, value); else slider(id, value);
      for (const fn of events.get(typeof value === "number" ? "input" : "change") ?? []) fn();
    },
  };
}

for (const c of CHALLENGES) {
  for (const [operation, reason] of [["未开始", /未开始/], ["换题", /不是当前题/], ["换轮", /已重置/]] as const) {
    test(`${c.id} ${operation}，375 个 1° 样本不能借用`, () => {
      const h = mount();
      if (operation !== "未开始") h.start(c);
      if (operation === "换题") {
        h.samples();
        const next = CHALLENGES.find(other => other !== c)!;
        h.start(next);
        assert.match(h.settle(next), /样本不够（0 \/ 375）/);
      }
      if (operation === "换轮") h.host.resetSim();
      h.samples();
      assert.match(h.settle(c), reason);
      assert.equal(h.live(c).ok, false);
      assert.equal(h.get("sum-challenge").textContent, "0 / 3 通过");
    });
  }
  test(`${c.id} 改低陀螺零偏后调回仍拒绝，重新开始才恢复`, () => {
    const h = mount();
    h.start(c);
    const bias = "imu-gyro-bias";
    h.change(bias, 0);
    h.change(bias, c.sliders![bias]);
    h.samples();
    assert.match(h.settle(c), /固定工况已改变/);
    assert.equal(h.live(c).ok, false);
    assert.ok(!h.host.allowed.includes(bias));
    h.start(c);
    h.samples();
    assert.match(h.settle(c), /通过/);
  });
  test(`${c.id} 允许本题调参，374 拒绝，375 才判分，已通过不重复计数`, () => {
    const h = mount();
    h.start(c);
    for (const [id, value] of Object.entries(c.sliders!)) {
      if (!id.startsWith(`${c.grade.est}-`)) continue;
      assert.ok(h.host.allowed.includes(id));
      h.change(id, value * 2);
    }
    if (c.id === "mag-tune") h.change("magcal-apply", true);
    h.samples(374);
    assert.match(h.settle(c), /样本不够（374 \/ 375）/);
    assert.equal(h.live(c).ok, false);
    h.samples(1);
    assert.match(h.settle(c), /通过/);
    assert.equal(h.live(c).ok, true);
    h.start(c);
    h.samples(375, c.grade.limit + 1);
    assert.match(h.settle(c), /未达标/);
    assert.equal(h.get("sum-challenge").textContent, "1 / 3 通过");
  });
}

test("挑战结算保留微小超限差，实时读数与弹窗不能把失败显示成刚好达标", () => {
  const c = CHALLENGES[0];
  for (const excess of [0.001, 0.000001]) {
    const h = mount();
    h.start(c);
    h.samples(375, c.grade.limit + excess);
    const message = h.settle(c);
    assert.match(message, /未达标/);
    assert.doesNotMatch(message, /1\.65° > 1\.65°/);
    assert.doesNotMatch(h.get("challenge-note").innerHTML, /差 0\.00°/);
    assert.doesNotMatch(h.live(c).textContent, /现在 1\.65°/);
  }
});

for (const { id, params, expected } of [
  { id: "bias-tune", params: { kp: 4, ki: 0.3 }, expected: 1.5771156787207672 },
  { id: "vibration-tune", params: { beta: 0.2 }, expected: 2.0523583791089406 },
  { id: "mag-tune", params: { gyroNoiseDps: 0.05, obsNoise: 0.2 }, expected: 3.7020700200735233 },
] as const) {
  test(`${id} 固定工况下用生产求解器实算 15 秒并结算`, (t) => {
    const c = CHALLENGES.find(item => item.id === id)!;
    const h = mount();
    h.start(c);
    const cfg = defaultExperimentConfig();
    cfg.seed = 0x5eed;
    cfg.durationSec = 15;
    cfg.scenario = h.get("scenario-select").value;
    cfg.feedbackSource = c.grade.est;
    for (const [key, control, scale] of ARCHIVE_IMU_CONTROLS) {
      if (control in c.sliders!) cfg.imu[key] = Number(h.get(control).value) / scale;
    }
    cfg.estimators[c.grade.est].params = params;
    for (const step of archiveUiSteps(cfg)) {
      if (step.kind === "slider" && step.id.startsWith(`${c.grade.est}-`)) {
        assert.ok(h.host.allowed.includes(step.id), step.id);
        h.change(step.id, step.value);
      } else if (step.id in c.checks! || step.id in c.selects!) {
        const el = h.get(step.id);
        assert.equal(step.kind === "check" ? el.checked : el.value, step.value, step.id);
      }
    }

    // 与 main.ts 的 logRow 同相位，取 0.04、0.08、…、15 s，避免用 500 Hz 全帧 RMSE 代替评分。
    const series = runExperimentDetailed(cfg).series.find(s => s.id === c.grade.est)!;
    const tracker = h.host.metricsA[CHALLENGES.indexOf(c)];
    const stride = cfg.solveRateHz / 25;
    for (let i = stride - 1; i < series.t.length; i += stride) tracker.add(series.errDeg[i], series.t[i]);
    const { n, rmse } = tracker.summary();
    t.diagnostic(`seed=${cfg.seed} ${JSON.stringify(params)} n=${n} RMSE=${rmse}° 阈值=${c.grade.limit}°`);
    assert.equal(n, 375);
    assert.ok(Math.abs(rmse - expected) < 1e-9, `${rmse}° vs ${expected}°`);
    assert.ok(rmse <= c.grade.limit);
    assert.match(h.settle(c), /^通过/);
    assert.equal(h.live(c).ok, true);
  });
}
