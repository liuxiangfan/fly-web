/** npx tsx scripts/tuning-strategy-contract.test.ts；不访问真实上游，不改既有测试链。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { runExperiment, type HeadlessRunResult } from "../src/core/runner";
import type { ExperimentConfig } from "../src/core/experiment-config";
import { acceptCandidate, candidateKey, KALMAN_AI_TUNING_POLICY } from "../src/core/tuning-spec";
import { SEEDS, taskFor } from "./fixtures/kalman-robustness";
import { AdviceFailure, candidateLedger, connectAdviser, DESIGN, parseOptions, refineAround, runBenchmark } from "./tuning-strategy-benchmark";
// @ts-ignore 只导入协议校验函数；不会启动代理、读取配置或调用模型。
import { validateAiSummary } from "./tuning-ai-server.mjs";

// 使用一次真实内核结果作结构模板。以下受控指标仅用于编排反例，不是性能/收益证据。
let template: HeadlessRunResult;
function controlledRun(config: ExperimentConfig, score: number): HeadlessRunResult {
  template ??= runExperiment({ ...structuredClone(DESIGN.cases[0].config), seed: DESIGN.seeds.searchSeeds[0] }, { trackNumericalHealth: true });
  const run = structuredClone(template);
  run.config = structuredClone(config);
  const metric = run.metrics.find(m => m.id === "kalman")!;
  Object.assign(metric, { steadyRmse: score, rmse: score, p95: 8, max: 9, convergedAt: 1,
    numericalHealthChecked: true, numericalFaults: 0, covarianceResets: 0 });
  return run;
}
const isBaseline = (config: ExperimentConfig) => candidateKey(config.estimators.kalman.params as typeof DESIGN.baseline) === candidateKey(DESIGN.baseline);
const scoredRun = (config: ExperimentConfig) => controlledRun(config, isBaseline(config) ? 2
  : 0.1 + Math.abs(config.estimators.kalman.params.gyroNoiseDps - 0.14) + Math.abs(config.estimators.kalman.params.obsNoise - 0.17));

test("设计在读取结果前冻结：新3+8种子不重用 robustness，20/12有效网格，生产门槛不放宽", () => {
  assert.ok(Object.isFrozen(DESIGN.cases[0].config.imu));
  assert.equal(DESIGN.seeds.searchSeeds.length, 3);
  assert.equal(DESIGN.seeds.holdoutSeeds.length, 8);
  const seeds = [...DESIGN.seeds.searchSeeds, ...DESIGN.seeds.holdoutSeeds];
  assert.equal(new Set(seeds).size, 11);
  assert.ok(seeds.every(s => ![...SEEDS.searchSeeds, ...SEEDS.holdoutSeeds].includes(s)));
  for (const [grid, count] of [[DESIGN.grid20, 20], [DESIGN.grid12, 12]] as const) {
    const ledger = candidateLedger();
    grid.forEach(v => assert.ok(ledger.take(v)));
    assert.equal(ledger.counts.effective, count);
    assert.equal(ledger.counts.duplicates, 0);
  }
  const task = structuredClone(taskFor(DESIGN.cases[0].config));
  task.policy = structuredClone(KALMAN_AI_TUNING_POLICY);
  task.budget.maxCandidates = 20;
  assert.equal(acceptCandidate(task, DESIGN.grid20[1], "grid", new Set()).ok, false);
  assert.equal(acceptCandidate(task, DESIGN.grid12[0], "refine", new Set()).ok, false);
});

test("量化碰撞、跨轮去重、基线不计预算，非法和超额分别记账", () => {
  const ledger = candidateLedger(2);
  assert.deepEqual(ledger.take({ gyroNoiseDps: 0.021, obsNoise: 0.121 }), { gyroNoiseDps: 0.02, obsNoise: 0.12 });
  assert.equal(ledger.take({ gyroNoiseDps: 0.024, obsNoise: 0.12 }), null);
  assert.equal(ledger.take(DESIGN.baseline), null);
  assert.equal(ledger.take({ gyroNoiseDps: 10, obsNoise: 0.2 }), null);
  assert.equal(ledger.take({ gyroNoiseDps: 0.1, obsNoise: 0.2, kp: 1 }), null);
  assert.ok(ledger.take({ gyroNoiseDps: 0.2, obsNoise: 0.2 }));
  assert.equal(ledger.take({ gyroNoiseDps: 0.02, obsNoise: 0.12 }), null, "第二轮的旧有效值不能再计数");
  assert.equal(ledger.take({ gyroNoiseDps: 0.3, obsNoise: 0.3 }), null);
  assert.deepEqual(ledger.counts, { proposed: 8, effective: 2, duplicates: 3, baselineCollisions: 1, invalid: 2, overBudget: 1, failed: 0 });
});

test("局部边界碰撞不补位，候选不足如实保留", () => {
  const ledger = candidateLedger();
  DESIGN.grid12.forEach(v => ledger.take(v));
  const proposals = refineAround({ gyroNoiseDps: 0.01, obsNoise: 0.005 });
  assert.equal(proposals.length, 8);
  proposals.forEach(v => ledger.take(v));
  assert.equal(ledger.counts.effective, 15);
  assert.equal(ledger.counts.duplicates, 5);
});

test("无 --live 连 session 也不发送；显式 origin、模式互斥和危险地址边界", async () => {
  let calls = 0;
  const blockedFetch: typeof fetch = async () => { calls++; throw new Error("must not send"); };
  assert.equal(await connectAdviser(parseOptions([]), blockedFetch), null);
  assert.equal(await connectAdviser(parseOptions(["--ai-origin=http://127.0.0.1:8787"]), blockedFetch), null);
  assert.equal((await connectAdviser(parseOptions(["--fixture"]), blockedFetch))?.source, "fixture");
  assert.equal(calls, 0);
  for (const args of [["--live"], ["--fixture", "--live"], ["--fixture", "--ai-origin=http://127.0.0.1:8787"],
    ["--ai-origin=https://example.com:443", "--live"], ["--ai-origin=http://user:key@127.0.0.1:8787"],
    ["--ai-origin=http://127.0.0.1:8787/path"], ["--ai-origin=http://127.0.0.1:8787?key=x"], ["--unknown"]]) {
    assert.throws(() => parseOptions(args));
  }
});

test("全部锁定之后才读取共同留出；所有试次同seed同工况，留出退化不试第二名", async () => {
  const timeline: string[] = [];
  const held: Array<{ scenario: string; seed: number; key: string }> = [];
  const report = await runBenchmark({
    onEvent: e => timeline.push(e),
    runner: config => {
      if (DESIGN.seeds.holdoutSeeds.includes(config.seed)) {
        assert.deepEqual(timeline.slice(0, 3), ["locked:grid20", "locked:grid12-refine8", "holdout:begin"]);
        held.push({ scenario: config.scenario, seed: config.seed, key: candidateKey(config.estimators.kalman.params as typeof DESIGN.baseline) });
        return controlledRun(config, isBaseline(config) ? 2 : 4);
      }
      assert.equal(timeline.includes("holdout:begin"), false);
      return scoredRun(config);
    },
  });
  assert.equal(report.ai.status, "not-run");
  assert.equal(report.ai.reason, "no-service");
  assert.equal(report.results.length, 2);
  for (const result of report.results) {
    assert.equal(result.selection.kind, "locked");
    assert.equal(result.holdout.acceptance.kind, "keep-baseline");
    assert.equal(result.holdout.acceptance.candidate, null);
    assert.deepEqual(result.finalValues, DESIGN.baseline);
    assert.equal(result.retainBaseline, true);
    const expected = DESIGN.cases.flatMap(c => DESIGN.seeds.holdoutSeeds.map(seed => `${c.caseId}/${seed}`));
    assert.deepEqual(result.holdout.trials.map(p => `${p.scenario}/${p.seed}`), expected);
    assert.equal(result.holdout.trials.length, 24);
  }
  assert.equal(held.length, 24 * 3, "共同基线24 + 两策略唯一锁定各24，没有第二名");
  assert.ok(held.every(r => [candidateKey(DESIGN.baseline), ...report.results.map(r => candidateKey(r.locked))].includes(r.key)));
  assert.equal(report.baselineRetention.fraction, 1);
});

test("无改善保留基线；细化缺口不宣称严格等量；不额外复算留出候选", async () => {
  const report = await runBenchmark({ runner: config => controlledRun(config, 1) });
  assert.ok(report.results.every(r => r.selection.kind === "keep-baseline" && r.retainBaseline));
  assert.ok(report.results.every(r => candidateKey(r.locked) === candidateKey(DESIGN.baseline)));
  assert.equal(report.trialCounts.holdout, 24);
  assert.equal(report.results[0].actualCandidates, 20);
  assert.ok(report.results[1].deficit > 0);
  assert.equal(report.matchedActualBudgets, false);
});

test("数值失败消耗唯一候选预算；未知 usage/cost 不编造，失败后不增加请求", async () => {
  let calls = 0;
  const report = await runBenchmark({ runner: scoredRun, adviser: {
    source: "fixture", identity: {}, async advise() { calls++; throw new AdviceFailure("controlled-failure", true); },
  } });
  const ai = report.results[2];
  assert.equal(calls, 1);
  assert.equal(ai.requests[0].forwarded, true);
  assert.equal(ai.actualCandidates, 12);
  assert.equal(ai.deficit, 8);
  assert.equal(ai.requestFailureRate, 1);
  assert.equal(ai.usage, null);
  assert.equal(ai.cost, null);
  const failed = await runBenchmark({ runner: config => {
    if (DESIGN.seeds.searchSeeds.includes(config.seed) && config.estimators.kalman.params.gyroNoiseDps === 0.14) throw new Error("controlled numerical failure");
    return scoredRun(config);
  } });
  assert.equal(failed.results[0].actualCandidates, 20);
  assert.equal(failed.results[0].counts.failed, 4);
  assert.equal(failed.results[0].successfulCandidates, 16);
  assert.equal(failed.results[0].deficit, 0);
  assert.equal(failed.trialCounts.failed, 4);
});

test("fixture两轮实际去重；AI只接收选参摘要，兼容现有代理白名单且小于100kB", async () => {
  const fixture = (await connectAdviser(parseOptions(["--fixture"])))!;
  const original = fixture.advise;
  let requests = 0, firstKeys: string[] = [];
  const summaries: Parameters<typeof original>[0][] = [];
  fixture.advise = async summary => {
    summaries.push(summary);
    return original(summary);
  };
  const report = await runBenchmark({ runner: scoredRun, adviser: fixture });
  for (const summary of summaries) {
    requests++;
    assert.equal(validateAiSummary(summary), true);
    const text = JSON.stringify(summary);
    assert.ok(Buffer.byteLength(text) < 100000);
    assert.doesNotMatch(text, /"holdout"|"holdoutSeeds"|"finalQuats"|"frames"|"apiKey"/);
    assert.ok(summary.baseline.runs.every(r => DESIGN.seeds.searchSeeds.includes(r.seed as number)));
    if (requests === 1) firstKeys = summary.search.map(r => candidateKey(r.candidate));
    else {
      assert.equal(summary.search.length, 15);
      assert.deepEqual(summary.search.slice(0, 12).map(r => candidateKey(r.candidate)), firstKeys);
      assert.equal(summary.round?.candidatesUsed, 3);
    }
  }
  assert.equal(requests, 2);
  const ai = report.results[2];
  assert.equal(ai.source, "fixture");
  assert.equal(ai.actualCandidates, 18);
  assert.equal(ai.deficit, 2);
  assert.equal(ai.counts.duplicates, 2);
  assert.deepEqual(ai.requests.map(r => r.effective), [3, 3]);
  assert.match(report.conclusion, /fixture-orchestration-only/);
  assert.equal(report.timeline[2], "locked:grid12-ai8");
  assert.equal(report.timeline[3], "holdout:begin");
});

test("live适配器只调用同源session+advise；SHA/令牌一致，身份只取session且不保存敏感字段", async () => {
  const paths: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); paths.push(url.pathname);
    assert.equal(url.origin, "http://127.0.0.1:8787");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("origin"), url.origin);
    if (url.pathname === "/api/ai/session") return Response.json({ configured: true, token: "session-secret", model: "session-model",
      upstreamHost: "controlled.invalid", revision: 7, hasKey: true, apiKey: "must-never-be-copied" });
    assert.equal(url.pathname, "/api/ai/advise");
    assert.equal(headers.get("x-tuning-session"), "session-secret");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.summarySha256, createHash("sha256").update(body.summaryText).digest("hex"));
    assert.equal(validateAiSummary(JSON.parse(body.summaryText)), true);
    return Response.json({ model: "do-not-trust-response-model", revision: 7, forwarded: true, usage: { total_tokens: 123, arbitrary: "discard" },
      suggestion: { schema: 1, kind: "quaternion-attitude-demo/ai-suggestion", observations: [], hypotheses: [], validation: [], risks: [], candidates: [] } });
  };
  const liveAdapter = (await connectAdviser(parseOptions(["--ai-origin=http://127.0.0.1:8787", "--live"]), fakeFetch))!;
  assert.equal(liveAdapter.identity.model, "session-model");
  // 使用受控 transport 后仍标 fixture，不把适配器测试伪称为 live 收益。
  const report = await runBenchmark({ runner: scoredRun, adviser: { ...liveAdapter, source: "fixture" } });
  assert.deepEqual(paths, ["/api/ai/session", "/api/ai/advise", "/api/ai/advise"]);
  assert.equal(report.results[2].actualCandidates, 12);
  assert.equal(report.results[2].usage?.total_tokens, 246);
  assert.equal(report.results[2].cost, null);
  assert.doesNotMatch(JSON.stringify(report), /session-secret|must-never-be-copied|do-not-trust-response-model|arbitrary/);
});
