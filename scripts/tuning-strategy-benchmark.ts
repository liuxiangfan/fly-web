/**
 * 独立 ESKF 离线实验，不是生产 TuningTask/应用证据；不改变 acceptCandidate。
 * npx tsx scripts/tuning-strategy-benchmark.ts
 * npx tsx scripts/tuning-strategy-benchmark.ts --fixture  # 仅编排，不证明模型收益
 * npx tsx scripts/tuning-strategy-benchmark.ts --ai-origin=http://127.0.0.1:8787 --live
 * 无 --live 不访问网络；不读取 AI 环境变量、配置文件或 Key。
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAiTuningSummary, validateAiSuggestion, type AiTuningSummary } from "../src/core/ai-advisor";
import { runExperiment, type HeadlessRunResult } from "../src/core/runner";
import type { ExperimentConfig } from "../src/core/experiment-config";
import type { TuningRunRecord } from "../src/core/tuning-protocol";
import { assessKalmanCandidate, evaluateHoldout, pairDelta, selectLockedCandidate, type TuningPair } from "../src/core/tuning-score";
import { applyTuningValues, candidateKey, effectiveTuningValues, kalmanGridProposals, KALMAN_AI_TUNING_POLICY,
  tuningSeedGroups, type KalmanValues, type TuningProposal } from "../src/core/tuning-spec";
import { CASES, freeze, POLICY, taskFor } from "./fixtures/kalman-robustness";
// @ts-ignore 复用无声明文件的项目测试工具。
import { testArtifactTempDir } from "./test-artifacts.mjs";
// @ts-ignore 同上。
import { sourceDigest, worktreeState } from "./source-digest.mjs";
// @ts-ignore 同上。
import { readProvenance } from "./build-provenance.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
const baseline: KalmanValues = { gyroNoiseDps: 1.99, obsNoise: 0.005 };
const cases = ["manual-noisy", "pitch-slow", "coordinated-turn"].map(id => {
  const item = structuredClone(CASES.find(c => c.caseId === id)!);
  item.config = applyTuningValues(item.config, baseline, "kalman");
  return item;
});
const parameters = taskFor(cases[0].config).parameters;
function logGrid(gyroCount: number, obsCount: number): KalmanValues[] {
  const axis = (min: number, max: number, count: number) => Array.from({ length: count }, (_, i) =>
    Math.exp(Math.log(min) + Math.log(max / min) * i / (count - 1)));
  return axis(0.01, 2, gyroCount).flatMap(gyroNoiseDps => axis(0.005, 1, obsCount).map(obsNoise => {
    const result = effectiveTuningValues(taskFor(cases[0].config), { gyroNoiseDps, obsNoise });
    if (!result.ok) throw new Error(result.error);
    return result.value as KalmanValues;
  }));
}

// 与已有 robustness 的 23122 不同；查看任何数值前冻结，不按结果调参或改阈值。
export const DESIGN = freeze({
  id: "eskf-offline-strategy/v1", seedBase: 0x20261206,
  seeds: tuningSeedGroups(0x20261206, "kalman"), baseline, cases, parameters,
  acceptance: POLICY, candidateBudget: 20, baselineCharged: false,
  grid20: logGrid(5, 4), grid12: kalmanGridProposals(taskFor(cases[0].config)),
  refinement: { maxProposals: 8, gyroFactor: 200 ** (1 / 6), obsFactor: 200 ** (1 / 4),
    rule: "8 log-neighbours around grid12 selected value (baseline if none); clamp then quantize; no replacement" },
  ai: { requestLimit: 2, candidatesPerRound: 4, candidateLimit: 8, retries: 0 },
  ordering: "gyro-major/obs-minor; refinement offsets [-1,0,1] excluding [0,0]; first evaluated wins ties",
  budgetRule: "20 unique non-baseline numerical attempts; failures consume slots; duplicates/invalids do not; no padding",
  holdoutRule: "lock ALL active strategies before any holdout execution; same 8 seeds; one value each; never runner-up",
  timingRule: "sequential independent numerical recomputation; no cross-strategy cache; shared baseline timed separately",
  scope: "ESKF only; three synthetic robustness cases, one poor baseline; not four-algorithm or hardware evidence",
});
if (new Set(DESIGN.grid20.map(candidateKey)).size !== 20 || DESIGN.grid20.some(v => candidateKey(v) === candidateKey(baseline))) {
  throw new Error("Frozen grid20 must contain 20 effective non-baseline values");
}

export function refineAround(center: KalmanValues): KalmanValues[] {
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
  return [-1, 0, 1].flatMap(x => [-1, 0, 1].filter(y => x !== 0 || y !== 0).map(y => ({
    gyroNoiseDps: clamp(center.gyroNoiseDps * DESIGN.refinement.gyroFactor ** x, 0.01, 2),
    obsNoise: clamp(center.obsNoise * DESIGN.refinement.obsFactor ** y, 0.005, 1),
  })));
}

/** 离线预算账本；故意不伪装 origin 绕过生产 acceptCandidate。 */
export function candidateLedger(limit = DESIGN.candidateBudget) {
  const seen = new Set<string>();
  const counts = { proposed: 0, effective: 0, duplicates: 0, baselineCollisions: 0, invalid: 0, overBudget: 0, failed: 0 };
  return { counts, take(raw: unknown): KalmanValues | null {
    counts.proposed++;
    const value = effectiveTuningValues(taskFor(cases[0].config), raw as TuningProposal);
    if (!value.ok) { counts.invalid++; return null; }
    const key = candidateKey(value.value);
    if (key === candidateKey(baseline) || seen.has(key)) {
      counts.duplicates++;
      if (key === candidateKey(baseline)) counts.baselineCollisions++;
      return null;
    }
    if (seen.size >= limit) { counts.overBudget++; return null; }
    seen.add(key); counts.effective++;
    return value.value as KalmanValues;
  } };
}

type Runner = (config: ExperimentConfig) => HeadlessRunResult | Promise<HeadlessRunResult>;
type Stage = "search" | "holdout";
type Strategy = "grid20" | "grid12-refine8" | "grid12-ai8";
type Candidate = { values: KalmanValues; source: string; pairs: TuningPair[]; elapsedMs: number; failure: string | null };
type Usage = { prompt_tokens: number | null; completion_tokens: number | null; total_tokens: number | null };
type AdviceReply = { candidates: unknown[]; usage: Usage | null; forwarded: boolean | null };
type Adviser = { source: "live" | "fixture"; identity: Record<string, unknown>;
  advise: (summary: AiTuningSummary) => Promise<AdviceReply> };
export class AdviceFailure extends Error {
  constructor(public code: string, public forwarded: boolean | null = null, public invalidResponse = false) { super(code); }
}
const usageOf = (value: unknown): Usage | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const count = (key: string) => typeof raw[key] === "number" && Number.isSafeInteger(raw[key]) && raw[key] >= 0 ? raw[key] as number : null;
  const usage = { prompt_tokens: count("prompt_tokens"), completion_tokens: count("completion_tokens"), total_tokens: count("total_tokens") };
  return Object.values(usage).some(v => v !== null) ? usage : null;
};

export function parseOptions(args: string[]) {
  let live = false, fixture = false, aiOrigin: string | null = null;
  for (const arg of args) {
    if (arg === "--live" && !live) live = true;
    else if (arg === "--fixture" && !fixture) fixture = true;
    else if (arg.startsWith("--ai-origin=") && aiOrigin === null) {
      const value = arg.slice("--ai-origin=".length);
      if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(value)) throw new Error("ai-origin requires http://127.0.0.1:<port>");
      const url = new URL(value);
      if (!url.port) throw new Error("ai-origin requires an explicit non-default port");
      aiOrigin = url.origin;
    } else throw new Error(`Unknown or repeated option: ${arg.split("=")[0]}`);
  }
  if (live && !aiOrigin || fixture && (live || aiOrigin)) throw new Error("Use --fixture alone, or --live with explicit --ai-origin");
  return { live, fixture, aiOrigin };
}

/** 不调用 /config 或 /test；真实服务身份只取 /session，不读取 Key。 */
export async function connectAdviser(options: ReturnType<typeof parseOptions>, fetchImpl: typeof fetch = fetch): Promise<Adviser | null> {
  if (options.fixture) return {
    source: "fixture", identity: { model: null, upstreamHost: null, protocol: "controlled-fixture" },
    async advise(summary) {
      const values = summary.round!.index === 1
        ? [{ gyroNoiseDps: 0.021, obsNoise: 0.12 }, { gyroNoiseDps: 0.024, obsNoise: 0.121 },
          { gyroNoiseDps: 0.15, obsNoise: 0.25 }, { gyroNoiseDps: 0.4, obsNoise: 0.4 }]
        : [{ gyroNoiseDps: 0.02, obsNoise: 0.12 }, { gyroNoiseDps: 0.08, obsNoise: 0.3 },
          { gyroNoiseDps: 0.12, obsNoise: 0.5 }, { gyroNoiseDps: 0.24, obsNoise: 0.6 }];
      return { candidates: values, usage: null, forwarded: false };
    },
  };
  if (!options.live) return null; // 即使给了 origin，也不探测 session。
  if (!options.aiOrigin) throw new Error("Missing explicit proxy origin");
  const origin = parseOptions([`--ai-origin=${options.aiOrigin}`, "--live"]).aiOrigin!;
  const sessionResponse = await fetchImpl(`${origin}/api/ai/session`, {
    headers: { origin }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!sessionResponse.ok) throw new AdviceFailure("session-http");
  const session = await sessionResponse.json();
  if (session.configured !== true || typeof session.token !== "string" || !session.token || typeof session.model !== "string") {
    throw new AdviceFailure("no-service");
  }
  return {
    source: "live", identity: { model: session.model, upstreamHost: session.upstreamHost ?? null,
      revision: session.revision ?? null, protocol: "OpenAI-compatible Chat Completions (proxy contract)", identitySource: "/api/ai/session" },
    async advise(summary) {
      const summaryText = JSON.stringify(summary);
      if (Buffer.byteLength(summaryText) > 100000) throw new AdviceFailure("summary-too-large", false);
      let response: Response;
      try {
        response = await fetchImpl(`${origin}/api/ai/advise`, { method: "POST", redirect: "error",
          headers: { origin, "content-type": "application/json", "x-tuning-session": session.token },
          body: JSON.stringify({ summaryText, summarySha256: sha(summaryText) }), signal: AbortSignal.timeout(130000) });
      } catch { throw new AdviceFailure("transport-or-timeout"); }
      let body;
      try { body = await response.json(); } catch { throw new AdviceFailure("invalid-response", null, true); }
      const forwarded = typeof body.forwarded === "boolean" ? body.forwarded : null;
      if (!response.ok) throw new AdviceFailure(`proxy-http-${response.status}`, forwarded, body.error === "suggestion_invalid");
      // 不采信 advise 的模型字段；会话变更后终止这一轮，禁止混合模型证据。
      if (session.revision !== undefined && body.revision !== session.revision) throw new AdviceFailure("session-changed", forwarded);
      try { return { candidates: validateAiSuggestion(body.suggestion, "kalman").candidates, usage: usageOf(body.usage), forwarded }; }
      catch { throw new AdviceFailure("invalid-suggestion", forwarded, true); }
    },
  };
}

/** 复用生产摘要白名单，各 fixture 单独验证配置，再合并同一候选的各工况选参指标。 */
export function searchSummary(base: HeadlessRunResult[], candidates: Candidate[], roundIndex: number, aiUsed: number): AiTuningSummary {
  if (candidates.some(c => !["grid12", "ai", "fixture"].includes(c.source))) throw new Error("Summary cannot relabel offline candidates");
  const projections = DESIGN.cases.map((c, ci) => {
    const task = structuredClone(taskFor(c.config));
    task.policy = structuredClone(KALMAN_AI_TUNING_POLICY);
    task.budget.maxCandidates = 20;
    task.simulation = { scenarios: [c.config.scenario], ...structuredClone(DESIGN.seeds) };
    const record = (run: HeadlessRunResult, values: KalmanValues, origin: "baseline" | "search"): TuningRunRecord =>
      ({ run, values, origin, scenario: c.config.scenario, seed: run.config.seed });
    const summary = buildAiTuningSummary(task, {
      buildId: "offline-source-run", evaluation: "physical", mode: "exploratory", locked: null,
      selection: selectLockedCandidate(candidates, 0.02, undefined, "physical", "kalman"), holdout: [], acceptance: null,
      baseline: base.slice(ci * 3, ci * 3 + 3).map(run => record(run, baseline, "baseline")),
      search: candidates.map(item => ({
        // 此函数只接收真正的 grid12/AI 历史，绝不把离线扩网格/细化改标为生产 grid。
        candidate: { proposed: item.values, effective: item.values, origin: item.source === "grid12" ? "grid" : "ai" },
        runs: item.pairs.filter(p => p.scenario === c.caseId).map(p => record(p.candidate, item.values, "search")),
      })),
    }, { index: roundIndex, total: 2, requestsUsed: roundIndex - 1, requestLimit: 2, candidatesUsed: aiUsed, candidateLimit: 8 });
    summary.baseline.runs.forEach(run => { run.case = c.caseId; });
    summary.search.forEach(item => item.runs.forEach(run => { run.case = c.caseId; }));
    return summary;
  });
  const summary = projections[0];
  summary.baseline.runs = projections.flatMap(p => p.baseline.runs);
  summary.search.forEach((item, i) => { item.runs = projections.flatMap(p => p.search[i].runs); });
  summary.data.scenarios = DESIGN.cases.map(c => c.caseId);
  // 代理限制 100 kB。逐试次诊断的字段名开销很大；候选使用生产评分器的全试次/逐工况摘要，
  // 不丢种子、不自写聚合评分、不拿某个种子代表总体。上面的完整证据校验仍然执行。
  summary.search.forEach((item, i) => {
    item.runs = [];
    const pairs = candidates[i].pairs;
    summary.restrictions.push(`选参统计 ${candidateKey(candidates[i].values)}: ${JSON.stringify({
      all: assessKalmanCandidate(pairs),
      cases: DESIGN.cases.map(c => ({ case: c.caseId, seeds: DESIGN.seeds.searchSeeds,
        assessment: assessKalmanCandidate(pairs.filter(p => p.scenario === c.caseId)) })),
    })}`);
  });
  summary.restrictions.push("候选 search.runs 留空以控制摘要体积；上方选参统计来自全部3种子生产评分器，含逐工况指标；不是缺失试次。",
    "独立离线 ESKF 实验；各工况传感器配置不同，各工况等权；不代表四算法普遍收益。",
    "已探索的有效值在 search 中；只提出未探索的两项 σ，量化后重复不补位；预算不足如实保留。",
    ...DESIGN.cases.map(c => `${c.caseId}: ${c.description}; IMU=${JSON.stringify(c.config.imu)}`));
  // 仅发送显示精度的选参摘要，原始数值用于本地评分不舍入；避免超过代理 100 kB 上限。
  return JSON.parse(JSON.stringify(summary, (_key, value) => typeof value === "number" && !Number.isInteger(value)
    ? Number(value.toPrecision(6)) : value)) as AiTuningSummary;
}

export async function runBenchmark(options: {
  adviser?: Adviser | null; aiUnavailable?: string;
  runner?: Runner; onEvent?: (event: string) => void;
} = {}) {
  const started = performance.now();
  const runner = options.runner ?? (config => runExperiment(config, { trackNumericalHealth: true }));
  const timeline: string[] = [];
  const event = (value: string) => { timeline.push(value); options.onEvent?.(value); };
  const trialCounts = { search: 0, holdout: 0, failed: 0 };
  const runSet = async (values: KalmanValues, stage: Stage) => {
    const runs: HeadlessRunResult[] = [];
    for (const c of DESIGN.cases) for (const seed of DESIGN.seeds[stage === "search" ? "searchSeeds" : "holdoutSeeds"]) {
      const config = applyTuningValues(c.config, values, "kalman"); config.seed = seed;
      trialCounts[stage]++;
      try {
        const run = await runner(config);
        if (JSON.stringify(run.config) !== JSON.stringify(config) || run.termination.reason !== "completed") throw new Error("incomplete-run");
        runs.push(run);
      } catch { trialCounts.failed++; throw new Error("numerical-run-failed"); }
    }
    return runs;
  };
  const pairsOf = (bases: HeadlessRunResult[], runs: HeadlessRunResult[], stage: Stage): TuningPair[] => {
    const seeds = DESIGN.seeds[stage === "search" ? "searchSeeds" : "holdoutSeeds"];
    return runs.map((run, i) => ({ scenario: DESIGN.cases[Math.floor(i / seeds.length)].caseId,
      seed: seeds[i % seeds.length], baseline: bases[i], candidate: run }));
  };
  const baseStarted = performance.now();
  const searchBase = await runSet(baseline, "search");
  const baselineSearchMs = performance.now() - baseStarted;
  const states = [];
  const active: Strategy[] = ["grid20", "grid12-refine8", ...(options.adviser ? ["grid12-ai8" as const] : [])];
  for (const strategy of active) {
    const strategyStarted = performance.now();
    const ledger = candidateLedger();
    const candidates: Candidate[] = [];
    const requests: Array<{ round: number; elapsedMs: number; ok: boolean; error: string | null; forwarded: boolean | null;
      invalidResponse: boolean; returned: number; effective: number; usage: Usage | null; cost: null }> = [];
    const append = async (raw: unknown, source: string) => {
      const values = ledger.take(raw);
      if (!values) return;
      const t = performance.now();
      let pairs: TuningPair[] = [], failure: string | null = null;
      try {
        pairs = pairsOf(searchBase, await runSet(values, "search"), "search");
        if (assessKalmanCandidate(pairs).evidenceProblem) failure = "incomplete-or-unhealthy-evidence";
      } catch { failure = "numerical-run-failed"; }
      if (failure) ledger.counts.failed++;
      candidates.push({ values, source, pairs: failure ? [] : pairs, failure, elapsedMs: performance.now() - t });
    };
    for (const values of strategy === "grid20" ? DESIGN.grid20 : DESIGN.grid12) await append(values, strategy === "grid20" ? "offline-grid20" : "grid12");
    if (strategy === "grid12-refine8") {
      const center = selectLockedCandidate(candidates, 0.02, undefined, "physical", "kalman").candidate as KalmanValues | null;
      for (const raw of refineAround(center ?? baseline)) await append(raw, "offline-refinement");
    }
    if (strategy === "grid12-ai8") for (let round = 1; round <= 2; round++) {
      if (candidates.some(c => c.failure)) break; // 不向上游发送缺失的选参证据。
      const t = performance.now(), before = ledger.counts.effective;
      let reply: AdviceReply;
      try {
        const summary = searchSummary(searchBase, candidates, round, candidates.filter(c => c.source !== "grid12").length);
        reply = await options.adviser!.advise(summary);
        if (!Array.isArray(reply.candidates) || reply.candidates.length > 4) throw new AdviceFailure("invalid-candidate-count", reply.forwarded, true);
      } catch (error) {
        requests.push({ round, elapsedMs: performance.now() - t, ok: false,
          error: error instanceof AdviceFailure ? error.code : "summary-or-request-failed",
          forwarded: error instanceof AdviceFailure ? error.forwarded : null,
          invalidResponse: error instanceof AdviceFailure && error.invalidResponse, returned: 0, effective: 0, usage: null, cost: null });
        break; // 不自动重试、换模型或追加轮次；保留已评估候选。
      }
      const elapsedMs = performance.now() - t;
      for (const raw of reply.candidates) await append(raw, options.adviser!.source === "fixture" ? "fixture" : "ai");
      requests.push({ round, elapsedMs, ok: true, error: null, forwarded: reply.forwarded, invalidResponse: false,
        returned: reply.candidates.length, effective: ledger.counts.effective - before, usage: reply.usage, cost: null });
    }
    const selection = freeze(selectLockedCandidate(candidates, 0.02, undefined, "physical", "kalman"));
    const locked = freeze({ ...(selection.candidate as KalmanValues | null ?? baseline) });
    states.push({ strategy, counts: ledger.counts, candidates, selection, locked, requests, searchMs: performance.now() - strategyStarted });
    event(`locked:${strategy}`);
  }
  // 全部策略唯一锁定后才生成/读取共同留出；下面没有任何候选选择或建议入口。
  event("holdout:begin");
  const holdoutStarted = performance.now();
  const holdoutBase = await runSet(baseline, "holdout");
  const baselineHoldoutMs = performance.now() - holdoutStarted;
  const results = [];
  for (const state of states) {
    const t = performance.now();
    let pairs: TuningPair[] = [];
    try {
      pairs = pairsOf(holdoutBase, state.selection.kind === "locked" ? await runSet(state.locked, "holdout") : holdoutBase, "holdout");
    } catch { /* 空证据交给生产评分器判 insufficient，绝不换第二名。 */ }
    const acceptance = evaluateHoldout(pairs, 0.02, undefined, "physical", "kalman");
    const retained = state.selection.kind !== "locked" || acceptance.kind !== "locked";
    results.push({ strategy: state.strategy, status: "completed", source: state.strategy === "grid12-ai8" ? options.adviser!.source : "local",
      budget: 20, actualCandidates: state.counts.effective, deficit: 20 - state.counts.effective,
      successfulCandidates: state.counts.effective - state.counts.failed, counts: state.counts,
      duplicateRate: state.counts.duplicates / state.counts.proposed, illegalRate: state.counts.invalid / state.counts.proposed,
      requests: state.requests, requestFailureRate: state.requests.length ? state.requests.filter(r => !r.ok).length / state.requests.length : null,
      invalidResponseCount: state.requests.filter(r => r.invalidResponse).length,
      candidates: state.candidates.map(c => ({ values: c.values, source: c.source, elapsedMs: c.elapsedMs, failure: c.failure,
        assessment: assessKalmanCandidate(c.pairs) })),
      selection: state.selection, locked: state.locked,
      holdout: { acceptance, assessment: assessKalmanCandidate(pairs), trials: pairs.map(p => pairDelta(p, "physical", "kalman")) },
      retainBaseline: retained, finalValues: retained ? baseline : state.locked,
      timingMs: { search: state.searchMs, numericalCandidates: state.candidates.reduce((n, c) => n + c.elapsedMs, 0),
        advice: state.requests.reduce((n, r) => n + r.elapsedMs, 0), holdout: performance.now() - t },
      usage: state.requests.length && state.requests.every(r => r.usage?.total_tokens !== null && r.usage?.total_tokens !== undefined)
        ? { total_tokens: state.requests.reduce((n, r) => n + r.usage!.total_tokens!, 0) } : null,
      cost: null,
    });
    event(`holdout:done:${state.strategy}`);
  }
  return { design: DESIGN, designSha256: sha(JSON.stringify(DESIGN)), timeline, trialCounts, results,
    ai: { status: options.adviser ? options.adviser.source : "not-run", reason: options.adviser ? null : options.aiUnavailable ?? "no-service",
      identity: options.adviser?.identity ?? null, candidateBudget: 20, actualCandidates: results.find(r => r.strategy === "grid12-ai8")?.actualCandidates ?? 0,
      deficit: results.find(r => r.strategy === "grid12-ai8")?.deficit ?? 20, usage: results.find(r => r.strategy === "grid12-ai8")?.usage ?? null, cost: null },
    matchedActualBudgets: results.every(r => r.actualCandidates === 20),
    baselineRetention: { numerator: results.filter(r => r.retainBaseline).length, denominator: results.length,
      fraction: results.filter(r => r.retainBaseline).length / results.length },
    timingMs: { baselineSearch: baselineSearchMs, baselineHoldout: baselineHoldoutMs, total: performance.now() - started },
    conclusion: options.adviser?.source === "fixture" ? "fixture-orchestration-only; no real-model benefit conclusion"
      : options.adviser ? "single frozen synthetic ESKF experiment; no universal or stable AI benefit claim"
        : "local strategies only; AI incremental value not evaluated",
  };
}

function identity() {
  const source = sourceDigest(root);
  const build = readProvenance(join(root, "dist-desktop"));
  const instrumentFiles = ["scripts/tuning-strategy-benchmark.ts", "scripts/fixtures/kalman-robustness.ts",
    "scripts/tuning-ai-server.mjs", "scripts/test-artifacts.mjs"];
  return { source, commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    worktree: worktreeState(root), node: process.version,
    instrumentSha256: sha(Buffer.concat(instrumentFiles.flatMap(path => [Buffer.from(`${path}\0`), readFileSync(join(root, path)), Buffer.from("\0")]))),
    build: build ? { buildId: build.buildId, sourceDigest: build.sourceDigest, builtAt: build.builtAt,
      matchesSource: build.sourceDigest === source.digest, executed: false } : null,
    execution: "TypeScript source via tsx; observed dist is NOT final-build evidence" };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const directory = testArtifactTempDir("perf", "tuning-strategy-");
  const reportPath = join(directory, "results.json");
  const before = identity();
  const report: Record<string, unknown> = { schema: 1, kind: "offline-tuning-strategy-benchmark", createdAt: new Date().toISOString(),
    status: "running", identity: before, design: DESIGN, designSha256: sha(JSON.stringify(DESIGN)) };
  const save = () => writeFileSync(reportPath, JSON.stringify(report) + "\n");
  save(); // 首次数值运行前落盘冻结设计和完整配置。
  console.error(`[artifact] ${reportPath}`);
  try {
    let adviser: Adviser | null = null, aiUnavailable = "no-service";
    try { adviser = await connectAdviser(options); }
    catch { aiUnavailable = "no-service-or-session-failed"; }
    Object.assign(report, await runBenchmark({ adviser, aiUnavailable, onEvent: e => console.error(`[stage] ${e}`) }));
    const after = identity();
    report.identityAfter = after;
    report.sourceStable = before.source.digest === after.source.digest && before.instrumentSha256 === after.instrumentSha256;
    report.status = report.sourceStable ? "completed" : "source-changed";
    if (!report.sourceStable) process.exitCode = 1;
  } catch {
    report.status = "failed"; report.error = "benchmark-incomplete; no conclusion"; process.exitCode = 1;
  } finally {
    save();
    console.log(JSON.stringify({ reportPath, status: report.status, timingMs: report.timingMs, ai: report.ai }));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
