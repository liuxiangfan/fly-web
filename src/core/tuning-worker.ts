/** 调参 Worker：仿真或真实日志共用候选/留出规则；日志只接受与任务指纹一致的数据。 */
import { runExperimentAsync } from "./runner";
import { generateFromProposals, generateGrid } from "./tuning-search";
import {
  applyTuningValues,
  candidateKey,
  effectiveBaselineValues,
  effectiveTuningValues,
  KALMAN_AI_TUNING_POLICY,
  parseTuningTask,
  simulationSeedDependent,
  type EffectiveCandidate,
  type TuningDatasetRef,
  type TuningProposal,
  type TuningTask,
  type TuningValues,
} from "./tuning-spec";
import { selectLockedCandidate, evaluateHoldout, sameTuningValues, type TuningPair } from "./tuning-score";
import type { TuningDone, TuningRecordedInput, TuningRequest, TuningResponse, TuningRunRecord } from "./tuning-protocol";
import { runRecordedExperiment, type RecordedDataset } from "./tuning-recorded";
import { tuningCsvFrame } from "./tuning-data-use";
import { monotonicTimelineMs } from "./replay";
import { validateTuningReport, type TuningReport, type TuningReportAiRound, type TuningReportAiSearch, type TuningReportRun } from "./tuning-report";

export function installTuningWorker(): void {
  const post = (message: TuningResponse): void => {
    (self as unknown as { postMessage: (m: TuningResponse) => void }).postMessage(message);
  };
  interface Job {
    id: number;
    task: TuningTask;
    buildId: string;
    single?: TuningProposal;
    candidates?: TuningProposal[];
    verifyCandidate?: TuningValues;
    searchEvidence?: TuningReport;
    recorded?: TuningRecordedInput;
    evidenceState?: EvidenceState;
    canceled: boolean;
    done: number;
    total: number;
  }
  interface RunCase { label: string; seed: number; dataset?: RecordedDataset }
  let active: Job | null = null;
  let latest = -Infinity;
  interface EvidenceState {
    key: string;
    buildId: string;
    consumedHoldout: boolean;
    completed?: Pick<TuningReport, "baseline" | "search">;
    ledger?: TuningReportAiSearch;
    // 模型名由调用方提供；本轮实际计数、赢家与分差由 Worker 冻结。
    pendingRound?: Omit<TuningReportAiRound, "model">;
  }
  // 仅保留当前冻结任务，切任务/构建即替换，不积累全局历史。
  let evidenceState: EvidenceState | undefined;
  const evidenceText = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  const compactRun = (record: TuningRunRecord): TuningReportRun => ({
    origin: record.origin, values: record.values, scenario: record.scenario, seed: record.seed,
    metrics: record.run.metrics, window: record.run.window, termination: record.run.termination,
    ...("recordedStats" in record.run ? { recordedStats: record.run.recordedStats as TuningReportRun["recordedStats"] } : {}),
  });
  const frozenTaskKey = (task: TuningTask): string => {
    const { budget: _budget, deferHoldout: _defer, holdoutIndependent: _independent, datasets, ...frozen } = task;
    return JSON.stringify({ ...frozen, ...(datasets ? { datasets: { search: datasets.search } } : {}) });
  };
  function selectionEvidence(raw: unknown, task: TuningTask, buildId: string): TuningReport {
    if (!raw) throw new Error("缺少已本地复算的选参证据");
    const report = validateTuningReport(raw);
    if (report.mode !== "exploratory" || report.holdout.length || report.acceptance !== null) throw new Error("留出后不能追加候选或再次验证");
    if (report.buildId !== buildId || frozenTaskKey(report.task) !== frozenTaskKey(task) ||
        report.task.datasets?.holdout && JSON.stringify(report.task.datasets.holdout) !== JSON.stringify(task.datasets?.holdout)) throw new Error("选参证据不属于当前冻结任务/构建");
    return report;
  }

  function cumulativeEvidence(report: TuningReport, state: EvidenceState): void {
    if (state.completed && (evidenceText(report.baseline) !== evidenceText(state.completed.baseline) ||
        evidenceText(report.search) !== evidenceText(state.completed.search))) throw new Error("累计选参证据遗漏、回滚或改写已完成候选/基线");
    const ai = report.aiSearch, prior = state.ledger, pending = state.pendingRound;
    if (!prior && !pending) return;
    if (!ai || prior && (ai.requestsUsed < prior.requestsUsed || ai.requestLimit !== prior.requestLimit ||
        ai.candidateLimit !== prior.candidateLimit) ||
        ai.rounds.length !== (prior?.rounds.length ?? 0) + Number(Boolean(pending)) ||
        evidenceText(ai.rounds.slice(0, prior?.rounds.length ?? 0)) !== evidenceText(prior?.rounds ?? [])) throw new Error("累计 AI 账本回滚、遗漏或改写");
    if (pending) {
      const { model: _model, ...completed } = ai.rounds[ai.rounds.length - 1];
      if (ai.requestsUsed < pending.index || evidenceText(completed) !== evidenceText(pending)) throw new Error("累计 AI 账本遗漏或改写已完成轮次");
    }
  }

  function finishCancel(job: Job): void {
    if (job.canceled) return;
    job.canceled = true;
    post({ type: "cancelled", jobId: job.id, done: job.done, total: job.total });
    if (active === job) active = null;
  }

  function refMatches(ref: TuningDatasetRef, data: RecordedDataset, role: TuningDatasetRef["role"]): boolean {
    const timeline = monotonicTimelineMs(data.frames.map(frame => frame.tMs));
    const duration = ((timeline[timeline.length - 1] ?? 0) - (timeline[0] ?? 0)) / 1000;
    return data.id === ref.id && data.role === role && ref.role === role && data.sha256 === ref.sha256 &&
      data.frames.length === ref.frameCount && Math.abs(duration - ref.durationSec) < 1e-6 &&
      data.hasTruth === (ref.reference === "external") &&
      data.imuCalibrated === ref.imuCalibrated && data.parseComplete;
  }

  // 文件 SHA 不同也可能来自同一回放；直接提交给 Worker 时同样按全帧导出精度核对。
  function sameInput(a: RecordedDataset, b: RecordedDataset): boolean {
    if (a.frames.length !== b.frames.length) return false;
    const ta = monotonicTimelineMs(a.frames.map(f => f.tMs)), tb = monotonicTimelineMs(b.frames.map(f => f.tMs));
    return a.frames.every((f, i) => JSON.stringify(tuningCsvFrame(f, ta[i] - ta[0])) ===
      JSON.stringify(tuningCsvFrame(b.frames[i], tb[i] - tb[0])));
  }

  function casesOf(job: Job): { search: RunCase[]; holdout: RunCase[]; seedDependent: boolean } {
    const task = job.task;
    if (task.source === "recorded-imu") {
      const recorded = job.recorded;
      if (!recorded || !task.datasets) throw new Error("真实日志任务缺少数据");
      if (!refMatches(task.datasets.search, recorded.search, "search")) throw new Error("选参日志与任务指纹不一致");
      if (Boolean(task.datasets.holdout) !== Boolean(recorded.holdout)) throw new Error("留出日志与任务声明不一致");
      if (recorded.holdout) {
        if (!refMatches(task.datasets.holdout as TuningDatasetRef, recorded.holdout, "holdout")) throw new Error("留出日志与任务指纹不一致");
        if (recorded.holdout.sha256 === recorded.search.sha256 || sameInput(recorded.search, recorded.holdout)) {
          throw new Error("选参与留出的 IMU 输入相同，请换一份独立采集的日志");
        }
      }
      return {
        search: [{ label: "选参日志", seed: -1, dataset: recorded.search }],
        holdout: recorded.holdout ? [{ label: "留出日志", seed: -1, dataset: recorded.holdout }] : [],
        seedDependent: false,
      };
    }
    if (job.recorded) throw new Error("仿真任务不能携带日志数据");
    const sim = task.simulation;
    if (!sim) throw new Error("仿真任务缺少种子与场景");
    const seedDependent = simulationSeedDependent(task.baseConfig);
    const seeds = seedDependent ? sim.searchSeeds : sim.searchSeeds.slice(0, 1);
    return {
      search: sim.scenarios.flatMap(scenario => seeds.map(seed => ({ label: scenario, seed }))),
      holdout: seedDependent ? sim.scenarios.flatMap(scenario => sim.holdoutSeeds.map(seed => ({ label: scenario, seed }))) : [],
      seedDependent,
    };
  }

  async function execute(job: Job): Promise<void> {
    const started = Date.now();
    const current = (): boolean => active === job && !job.canceled;
    let lastBeat = started;
    const records: TuningRunRecord[] = [];
    const { estimator, evaluation } = job.task;
    const run = async (values: TuningValues, origin: TuningRunRecord["origin"], item: RunCase): Promise<TuningRunRecord | null> => {
      if (!current()) return null;
      const config = applyTuningValues(job.task.baseConfig, values, estimator);
      config.scenario = job.task.source === "simulation" ? item.label : config.scenario;
      config.seed = item.seed >= 0 ? item.seed : config.seed;
      const beat = (): void => {
        const now = Date.now();
        if (now - lastBeat < 2000) return;
        lastBeat = now;
        post({ type: "heartbeat", jobId: job.id, done: job.done, total: job.total, elapsedMs: now - started });
      };
      const result = item.dataset
        ? await runRecordedExperiment(config, item.dataset, {
            framesPerSlice: 8,
            shouldCancel: () => !current(),
            onProgress: beat,
          }, estimator)
        : await runExperimentAsync(config, {
            trackNumericalHealth: estimator === "kalman",
            stepsPerSlice: 128,
            progressEverySec: 0.5,
            shouldCancel: () => !current(),
            onProgress: () => {
              if (!current()) return false;
              beat();
              return true;
            },
          });
      if (!current() || result.termination.reason === "cancelled") { finishCancel(job); return null; }
      const record = { origin, values: { ...values }, scenario: item.label, seed: item.seed, run: result };
      records.push(record);
      job.done++;
      post({ type: "progress", jobId: job.id, done: job.done, total: job.total });
      return record;
    };
    const pairs = (baseValues: TuningValues, values: TuningValues, origin: "search" | "holdout", cases: RunCase[]): TuningPair[] => {
      const baselineOrigin = origin === "search" ? "baseline" : "holdout";
      return cases.flatMap(item => {
        const baseline = records.find(record => record.origin === baselineOrigin && record.scenario === item.label && record.seed === item.seed && sameTuningValues(record.values, baseValues));
        const candidate = records.find(record => record.origin === origin && record.scenario === item.label && record.seed === item.seed && sameTuningValues(record.values, values));
        return baseline && candidate ? [{ scenario: item.label, seed: item.seed, baseline: baseline.run, candidate: candidate.run }] : [];
      });
    };
    try {
      const baseline = effectiveBaselineValues(job.task);
      if (!baseline.ok) throw new Error(baseline.error);
      const base = baseline.value;
      const verify = job.verifyCandidate;
      if (verify !== undefined) {
        if (evaluation !== "physical") throw new Error("锁定候选只支持物理留出验收");
        if (job.task.deferHoldout) throw new Error("锁定候选验收不能设置 deferHoldout");
        const effective = effectiveTuningValues(job.task, verify);
        if (!effective.ok) throw new Error(effective.error);
        if (!sameTuningValues(verify, effective.value)) throw new Error("锁定候选必须是已量化的有效参数，不能在验收时改值");
        if (sameTuningValues(verify, base)) throw new Error("锁定候选不能与基线相同");
        if (job.task.estimator === "kalman" && job.task.policy.id !== KALMAN_AI_TUNING_POLICY.id) {
          const grid = generateGrid(job.task);
          if (!grid.ok || !grid.value.some(item => sameTuningValues(item.effective, verify))) throw new Error("ESKF 验证候选必须来自固定网格");
        }
      }
      const cases = casesOf(job);
      const useHoldout = cases.holdout.length > 0 && evaluation === "physical" && !job.task.deferHoldout;
      if (verify && !useHoldout) throw new Error("锁定候选验收需要独立留出数据");
      const searchCases = verify ? [] : cases.search;
      let grid: EffectiveCandidate[] = [];
      if (!verify) {
        const generated = job.candidates
          ? generateFromProposals(job.task, job.candidates, "ai")
          : job.single !== undefined
            ? generateFromProposals(job.task, [job.single], "ai")
            : generateGrid(job.task, { kp: 4, ki: 3 });
        if (!generated.ok) throw new Error(generated.error);
        grid = generated.value;
        if (job.searchEvidence) {
          const evidence = job.searchEvidence;
          const seen = new Set(evidence.search.map(item => candidateKey(item.candidate.effective)));
          if (grid.some(item => seen.has(candidateKey(item.effective)))) throw new Error("不能重新提交已完成的候选");
          if (!grid.length) throw new Error("本轮没有新的有效 AI 候选");
          if (evidence.search.length + grid.length > KALMAN_AI_TUNING_POLICY.maxCandidates ||
              evidence.aiSearch!.candidatesUsed + grid.length > KALMAN_AI_TUNING_POLICY.ai.candidateLimit) throw new Error("AI 累计候选超出预算");
        }
      }
      job.total = searchCases.length * (1 + grid.length) + (useHoldout ? 2 * cases.holdout.length : 0);
      for (const item of searchCases) if (!await run(base, "baseline", item)) return;
      const search: TuningDone["search"] = [];
      for (const candidate of grid) {
        const runs: TuningRunRecord[] = [];
        for (const item of searchCases) {
          const record = await run(candidate.effective, "search", item);
          if (!record) return;
          runs.push(record);
        }
        search.push({ candidate, runs });
      }
      const selection: TuningDone["selection"] = verify
        ? { kind: "locked", candidate: verify, deltaMeanDeg: null, reason: "沿用已锁定候选，仅执行留出验收" }
        : selectLockedCandidate(
            evaluation === "diagnostic" ? [] : search.map(item => ({ values: item.candidate.effective, pairs: pairs(base, item.candidate.effective, "search", cases.search) })),
            job.task.minImprovementDeg,
            job.task.maxErrorDeg,
            evaluation,
            estimator,
          );
      const result: TuningDone = {
        buildId: job.buildId, evaluation,
        baseline: records.filter(record => record.origin === "baseline"), search,
        locked: selection.candidate, selection, holdout: [], acceptance: null, mode: "exploratory",
      };
      if (selection.candidate && useHoldout) {
        for (const item of cases.holdout) {
          if (!await run(base, "holdout", item) || !await run(selection.candidate, "holdout", item)) return;
        }
        result.holdout = records.filter(record => record.origin === "holdout");
        result.acceptance = evaluateHoldout(
          pairs(base, selection.candidate, "holdout", cases.holdout),
          job.task.minImprovementDeg,
          job.task.maxErrorDeg,
          evaluation,
          estimator,
        );
        result.mode = "validated";
      }
      if (current()) {
        const state = job.evidenceState;
        if (state && !verify) {
          const previous = job.searchEvidence ?? state.completed;
          state.completed = JSON.parse(JSON.stringify({
            baseline: previous?.baseline ?? result.baseline.map(compactRun),
            search: [...(job.searchEvidence?.search ?? []), ...result.search.map(item => ({ candidate: item.candidate, runs: item.runs.map(compactRun) }))],
          })) as NonNullable<EvidenceState["completed"]>;
          if (job.searchEvidence) state.pendingRound = {
            index: job.searchEvidence.aiSearch!.requestsUsed, candidateCount: result.search.length,
            best: result.locked, meanDeltaDeg: result.selection.deltaMeanDeg,
          };
        }
        post({ type: "done", jobId: job.id, result, elapsedMs: Date.now() - started });
      }
    } catch (error) {
      if (current()) post({ type: "error", jobId: job.id, message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (active === job) active = null;
    }
  }

  self.onmessage = (event: MessageEvent<TuningRequest>): void => {
    const request = event.data;
    if (!request) return;
    if (request.type === "cancel") {
      if (active?.id === request.jobId) finishCancel(active);
      return;
    }
    if (request.type !== "start" || request.jobId <= latest) return;
    latest = request.jobId;
    if (active) finishCancel(active);
    if (request.verifyCandidate !== undefined && (request.singleCandidate !== undefined || request.candidates !== undefined)) {
      post({ type: "error", jobId: request.jobId, message: "锁定候选验收不能与单候选或本轮候选同时提交" });
      return;
    }
    if (request.singleCandidate !== undefined && request.candidates !== undefined) {
      post({ type: "error", jobId: request.jobId, message: "单候选与本轮候选不能同时提交" });
      return;
    }
    if (request.candidates !== undefined && (!Array.isArray(request.candidates) ||
        request.candidates.length < 1 || request.candidates.length > 4)) {
      post({ type: "error", jobId: request.jobId, message: "本轮 AI 候选必须是 1–4 组" });
      return;
    }
    const parsed = parseTuningTask(request.task);
    if (!parsed.ok) { post({ type: "error", jobId: request.jobId, message: parsed.error }); return; }
    const kalmanAi = parsed.value.estimator === "kalman" && parsed.value.policy.id === KALMAN_AI_TUNING_POLICY.id;
    if (parsed.value.estimator === "kalman" && !kalmanAi && (request.singleCandidate !== undefined || request.candidates !== undefined)) {
      post({ type: "error", jobId: request.jobId, message: "ESKF v1 只支持本地网格，不接受 AI 候选" });
      return;
    }
    if (typeof request.buildId !== "string" || !request.buildId) { post({ type: "error", jobId: request.jobId, message: "缺少构建身份" }); return; }
    let searchEvidence: TuningReport | undefined;
    let state: EvidenceState | undefined;
    try {
      if (request.verifyEvidence !== undefined && request.verifyCandidate === undefined ||
          request.searchEvidence !== undefined && request.singleCandidate === undefined && request.candidates === undefined) throw new Error("证据必须对应验证或 AI 追加请求");
      if (kalmanAi || parsed.value.estimator === "comp") {
        const key = frozenTaskKey(parsed.value);
        state = evidenceState?.key === key && evidenceState.buildId === request.buildId ? evidenceState
          : { key, buildId: request.buildId, consumedHoldout: false };
        if (state.consumedHoldout) throw new Error("留出后不能追加候选或再次验证");
        if (request.verifyCandidate !== undefined) {
          const evidence = selectionEvidence(request.verifyEvidence, parsed.value, request.buildId);
          if (!evidence.locked || !sameTuningValues(evidence.locked, request.verifyCandidate)) throw new Error("验证候选不符选参证据的唯一锁定值");
          if (parsed.value.deferHoldout) throw new Error("锁定候选验收不能设置 deferHoldout");
          cumulativeEvidence(evidence, state);
          // 在执行前封存，即使中途取消也不能重新消耗同一留出。
          state.consumedHoldout = true;
        } else {
          if (kalmanAi && parsed.value.evaluation === "physical" && !parsed.value.deferHoldout) throw new Error("Kalman v2 必须先完成选参，再单独验证一组锁定候选");
          if (kalmanAi && request.singleCandidate === undefined && request.candidates === undefined && parsed.value.budget.maxCandidates < 12) throw new Error("Kalman v2 初始 4×3 网格预算必须至少为 12");
          if (request.singleCandidate !== undefined || request.candidates !== undefined) {
            searchEvidence = selectionEvidence(request.searchEvidence, parsed.value, request.buildId);
            if (parsed.value.evaluation === "physical" && !parsed.value.deferHoldout) throw new Error("AI 追加必须先完成选参，再单独验证一组锁定候选");
            const ai = searchEvidence.aiSearch;
            if (!ai || ai.requestsUsed < 1 || ai.rounds.some(round => round.index >= ai.requestsUsed) ||
                state.pendingRound && ai.requestsUsed <= state.pendingRound.index ||
                ai.candidatesUsed >= KALMAN_AI_TUNING_POLICY.ai.candidateLimit ||
                searchEvidence.search.length >= KALMAN_AI_TUNING_POLICY.maxCandidates) throw new Error("AI 轮次已完成或累计预算已用尽");
            cumulativeEvidence(searchEvidence, state);
          } else if (state.completed) throw new Error("当前冻结任务已有完成证据，不能重置累计选参");
        }
      }
    } catch (error) {
      post({ type: "error", jobId: request.jobId, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    evidenceState = state;
    if (state && searchEvidence) {
      state.ledger = searchEvidence.aiSearch;
      state.pendingRound = undefined;
    }
    const job: Job = {
      id: request.jobId, task: parsed.value, buildId: request.buildId, single: request.singleCandidate,
      candidates: request.candidates, verifyCandidate: request.verifyCandidate, searchEvidence, recorded: request.recorded, evidenceState: state,
      canceled: false, done: 0, total: 0,
    };
    active = job;
    void execute(job);
  };
}
