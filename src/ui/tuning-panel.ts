import workerUrl from "virtual:worker-url/tuning";
import { errorText } from "../core/html-escape";
import { assessKalmanCandidate, meanPairDelta, pairDelta, selectLockedCandidate } from "../core/tuning-score";
import type { TuningDone, TuningRequest, TuningResponse, TuningRunRecord } from "../core/tuning-protocol";
import { KALMAN_AI_TUNING_POLICY, candidateKey, effectiveBaselineValues, effectiveTuningValues, parseTuningTask, simulationSeedDependent, tuningKeys, tuningSeedGroups,
  type TuningTask, type TuningControl, type TuningDatasetRef, type TuningEstimator, type TuningEvaluation,
  type TuningParameter, type TuningValues } from "../core/tuning-spec";
import type { ExperimentConfig } from "../core/experiment-config";
import { monotonicTimelineMs, parseImuCsv, type ReplayParseResult } from "../core/replay";
import type { RecordedDataset, RecordedRunResult } from "../core/tuning-recorded";
import { buildTuningReport, serializeTuningReport, validateTuningReport, type TuningReportAiRound, type TuningReportReview, type TuningReportRun } from "../core/tuning-report";
import { buildAiTuningSummary, serializeAiSummary, validateAiSuggestion, type AiSuggestion } from "../core/ai-advisor";
import { recordTuningData, tuningCsvFrame, tuningDataError, unseenTuningData } from "../core/tuning-data-use";
import { mountTuningConnection, type AiSession } from "./tuning-connection";

export interface TuningReplay { data: ReplayParseResult; name: string; applyCalibration: boolean }

interface TuningPanelOptions {
  baseConfig(): ExperimentConfig;
  controls(): Record<TuningParameter, TuningControl>;
  buildId(): string;
  replay?(): TuningReplay | null;
  apply(estimator: TuningEstimator, values: TuningValues): { ok: boolean; error?: string };
  stale(): boolean;
}
export interface TuningPanelApi {
  state(): { status: string; running: boolean; jobId: number; result: TuningDone | null; accepted: boolean;
    aiRequestsUsed: number; aiCandidatesUsed: number; best: TuningValues | null; holdoutUsed: boolean };
  open(): void;
  markStale(): void;
  dispose(): void;
}

const ROUNDS = 2, PER_ROUND = 4, GRID = 12;
type Log = { data: RecordedDataset; ids: string[]; replay?: TuningReplay };
type JobKind = "grid" | "ai" | "verify";
const hash = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, "0")).join("");
};
const seedId = (seed: number) => `seed:${seed}`;
const gain = (value: number) => String(Number(value.toFixed(6)));
const valuesText = (v: TuningValues) => v.gyroNoiseDps !== undefined ? `Q σ ${gain(v.gyroNoiseDps)}°/s / R σ ${gain(v.obsNoise)}（无量纲）`
  : v.alpha !== undefined ? `α ${gain(v.alpha)} s⁻¹` : v.beta !== undefined ? `β ${gain(v.beta)}` : `Kp ${gain(v.kp)} / Ki ${gain(v.ki)}`;
const algorithmName = (id: TuningEstimator) => id === "kalman" ? "ESKF Q/R" : id === "comp" ? "互补滤波" : id === "madg" ? "Madgwick" : "Mahony";
const angle = (n: number | null, rate = false) => n === null ? "—" : `${n.toFixed(4)}°${rate ? "/s" : ""}`;
const pairsOf = (baseline: TuningRunRecord[], runs: TuningRunRecord[], config?: ExperimentConfig) => runs.flatMap(run => {
  const base = baseline.find(r => r.scenario === run.scenario && r.seed === run.seed);
  return base ? [{ scenario: run.scenario, seed: run.seed, baseline: { ...base.run, ...(config ? { config } : {}) },
    candidate: { ...run.run, ...(config ? { config } : {}) } }] : [];
});
const refOf = (data: RecordedDataset): TuningDatasetRef => {
  const timeline = monotonicTimelineMs(data.frames.map(frame => frame.tMs));
  return { id: data.id, sha256: data.sha256, role: data.role, frameCount: data.frames.length,
    durationSec: (timeline[timeline.length - 1] - timeline[0]) / 1000,
    reference: data.hasTruth ? "external" : "none", imuCalibrated: data.imuCalibrated };
};

export function mountTuningPanel(options: TuningPanelOptions): TuningPanelApi {
  const get = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const button = (id: string) => get<HTMLButtonElement>(id);
  const input = (id: string) => get<HTMLInputElement>(id);
  const run = button("btn-tuning-run"), cancel = button("btn-tuning-cancel");
  const verify = button("btn-tuning-verify"), apply = button("btn-tuning-apply"), exportReport = button("btn-tuning-export");
  const ask = button("btn-ai-request"), send = button("btn-ai-send");
  const dialog = get<HTMLDialogElement>("tuning-workbench");
  const estimator = get<HTMLSelectElement>("tuning-estimator");
  const algorithm = (): TuningEstimator => estimator.value === "kalman" ? "kalman"
    : estimator.value === "comp" ? "comp" : estimator.value === "madg" ? "madg" : "mahony";
  const source = get<HTMLSelectElement>("tuning-source"), evaluation = get<HTMLSelectElement>("tuning-evaluation");
  const truth = input("tuning-truth-confirm"), independent = input("tuning-holdout-independent"), stationary = input("tuning-static-confirm");
  const status = get("tuning-status"), title = get("tuning-main-title"), resultHost = get("tuning-result");
  const useReplay = document.createElement("button");
  useReplay.type = "button"; useReplay.className = "btn"; useReplay.id = "btn-tuning-use-replay";
  useReplay.textContent = "带入当前回放"; get("tuning-eval-row").before(useReplay);
  const dataError = document.createElement("span");
  dataError.id = "tuning-data-error"; dataError.className = "hint"; dataError.role = "alert"; status.after(dataError);
  const aiSection = get("tuning-ai"), aiStatus = get("ai-status"), aiResult = get("ai-result"), confirm = get("ai-confirm");
  let jobId = 0;
  let job: { kind: JobKind; controller: AbortController } | null = null;
  let worker: Worker | null = null, disposed = false;
  const lifetime = new AbortController();
  const on = (target: EventTarget, type: string, listener: EventListener): void => {
    target.addEventListener(type, listener, { signal: lifetime.signal });
  };
  const releaseWorker = (): void => {
    if (!worker) return;
    worker.onmessage = worker.onerror = null; worker.terminate(); worker = null;
  };
  let result: TuningDone | null = null, task: TuningTask | null = null;
  let applied = false, holdoutUsed = false, validationStale = false, tracked = false, finishedAi = false;
  let searchLog: Log | null = null, holdoutLog: Log | null = null;
  let replayLoading = false;
  let aiRequest: AbortController | null = null;
  let prepared: (AiSession & { summary: string }) | null = null;
  let requestsUsed = 0, verifyAttempted = false;
  let rounds: TuningReportAiRound[] = [];
  let review: TuningReportReview = { schema: 1, ai: [], appliedAtIso: null };
  const setStatus = (text: string): void => { if (!disposed) status.textContent = text; };
  const candidatesUsed = (): number => rounds.reduce((sum, round) => sum + round.candidateCount, 0);
  const recorded = (): boolean => source.value === "recorded-imu";
  const mode = (): TuningEvaluation => recorded() ? evaluation.value as TuningEvaluation : "physical";
  const replayChanged = (value?: TuningReplay): boolean => {
    if (!value) return false;
    const current = options.replay?.();
    return current?.data !== value.data || current.applyCalibration !== value.applyCalibration;
  };
  const isStale = () => options.stale() || (recorded() && replayChanged(searchLog?.replay));
  const ledgerError = () => tuningDataError() || (!window.tuningDataStore && !navigator.locks ? "数据用途记录不可用，已停止独立性判定。" : "");
  const duplicateLogs = () => searchLog?.ids.some(id => holdoutLog?.ids.includes(id)) ?? false;
  const validHoldout = () => holdoutLog && independent.checked && holdoutLog.data.hasTruth && !duplicateLogs() ? holdoutLog : null;
  const holdoutIds = (): string[] => !task || task.evaluation !== "physical" ? [] : task.simulation
    ? simulationSeedDependent(task.baseConfig) ? task.simulation.holdoutSeeds.map(seedId) : []
    : validHoldout()?.ids ?? [];
  const verificationReason = (): string => {
    if (!result?.locked || task?.evaluation !== "physical" || holdoutUsed || applied) return "";
    if (ledgerError()) return "本轮只能探索。";
    if (!worker) return "本轮复算已中断，请重新运行本地对照，开启新任务。";
    if (!tracked) return "无法记录数据用途，本轮只能探索。";
    const ids = holdoutIds();
    if (recorded() && duplicateLogs()) return "选参与验证的 IMU 输入相同，请换一份独立采集的日志。";
    if (!ids.length) return recorded() ? "要验证，请导入并确认一份独立、带外部真值的日志。" : "当前仿真没有独立输入，本轮只作对照。";
    return unseenTuningData(ids) ? "" : recorded()
      ? "这份验证数据已使用，请换一份独立采集的日志。" : "本批验证种子已使用；请在实验库更换种子，再重新对照。";
  };
  const canApply = () => Boolean(!replayLoading && result?.locked && result.acceptance?.kind === "locked" && task?.evaluation === "physical" &&
    !applied && !validationStale && !isStale() && !ledgerError());
  const refresh = (): void => {
    if (disposed) return;
    const stale = Boolean(task && isStale());
    const problem = ledgerError();
    dataError.hidden = !problem;
    dataError.textContent = problem;
    useReplay.hidden = !options.replay?.();
    const busy = Boolean(replayLoading || job || aiRequest || connection.busy());
    useReplay.disabled = verify.disabled = apply.disabled = busy;
    button("btn-tuning-search-log").disabled = button("btn-tuning-holdout-log").disabled = replayLoading;
    run.disabled = busy || (recorded() && (!searchLog || replayChanged(searchLog.replay) || mode() === "static" && !stationary.checked));
    run.textContent = result ? "重新运行本地对照" : "运行本地对照";
    cancel.hidden = !job && !aiRequest;
    verify.hidden = !result?.locked || task?.evaluation !== "physical" || holdoutUsed || stale || Boolean(verificationReason());
    apply.hidden = !canApply();
    exportReport.disabled = replayLoading || !result || Boolean(job);
    aiSection.hidden = replayLoading || !result || holdoutUsed || applied || stale;
    ask.hidden = finishedAi || requestsUsed >= ROUNDS || Boolean(prepared) || Boolean(aiResult.querySelector(".tuning-ai-card:not([data-computed])"));
    ask.disabled = send.disabled = busy || connection.dirty();
    connection.refresh();
  };
  const connection = mountTuningConnection({ signal: lifetime.signal, locked: () => Boolean(replayLoading || job || aiRequest), refresh,
    changed: () => {
      prepared = null; confirm.classList.add("hidden");
      if (aiResult.querySelector(".tuning-ai-card:not([data-computed])")) aiResult.replaceChildren();
      if (result) aiStatus.textContent = `连接配置已变化；本地结果保留，剩余 ${ROUNDS - requestsUsed} 次建议请求。`;
    },
  });
  const clearAi = (): void => {
    aiRequest?.abort(); aiRequest = null; prepared = null;
    confirm.classList.add("hidden"); aiResult.replaceChildren();
  };
  const imports = { search: 0, holdout: 0 };
  const reset = (): void => {
    imports.search++; imports.holdout++;
    job?.controller.abort(); job = null; releaseWorker();
    clearAi(); aiStatus.textContent = "";
    task = null; result = null; applied = holdoutUsed = validationStale = tracked = finishedAi = false;
    requestsUsed = 0; rounds = []; verifyAttempted = false;
    review = { schema: 1, ai: [], appliedAtIso: null };
    title.textContent = "尚无结果";
    const empty = document.createElement("div");
    empty.className = "tuning-empty";
    empty.textContent = "运行本地对照后，在这里比较基线与候选。";
    resultHost.replaceChildren(empty);
    refresh();
  };
  const buildTask = (): TuningTask => {
    const config = options.baseConfig(), controls = options.controls(), evalMode = mode(), selected = algorithm();
    const policy = KALMAN_AI_TUNING_POLICY;
    // 真实回放总从水平复位，仿真初始偏差开关不参与。保留文件的 raw/calibrated 声明。
    if (recorded() && searchLog?.replay) {
      config.initialAttitude = { kind: "level" };
      if (!searchLog.replay.applyCalibration && !searchLog.data.imuCalibrated) {
        config.magCalibrationApplied = config.accelCalibrationApplied = false;
      }
    }
    if (selected === "kalman" && !recorded()) {
      config.durationSec = policy.durationSec;
      if (config.steadyFromSec != null && (!Number.isFinite(config.steadyFromSec) ||
          config.steadyFromSec < 0 || config.steadyFromSec >= policy.durationSec)) delete config.steadyFromSec;
    }
    return {
      schema: 1, source: recorded() ? "recorded-imu" : "simulation", evaluation: evalMode,
      baseConfig: config,
      ...(selected === "kalman" ? {
        estimator: "kalman" as const, policy, parameters: {
          gyroNoiseDps: { control: controls.gyroNoiseDps, search: { ...policy.ranges.gyroNoiseDps } },
          obsNoise: { control: controls.obsNoise, search: { ...policy.ranges.obsNoise } },
        },
      } : selected === "comp" ? {
        estimator: "comp" as const, parameters: { alpha: { control: controls.alpha, search: { min: controls.alpha.min, max: controls.alpha.max } } },
      } : selected === "madg" ? {
        estimator: "madg" as const, parameters: { beta: { control: controls.beta, search: { min: controls.beta.min, max: controls.beta.max } } },
      } : {
        estimator: "mahony" as const, parameters: {
          kp: { control: controls.kp, search: { min: Math.max(controls.kp.min, 0.05), max: Math.min(controls.kp.max, 5) } },
          ki: { control: controls.ki, search: { min: 0, max: Math.min(controls.ki.max, 0.5) } },
        },
      }),
      budget: { maxCandidates: GRID }, minImprovementDeg: selected === "kalman" ? policy.improvement.absoluteDeg : 0, deferHoldout: true,
      ...(recorded() && searchLog ? {
        datasets: { search: { ...refOf(searchLog.data), ...(evalMode === "physical" ? {} : { reference: "none" as const }) } },
        ...(evalMode === "physical" && truth.checked ? { truthConfirmed: true as const } : {}),
        ...(evalMode === "static" && stationary.checked ? { staticConfirmed: true as const } : {}),
      } : { simulation: { scenarios: [config.scenario], ...tuningSeedGroups(config.seed, selected) } }),
    };
  };
  const syncData = (invalidate: boolean): void => {
    if (invalidate) reset();
    const selected = algorithm();
    get("tuning-comp-note").hidden = selected !== "comp";
    get("tuning-kalman-note").hidden = selected !== "kalman";
    const log = recorded(), hasRef = Boolean(searchLog?.data.hasTruth);
    const batch = (value: Log | null) => value ? `1 批 / ${gain(refOf(value.data).durationSec)} s` : "未导入";
    get("tuning-kalman-note").textContent = "Q 调陀螺噪声 σ（°/s）；R 调归一化方向观测噪声 σ（无量纲），耦合加计与磁两路。" +
      (log ? `按日志实际时长复算：选参 ${batch(searchLog)}，留出 ${batch(holdoutLog)}；外部真值和独立批次须确认，无零偏真值不报告零偏 NEES。`
        : "仿真固定 20 s，3 个选参种子、8 个留出种子。") +
      "先跑最多 12 组网格；AI 最多 2 轮、每轮 4 组，累计 8 个 / 总计 20 个候选，均须本地复算。其余参数与开关冻结。";
    const physical = evaluation.querySelector<HTMLOptionElement>('[value="physical"]')!;
    physical.disabled = log && !(hasRef && truth.checked);
    if (!log) evaluation.value = "physical";
    if (physical.disabled && evaluation.value === "physical") evaluation.value = "diagnostic";
    for (const id of ["tuning-eval-row", "tuning-log-actions", "tuning-log-status"]) get(id).classList.toggle("hidden", !log);
    get("tuning-truth-row").classList.toggle("hidden", !log || !hasRef);
    get("tuning-holdout-row").classList.toggle("hidden", !log || !holdoutLog || mode() !== "physical");
    get("tuning-static-row").classList.toggle("hidden", !log || mode() !== "static");
    const replay = searchLog?.replay;
    const calibration = replay?.data.imuCalibrated ? "已校准，不再校准" :
      `${replay?.data.imuCalibrated === null ? "未声明，按原始" : "原始读数"}，${replay?.applyCalibration ? "沿用已启用的 UI 校准" : "未勾选 UI 校准"}`;
    get("tuning-log-status").textContent = [
      searchLog ? `选参：${replay ? `回放 ${replay.name} · ` : ""}${searchLog.data.frames.length} 帧` +
        (replay ? ` · 水平初态 · ms、°/s、m/s²、μT · ${calibration}` : "") + ` · ${hasRef ? "含参考列" : "无姿态参考"}` +
        (searchLog.data.rejectedRows ? `，拒收 ${searchLog.data.rejectedRows} 行，不能整段评分` : "") : "请导入选参日志。",
      holdoutLog ? `验证：${holdoutLog.data.frames.length} 帧${duplicateLogs() ? "，与选参输入相同" : ""}` : "验证日志可稍后导入。",
    ].join(" ");
    if (result && !job && !isStale()) render();
    refresh();
  };
  async function loadLog(role: "search" | "holdout", input: File | TuningReplay): Promise<void> {
    if (disposed || replayLoading) return;
    const token = ++imports[role];
    const replay = "data" in input ? input : undefined;
    if (replay) {
      imports.holdout++; // 带入之前在读的验证日志不能在等待摘要时替换旧任务的数据。
      replayLoading = true;
      setStatus("正在带入当前回放，请等待日志校验完成。"); refresh();
    }
    try {
      const text = "text" in input ? await input.text() : null;
      const parsed = replay ? structuredClone(replay.data) : parseImuCsv(text!);
      if (parsed.truncated) throw new Error("日志已截断，无法整段复算。请分段重新导入，同批次不能作为独立留出。");
      if (parsed.error || parsed.frames.length < 20) throw new Error(parsed.error ?? "日志不足 20 帧");
      const timeline = monotonicTimelineMs(parsed.frames.map(frame => frame.tMs));
      const fingerprint = (time: (ms: number) => number) => hash(JSON.stringify(parsed.frames.map((f, i) => [
        time(timeline[i] - timeline[0]), f.gyroDps, f.accelMs2, f.magUt, f.hasMag, f.gyroValid, f.accelValid,
      ])));
      // 微秒整数去掉时间原点平移引入的浮点误差；同时查旧指纹，继承已有使用记录。
      // 回放已无原始文件字节，报告标识归一化帧快照。用途指纹仍与文件导入共用，不含名称、参考和校准开关。
      const [sha256, identity, legacy, csv] = await Promise.all([hash(text ?? JSON.stringify([parsed.imuCalibrated, parsed.frames])),
        fingerprint(ms => Math.round(ms * 1000)), fingerprint(ms => ms),
        hash(JSON.stringify(parsed.frames.map((f, i) => tuningCsvFrame(f, timeline[i] - timeline[0]))))]);
      if (token !== imports[role]) return;
      if (replayChanged(replay)) throw new Error("回放或校准已变化，请重新带入。");
      const ids = [...new Set([`imu-us:${identity}`, `imu:${legacy}`, `imu-us:${csv}`])];
      const log: Log = { ids, replay, data: {
        id: `${replay ? "replay" : "log"}-${sha256.slice(0, 12)}`, sha256, role, frames: parsed.frames,
        parseComplete: true, imuCalibrated: parsed.imuCalibrated, hasTruth: parsed.hasTruth, rejectedRows: parsed.invalidRows,
      } };
      if (replay) { source.value = "recorded-imu"; evaluation.value = "diagnostic"; }
      if (role === "search") { searchLog = log; truth.checked = stationary.checked = independent.checked = false; }
      else { holdoutLog = log; independent.checked = false; invalidateValidation(); }
      syncData(role === "search");
      setStatus(`${role === "search" ? "选参" : "留出"}日志已载入：${log.data.frames.length} 帧；${log.data.hasTruth ? "含姿态参考，尚需确认来源与对齐" : "无真值可用，仍可诊断"}${validationStale ? "。旧验证结果已过期。" : ""}`);
    } catch (error) { if (token === imports[role]) setStatus(`日志导入失败：${errorText(error)}`); }
    finally { if (replay) { replayLoading = false; refresh(); } }
  }
  on(useReplay, "click", () => {
    const replay = options.replay?.();
    if (!replay || useReplay.disabled) return;
    if ((result || searchLog) && !window.confirm("将用当前回放替换选参数据并清空本轮结果。需要保留结果时请先取消并导出报告。继续带入？")) return;
    void loadLog("search", replay);
  });
  for (const role of ["search", "holdout"] as const) {
    const field = input(`tuning-${role}-file`);
    on(button(`btn-tuning-${role}-log`), "click", () => field.click());
    on(field, "change", () => { const file = field.files?.[0]; field.value = ""; if (file) void loadLog(role, file); });
  }
  on(estimator, "change", () => {
    syncData(true);
    get("tuning-workbench-title").textContent = `${algorithmName(algorithm())} 调参工作台`;
    setStatus("算法已切换，请重新运行本地对照。");
  });
  on(source, "change", () => { syncData(true); setStatus("选择数据后运行本地对照。"); });
  on(evaluation, "change", () => syncData(true));
  on(truth, "change", () => {
    evaluation.value = truth.checked ? "physical" : "diagnostic"; syncData(true);
    setStatus(truth.checked ? "已确认选参参考来源与对齐，请运行本地对照。" : "已撤销选参参考确认，当前只作行为诊断。");
  });
  on(stationary, "change", () => syncData(true));
  function invalidateValidation(): void {
    if (job?.kind === "verify") cancelWork();
    if (result?.mode === "validated") validationStale = true;
  }
  on(independent, "change", () => {
    if (!independent.checked) invalidateValidation();
    syncData(false);
    if (validationStale) setStatus("留出确认已变更，旧验证不可用于应用；报告仍保留。");
    else setStatus(independent.checked ? verificationReason() || "已确认留出日志独立采集及参考对齐。" : "尚需确认留出日志独立采集及参考对齐。");
  });
  function drawTable(host: HTMLElement, headers: string[], rows: string[][], id: string): void {
    const wrap = document.createElement("div"); wrap.className = "tscroll";
    const table = document.createElement("table"); table.id = id; table.className = "metrics-table";
    const head = table.createTHead().insertRow();
    headers.forEach(text => { head.appendChild(document.createElement("th")).textContent = text; });
    const body = table.createTBody();
    for (const texts of rows) { const row = body.insertRow(); texts.forEach(text => { row.insertCell().textContent = text; }); }
    wrap.append(table); host.append(wrap);
  }
  const note = (host: HTMLElement, text: string, id?: string): void => {
    const p = document.createElement("p"); p.className = "hint";
    if (id) p.id = id;
    p.textContent = text; host.append(p);
  };
  function compReadings(runs: TuningRunRecord[]): [string, string] {
    const metrics = runs.map(r => r.run.metrics.find(m => m.id === "comp"));
    const range = (values: (number | null | undefined)[], missing: string): string => {
      const numbers = values.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
      if (!numbers.length) return missing;
      const lo = Math.min(...numbers), hi = Math.max(...numbers);
      const text = lo === hi ? lo.toFixed(3) : `${lo.toFixed(3)}–${hi.toFixed(3)}`;
      return numbers.length === values.length ? text : `${text}；${missing} ${values.length - numbers.length}/${values.length}`;
    };
    return [range(metrics.map(m => m?.convergedAt), "未达到"), range(metrics.map(m => m?.steadyErrorStdDeg), "无样本")];
  }
  function kalmanReadings(runs: TuningRunRecord[], simulation: boolean): string[] {
    const metrics = runs.map(r => r.run.metrics.find(m => m.id === "kalman")).filter(m => m !== undefined);
    const mean = (value: "steadyNisAccelMean" | "steadyNisMagMean" | "steadyNeesAttMean" | "steadyNeesBiasMean",
      count: "steadyNisAccelCount" | "steadyNisMagCount" | "steadyNeesAttCount" | "steadyNeesBiasCount"): string => {
      let sum = 0, n = 0;
      for (const metric of metrics) {
        const samples = metric[count], reading = metric[value];
        if (typeof samples === "number" && samples > 0 && typeof reading === "number" && Number.isFinite(reading)) {
          sum += reading * samples; n += samples;
        }
      }
      return `${n ? (sum / n).toFixed(2) : "—"} · n=${n}`;
    };
    const total = (key: "nisAccelRejectedCount" | "nisMagRejectedCount" | "numericalFaults" | "covarianceResets") => {
      const counts = metrics.map(m => m[key]);
      return counts.length && counts.every(n => typeof n === "number" && Number.isFinite(n))
        ? String(counts.reduce<number>((sum, n) => sum + n!, 0)) : "—";
    };
    return [mean("steadyNisAccelMean", "steadyNisAccelCount"), mean("steadyNisMagMean", "steadyNisMagCount"),
      mean("steadyNeesAttMean", "steadyNeesAttCount"), ...(simulation ? [mean("steadyNeesBiasMean", "steadyNeesBiasCount")] : []),
      `${total("nisAccelRejectedCount")} / ${total("nisMagRejectedCount")}`,
      `${total("numericalFaults")} / ${total("covarianceResets")}`];
  }
  function explainKalman(host: HTMLElement, task: TuningTask, base: TuningRunRecord[], runs: TuningRunRecord[], phase: string, prefix: string): void {
    const check = assessKalmanCandidate(pairsOf(base, runs, task.baseConfig));
    const difference = check.baselineRmse === null || check.candidateRmse === null ? null : check.baselineRmse - check.candidateRmse;
    const verdict = (passed: boolean) => check.evidenceProblem ? "证据不足" : passed ? "通过" : "未通过";
    const peak = check.worstPeak, scenario = check.worstScenario;
    const details = document.createElement("details"), summary = document.createElement("summary");
    details.id = `${prefix}-explanation`; details.open = true;
    summary.textContent = `${phase}验收依据`; details.append(summary);
    drawTable(details, ["检查", "实测", "要求", "结论"], [
      ["完整窗口与数值健康", check.evidenceProblem ?? "完整、已检查且零故障", "完整且有有效诊断样本", verdict(!check.evidenceProblem)],
      ["稳态 RMSE 改善", angle(difference), `≥ ${angle(check.improvementDeg)}（max(5%, 0.02°)）`, verdict(difference !== null && difference >= (check.improvementDeg ?? Infinity) - 1e-12)],
      ["最接近退化上限的工况", scenario ? `${scenario.scenario}：Δ ${angle(scenario.deltaDeg)}` : "—", scenario ? `≤ ${angle(scenario.limitDeg)}` : "—", verdict(Boolean(scenario && scenario.deltaDeg <= scenario.limitDeg + 1e-12))],
      ["最接近峰值退化上限的试次", peak ? `${peak.scenario} · ${peak.seed}：Δ ${angle(peak.deltaDeg)}` : "—", peak ? `≤ ${angle(peak.limitDeg)}` : "—", verdict(Boolean(peak && peak.deltaDeg <= peak.limitDeg + 1e-12))],
      ["入带试次（基线 → 候选）", `${check.baselineConverged} → ${check.candidateConverged}；丢失 ${check.convergenceLost}`, "基线已入带的试次不能丢失", verdict(check.convergenceLost === 0)],
    ], `${prefix}-criteria-table`);
    note(details, "Δ = 候选 − 基线，负值表示改善；先在每个工况内平均，再对工况等权。NIS/NEES 数值大小不决定是否通过。留出未通过时保留基线，不改试第二名。");
    if (!check.evidenceProblem && check.candidateConverged < runs.length) note(details, `候选有 ${runs.length - check.candidateConverged}/${runs.length} 个试次未入带。通过只代表相对基线满足固定规则，不代表已达到绝对精度要求。`);
    host.append(details);
  }
  function render(): void {
    if (!result || !task) return;
    const { locked, acceptance, evaluation } = result;
    const stale = !applied && (validationStale || isStale());
    title.textContent = applied ? "参数已应用" : validationStale ? "验证已过期" : stale ? "结果已过期" : acceptance ? acceptance.kind === "locked" ? "留出通过" : "留出未通过" : evaluation === "diagnostic" ? "行为诊断完成" : locked ? "找到选参候选" : "保留基线";
    resultHost.replaceChildren();
    note(resultHost, stale ? "历史结果已过期，不能应用到当前配置。" : [acceptance ? (acceptance.kind === "locked" ? "留出通过" : "留出未通过，保留基线")
      : evaluation === "physical" ? locked ? "仅选参，尚未验收" : "未锁定候选，不应用参数" : "只作诊断，不应用参数",
      verificationReason(),
    ].filter(Boolean).join(" · "), "tuning-verdict");
    renderResults(resultHost, task, result, "tuning", stale);
  }
  function renderResults(host: HTMLElement, task: TuningTask, result: TuningDone, prefix: string, stale = false): void {
    const { baseline, search, locked, evaluation, acceptance, holdout } = result;
    const reason = stale && acceptance?.kind === "locked" ? "锁定候选曾通过留出验证。" : acceptance?.reason ?? result.selection.reason;
    const selected = task.estimator, isStatic = evaluation === "static";
    const originText = (origin: TuningDone["search"][number]["candidate"]["origin"]) =>
      ({ grid: "本地网格", refine: "局部细化", user: "用户候选", ai: "AI · 已复算" })[origin];
    const metric = isStatic ? "静止漂移 RMS" : "稳态 RMSE";
    const extremes = isStatic ? "最大漂移角（°） / 最大帧间角速率（°/s）" : "P95 / 峰值（°）";
    const comparison = (base: TuningRunRecord[], runs: TuningRunRecord[]) =>
      pairsOf(base, runs, task.baseConfig).map(pair => pairDelta(pair, evaluation, selected));
    const ranked = search.map(item => ({ item, pairs: comparison(baseline, item.runs) }))
      .map(row => ({ ...row, mean: meanPairDelta(row.pairs) })).sort((a, b) => (a.mean ?? Infinity) - (b.mean ?? Infinity));
    const best = search.find(item => locked && candidateKey(item.candidate.effective) === candidateKey(locked)) ?? ranked[0]?.item;
    note(host, `基线 ${baseline[0] ? valuesText(baseline[0].values) : "未记录"} · 锁定 ${locked ? valuesText(locked) : "无"}`);
    if (best && evaluation !== "diagnostic") {
      const pairs = comparison(baseline, best.runs);
      const average = (key: "baseline" | "candidate") => meanPairDelta(pairs.map(p => ({ ...p, delta: p[key]?.steadyRmse ?? null })));
      const line = document.createElement("strong"); line.className = "tuning-comparison";
      line.textContent = `选参集 ${metric}：${angle(average("baseline"))} → ${angle(average("candidate"))}（Δ ${angle(meanPairDelta(pairs))}）`;
      host.append(line);
      if (!locked) note(host, `对照值 ${valuesText(best.candidate.effective)}；` + (meanPairDelta(pairs) === null ? "证据不足，无法比较。" : "这是平均误差最低的候选，尚未通过推荐条件。"));
    }
    if (selected === "comp" && evaluation === "physical") {
      drawTable(host, ["选参对照", "入带起点（s）", "稳态波动 σ（°）"], [
        ["基线", ...compReadings(baseline)],
        ...(best ? [[valuesText(best.candidate.effective), ...compReadings(best.runs)]] : []),
      ], `${prefix}-comp-readings`);
      note(host, "各试次范围；入带起点为误差≤2°且持续1秒的起点。σ为同一稳态窗口误差角的标准差，不是角速率。排序仍用稳态 RMSE。α 增大可能更快纠偏，也可能放大观测噪声。");
    }
    if (selected === "kalman") {
      const key = locked ? candidateKey(locked) : null;
      note(host, reason, `${prefix}-kalman-reason`);
      if (evaluation === "physical") {
        if (holdout.length && locked) explainKalman(host, task, holdout.filter(r => candidateKey(r.values) !== key), holdout.filter(r => candidateKey(r.values) === key), "独立留出", prefix);
        else if (best) explainKalman(host, task, baseline, best.runs, "选参对照", prefix);
      }
      const readings = (runs: TuningRunRecord[]) => kalmanReadings(runs, task.source === "simulation");
      drawTable(host, ["一致性诊断", "NIS 加计", "NIS 磁", "NEES 姿态", ...(task.source === "simulation" ? ["NEES 零偏"] : []), "拒绝 加/磁", "故障/重置"], [
        ["选参 · 基线", ...readings(baseline)],
        ...(best ? [["选参 · 候选", ...readings(best.runs)]] : []),
        ...(holdout.length ? [
          ["留出 · 基线", ...readings(holdout.filter(r => candidateKey(r.values) !== key))],
          ["留出 · 候选", ...readings(holdout.filter(r => candidateKey(r.values) === key))],
        ] : []),
      ], `${prefix}-kalman-readings`);
      note(host, "稳态 NIS/NEES 仅诊断，不参与数值排序或卡方验收；各自附有效样本数 n，无样本显示 —。拒绝和故障/异常恢复重置为全程计数。" +
        (task.source === "simulation" ? "姿态/零偏 NEES 为两个边缘块。" : "日志无零偏真值，不报告零偏 NEES；姿态 NEES 需要外部姿态参考。"), `${prefix}-kalman-diagnostic-note`);
    } else {
      note(host, reason, `${prefix}-reason`);
      if (evaluation !== "diagnostic") note(host, `当前准则：${metric}先在工况内平均，再对工况等权；平均误差下降须超过最小改善量 ${angle(task.minImprovementDeg)} 才算严格改善。` +
        (task.maxErrorDeg === undefined ? "未设硬峰值上限；通过不代表全指标改善。" : `候选${isStatic ? "最大帧间角速率" : "峰值"}还须 ≤ ${angle(task.maxErrorDeg, isStatic)}。`) +
        "逐配对 Δ = 候选 − 基线，正值退化、负值改善；缺指标为证据不足，不补零。", `${prefix}-criteria`);
    }
    const worstDelta = (pairs: ReturnType<typeof comparison>, key: "p95" | "max") =>
      pairs.length && pairs.every(p => p.delta !== null && p.baseline && p.candidate)
        ? angle(Math.max(...pairs.map(p => p.candidate![key] - p.baseline![key])), isStatic && key === "max") : "证据不足";
    if (holdout.length && locked) {
      const key = candidateKey(locked);
      const pairs = comparison(holdout.filter(r => candidateKey(r.values) !== key), holdout.filter(r => candidateKey(r.values) === key));
      drawTable(host, ["独立验证", `基线 ${metric}（°）`, `候选 ${metric}（°）`, "Δ（°）"], pairs.map(p => [
        p.seed < 0 ? p.scenario : `${p.scenario} · ${p.seed}`, angle(p.baseline?.steadyRmse ?? null),
        angle(p.candidate?.steadyRmse ?? null), angle(p.delta),
      ]), `${prefix}-holdout-table`);
      if (selected !== "kalman") note(host, `留出逐配对最差 Δ：${extremes} = ${worstDelta(pairs, "p95")} / ${worstDelta(pairs, "max")}`);
    }
    if (evaluation === "diagnostic") {
      note(host, "行为诊断没有物理真值，不判定精度改善，也不开放应用。");
      const rows = search.map(item => item.runs[0]).filter(Boolean);
      drawTable(host, ["参数", "来源", "加计夹角 RMS（°）", "加计采用 / 拒绝", "磁采用 / 拒绝"], [...baseline, ...rows].map((r, i) => {
        const b = (r.run as RecordedRunResult).recordedStats?.behavior;
        return [i < baseline.length ? `基线 ${valuesText(r.values)}` : valuesText(r.values), i < baseline.length ? "基线" : originText(search[i - baseline.length].candidate.origin), angle(b?.accelAlignRmsDeg ?? null),
          b ? `${b.accel.applied} / ${b.accel.rejected}` : "—", b ? `${b.mag.applied} / ${b.mag.rejected}` : "—"];
      }), `${prefix}-table`);
    } else {
      const details = document.createElement("details"), caption = document.createElement("summary");
      caption.textContent = `候选与指标（${search.length} 组）`; details.append(caption);
      drawTable(details, ["候选", "来源", `平均 Δ ${metric}（°）`, "最差 Δ（°）", extremes, ...(selected === "kalman" ? ["验收判断"] : ["逐配对最差 Δ：" + extremes]), ...(selected === "comp" && !isStatic ? ["入带起点（s）", "稳态波动 σ（°）"] : [])], ranked.map(({ item, mean, pairs }) => {
        const valid = pairs.length > 0 && pairs.every(p => p.baseline && p.candidate && p.delta !== null);
        const judged = selected === "kalman" ? selectLockedCandidate([{ values: item.candidate.effective, pairs: pairsOf(baseline, item.runs, task.baseConfig) }], task.minImprovementDeg, task.maxErrorDeg, evaluation, selected) : null;
        return [valuesText(item.candidate.effective), originText(item.candidate.origin), angle(mean), angle(valid ? Math.max(...pairs.map(p => p.delta!)) : null),
          valid ? `${angle(Math.max(...pairs.map(p => p.candidate!.p95)))} / ${angle(Math.max(...pairs.map(p => p.candidate!.max)), isStatic)}` : "证据不足",
          ...(judged ? [judged.kind === "locked" ? "满足选参条件" : judged.reason] : [`${worstDelta(pairs, "p95")} / ${worstDelta(pairs, "max")}`]),
          ...(selected === "comp" && !isStatic ? compReadings(item.runs) : [])];
      }), `${prefix}-table`);
      host.append(details);
      // 只比较同一选参网格上相邻的有效值。基线也可补齐被网格去重的点，留出和 AI 都不参与。
      const points = [baseline, ...search.filter(item => item.candidate.origin === "grid").map(item => item.runs)].filter(runs => runs.length);
      const keys = tuningKeys(selected);
      const names = { kp: "Kp", ki: "Ki", beta: "β", alpha: "α", gyroNoiseDps: "Q σ", obsNoise: "R σ" };
      const unit = (key: TuningParameter) => key === "gyroNoiseDps" ? "°/s" : key === "alpha" ? " s⁻¹" : "";
      const rows: string[][] = [];
      let improved = 0, regressed = 0;
      for (const key of keys) {
        const fixed = keys.find(other => other !== key);
        const value = (runs: TuningRunRecord[]) => runs[0].values[key]!;
        const other = (runs: TuningRunRecord[]) => fixed ? runs[0].values[fixed]! : 0;
        points.sort((a, b) => other(a) - other(b) || value(a) - value(b));
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1], b = points[i];
          if (other(a) !== other(b) || !(value(a) < value(b))) continue;
          const change = `${names[key]} ${gain(value(a))} → ${gain(value(b))}${unit(key)}`;
          for (const pair of comparison(a, b)) {
            const delta = pair.delta;
            const outcome = delta === null ? "证据不足" : Math.abs(delta) < 1e-12 ? "持平"
              : delta < 0 ? "改善" : "退化";
            if (outcome === "改善") improved++;
            if (outcome === "退化") regressed++;
            rows.push([change, ...(fixed ? [`${names[fixed]} ${gain(other(a))}${unit(fixed)}`] : []),
              pair.seed < 0 ? pair.scenario : `${pair.scenario} · ${pair.seed}`,
              `${angle(pair.baseline?.steadyRmse ?? null)} → ${angle(pair.candidate?.steadyRmse ?? null)}`,
              delta === null ? outcome : `${outcome} ${Math.abs(delta) < 0.00005 && outcome !== "持平" ? "<0.0001°" : angle(Math.abs(delta))}`]);
          }
        }
      }
      const sensitivity = document.createElement("details"), summary = document.createElement("summary");
      sensitivity.className = "tuning-sensitivity";
      summary.textContent = `参数敏感度 · 改善 ${improved} 对，退化 ${regressed} 对`;
      sensitivity.append(summary);
      note(sensitivity, rows.length ? "按参数从小到大，比较同工况、同输入下只改一项的相邻实测值。仅用基线与本地网格，不改变锁定候选。"
        : "没有只改变一个参数的同工况配对，无法比较。");
      if (rows.length) drawTable(sensitivity, ["参数变化", ...(keys.length > 1 ? ["固定"] : []), "工况 / 种子", metric, "变化量"], rows, `${prefix}-sensitivity-table`);
      host.append(sensitivity);
    }
  }
  function recoveryText(): string {
    return (result ? "已完成的本地结果保留。" : "尚无已完成的本地结果，请重新运行本地对照。") +
      (requestsUsed ? `本任务 AI 已记账 ${requestsUsed} 次尝试，可能已转发；未知用量不退还。` : "本任务 AI 摘要未发送。") +
      `剩余 ${ROUNDS - requestsUsed} 次建议请求。` +
      (holdoutUsed ? "留出已登记使用，取消或失败也不得重用；更换独立日志或种子后，须重新本地对照开启新任务。"
        : (verifyAttempted ? "留出登记未确认；已用数据不可重用，请检查用途状态。" : "留出尚未登记使用。") + (result && !worker ? "本轮复算已中断，请重新运行本地对照，开启新任务。"
          : result ? "可按剩余预算再次请求 AI，或验证当前候选（须满足独立数据条件）。" : ""));
  }
  function cancelWork(): void {
    if (job && result) finishedAi = true;
    // 网络取消不终止保存累计选参证据的生产 Worker。
    if (job || !aiRequest) releaseWorker();
    job?.controller.abort(); job = null;
    clearAi(); aiStatus.textContent = "";
    setStatus(`已取消。${recoveryText()}`); refresh();
  }
  function currentReport() {
    if (!result || !task) throw new Error("尚无调参结果");
    return buildTuningReport({ createdAtIso: new Date().toISOString(), buildId: result.buildId, task, result, review,
      ...(requestsUsed || task.estimator === "comp" || task.estimator === "kalman" && task.policy.id === KALMAN_AI_TUNING_POLICY.id ? {
        aiSearch: { requestsUsed, requestLimit: ROUNDS, candidatesUsed: candidatesUsed(), candidateLimit: ROUNDS * PER_ROUND, rounds },
      } : {}),
    });
  }
  async function start(kind: JobKind, frozen: TuningTask, candidates?: TuningValues[], model?: string): Promise<void> {
    if (disposed) return;
    imports.search++; imports.holdout++;
    const parsed = parseTuningTask(frozen);
    if (!parsed.ok) { setStatus(`任务无效：${parsed.error}`); refresh(); return; }
    const current: NonNullable<typeof job> = { kind, controller: new AbortController() };
    job = current; const id = ++jobId;
    refresh(); setStatus(kind === "verify" ? "正在验证当前候选…" : "正在本地复算…");
    const holdout = kind === "verify" ? validHoldout()?.data : undefined;
    const locked = result?.locked;
    const error = (message: string): void => {
      if (job !== current) return;
      releaseWorker(); job = null;
      if (result) finishedAi = true;
      setStatus(`调参失败：${message}。${recoveryText()}`);
      render(); refresh();
    };
    if (kind !== "ai") {
      if (kind === "verify") verifyAttempted = true;
      const ids = kind === "verify" ? holdoutIds() : frozen.simulation ? frozen.simulation.searchSeeds.map(seedId) : searchLog!.ids;
      const recordedUse = await recordTuningData(ids, kind === "verify", current.controller.signal);
      if (job !== current) return;
      if (kind === "verify") {
        if (!recordedUse) { error("验证数据已用过或用途记录不可写"); return; }
        holdoutUsed = true;
      } else tracked = recordedUse;
    }
    if (isStale()) { error("当前解算配置已变化，请重新对照"); return; }
    try {
      if (kind === "verify" && !locked) throw new Error("没有可验证的候选");
      const currentWorker = worker ??= new Worker(workerUrl, { type: "module", name: "mahony-tuning" });
      currentWorker.onerror = () => {
        if (worker !== currentWorker) return;
        if (job === current) error("Worker 执行失败");
        else { releaseWorker(); finishedAi = true; setStatus(`Worker 执行失败。${recoveryText()}`); refresh(); }
      };
      currentWorker.onmessage = ({ data: message }: MessageEvent<TuningResponse>) => {
        if (worker !== currentWorker || job !== current || id !== message.jobId) return;
        if (message.type === "progress" || message.type === "heartbeat") {
          setStatus(`复算中 ${message.done} / ${message.total}`); return;
        }
        if (message.type !== "done") { error(message.type === "error" ? message.message : "已取消"); return; }
        job = null;
        if (kind === "verify") releaseWorker();
        const done = message.result;
        if (kind === "verify" && result) {
          result = { ...result, holdout: done.holdout, acceptance: done.acceptance, mode: done.mode };
          task = parsed.value;
        } else if (kind === "ai" && result && task) {
          const search = [...result.search, ...done.search];
          const selection = done.evaluation === "diagnostic" ? done.selection
            : selectLockedCandidate(search.map(item => ({ values: item.candidate.effective, pairs: pairsOf(result!.baseline, item.runs, task!.baseConfig) })),
              task.minImprovementDeg, task.maxErrorDeg, task.evaluation, task.estimator);
          rounds.push({ index: requestsUsed, candidateCount: done.search.length, model: model ?? null,
            best: done.locked, meanDeltaDeg: done.selection.deltaMeanDeg });
          result = { ...result, search, selection, locked: selection.candidate };
          aiStatus.textContent = `已复算 ${candidatesUsed()} 个 AI 候选（${requestsUsed}/${ROUNDS} 轮）。`;
        } else { result = done; task = { ...parsed.value, budget: { maxCandidates: GRID + ROUNDS * PER_ROUND } }; }
        setStatus(isStale() ? "当前解算配置已变化，结果已过期。"
          : kind === "verify" ? "验证完成。只有通过后才可应用。" : "对照完成。左侧解算参数未改变。");
        render(); refresh();
      };
      // 诊断或静止对照不向 Worker 传未确认的参考，避免报告或 AI 摘要出现物理误差。
      let search = parsed.value.source === "recorded-imu" ? searchLog?.data : undefined;
      if (search?.hasTruth && parsed.value.evaluation !== "physical") {
        search = { ...search, hasTruth: false, frames: search.frames.map(({ qTrue: _reference, ...imu }) => imu) };
      }
      currentWorker.postMessage({ type: "start", jobId: id, task: parsed.value, buildId: options.buildId(),
        ...(candidates ? { candidates } : kind === "verify" && locked ? { verifyCandidate: locked } : {}),
        ...((frozen.estimator === "comp" || frozen.estimator === "kalman" && frozen.policy.id === KALMAN_AI_TUNING_POLICY.id) && kind !== "grid"
          ? kind === "verify" ? { verifyEvidence: currentReport() } : { searchEvidence: currentReport() } : {}),
        ...(search ? { recorded: { search, ...(holdout ? { holdout } : {}) } } : {}),
      } satisfies TuningRequest);
    } catch (err) { error(errorText(err)); }
  }
  on(run, "click", () => { if (!run.disabled && !job) { reset(); void start("grid", buildTask()); } });
  on(cancel, "click", () => { if (job || aiRequest) cancelWork(); });
  on(verify, "click", () => {
    if (verify.disabled || !task || !result?.locked || job || aiRequest || holdoutUsed || isStale() || task.evaluation !== "physical" || verificationReason()) return;
    const { deferHoldout: _, ...frozen } = task;
    const log = validHoldout();
    if (frozen.datasets && log) {
      frozen.datasets = { search: frozen.datasets.search, holdout: refOf(log.data) }; frozen.holdoutIndependent = true;
    }
    clearAi(); void start("verify", frozen);
  });
  on(apply, "click", () => {
    if (job || !task || task.estimator !== algorithm() || !result?.locked || !canApply()) return;
    const written = options.apply(task.estimator, result.locked);
    if (!written.ok) { setStatus(`应用失败：${written.error}`); return; }
    review.appliedAtIso = new Date().toISOString();
    applied = true; releaseWorker(); setStatus(`参数已应用：${valuesText(result.locked)}（已核对读回）`); render(); refresh();
  });
  function showSuggestion(suggestion: AiSuggestion, model: string): void {
    if (!task || !result) return;
    review.ai.push({ index: requestsUsed, model, hypotheses: [...suggestion.hypotheses] });
    const base = effectiveBaselineValues(task);
    if (!base.ok) throw new Error(base.error);
    const seen = new Set([candidateKey(base.value), ...result.search.map(item => candidateKey(item.candidate.effective))]);
    const values: TuningValues[] = [];
    const remaining = Math.min(PER_ROUND, ROUNDS * PER_ROUND - candidatesUsed(), task.budget.maxCandidates - result.search.length);
    for (const proposed of suggestion.candidates) {
      if (values.length >= remaining) break;
      const value = effectiveTuningValues(task, proposed);
      if (!value.ok || seen.has(candidateKey(value.value))) continue;
      seen.add(candidateKey(value.value)); values.push(value.value);
    }
    if (!values.length) { aiStatus.textContent = `AI 未给出新的有效候选；剩余 ${ROUNDS - requestsUsed} 次建议请求，也可验证当前候选。`; return; }
    const card = document.createElement("div"); card.className = "tuning-ai-card";
    note(card, `第 ${requestsUsed}/${ROUNDS} 轮 · ${model} · 待验证假设`);
    if (suggestion.observations[0]) note(card, suggestion.observations[0]);
    const list = document.createElement("div"); list.className = "tuning-candidate-list";
    const boxes = values.map(value => {
      const label = document.createElement("label"), check = document.createElement("input");
      check.type = "checkbox"; check.checked = true;
      label.append(check, valuesText(value)); list.append(label);
      return check;
    });
    const compute = document.createElement("button"); compute.type = "button"; compute.className = "btn";
    const checked = () => values.filter((_, index) => boxes[index].checked);
    const update = () => { const count = checked().length; compute.disabled = count === 0; compute.textContent = `复算 ${count} 个候选`; };
    boxes.forEach(box => box.addEventListener("change", update)); update();
    compute.addEventListener("click", () => {
      if (replayLoading || !card.isConnected || card.hasAttribute("data-computed") || !task || !result || job || holdoutUsed || isStale()) return;
      const selected = checked(); if (!selected.length) return;
      card.dataset.computed = ""; compute.disabled = true;
      boxes.forEach(box => { box.disabled = true; });
      aiStatus.textContent = "正在复算 AI 候选。";
      void start("ai", { ...task, budget: { maxCandidates: PER_ROUND } }, selected, model);
    });
    const details = document.createElement("details"), summary = document.createElement("summary");
    summary.textContent = "查看 AI 的观察与限制"; details.append(summary);
    for (const text of [...suggestion.observations, ...suggestion.hypotheses, ...suggestion.validation, ...suggestion.risks]) note(details, text);
    card.append(list, compute, details); aiResult.replaceChildren(card);
    aiStatus.textContent = "AI 建议已返回。选择候选后，用本地数据复算。";
  }
  on(ask, "click", async () => {
    if (replayLoading || !task || !result || job || aiRequest || connection.busy() || connection.dirty() || prepared || holdoutUsed || finishedAi || requestsUsed >= ROUNDS || isStale()) return;
    const controller = new AbortController(); aiRequest = controller;
    aiStatus.textContent = "正在连接本机 AI…"; refresh();
    try {
      const session = await connection.readSession(controller.signal);
      const { configured, model, upstreamHost, estimators } = session;
      if (!configured) throw new Error("请展开 AI 设置，填写并保存服务地址与模型");
      if (aiRequest !== controller || !task || !result || isStale()) return;
      if (task.estimator !== "mahony" && !(Array.isArray(estimators) && estimators.includes(task.estimator))) {
        throw new Error(`本机代理未声明 ${algorithmName(task.estimator)} 能力，需重启 npm run tuning:serve；尚未向模型发送摘要`);
      }
      const summary = serializeAiSummary(buildAiTuningSummary(task, result, {
        index: requestsUsed + 1, total: ROUNDS, requestsUsed, requestLimit: ROUNDS,
        candidatesUsed: candidatesUsed(), candidateLimit: ROUNDS * PER_ROUND,
      }));
      prepared = { ...session, summary };
      get("ai-confirm-text").textContent = `发送 ${algorithmName(task.estimator)} 选参摘要到 ${model} @ ${upstreamHost}（${new TextEncoder().encode(summary).length} 字节，不含原始帧或留出数据）。`;
      confirm.classList.remove("hidden"); aiStatus.textContent = "已准备发送摘要。"; send.focus();
    } catch (error) {
      if (aiRequest === controller) aiStatus.textContent = `未连接：${errorText(error)}。不影响本地验证。`;
    } finally { if (aiRequest === controller) { aiRequest = null; refresh(); } }
  });
  on(button("btn-ai-dismiss"), "click", () => {
    if (replayLoading) return;
    clearAi(); aiStatus.textContent = "未发送；可继续本地验证。"; refresh(); ask.focus();
  });
  on(send, "click", async () => {
    if (replayLoading || !task || !prepared || job || aiRequest || connection.busy() || connection.dirty() || !result || holdoutUsed || finishedAi || requestsUsed >= ROUNDS || isStale()) return;
    const { summary, token, model, upstreamHost, revision } = prepared;
    prepared = null; confirm.classList.add("hidden");
    const controller = new AbortController(); aiRequest = controller; refresh();
    aiStatus.textContent = `等待本机 AI（${requestsUsed + 1}/${ROUNDS}）…`;
    try {
      const digest = await hash(summary);
      if (aiRequest !== controller || isStale()) return;
      requestsUsed++; // 从尝试转发开始记账；超时或取消不退还未知的上游用量。
      const response = await fetch("/api/ai/advise", { method: "POST", signal: controller.signal,
        headers: { "content-type": "application/json", "x-tuning-session": token },
        body: JSON.stringify({ summaryText: summary, summarySha256: digest }),
      });
      const payload = await response.json();
      if (aiRequest !== controller || !task || isStale()) return;
      if (!response.ok && payload.forwarded === false) requestsUsed--;
      if (!response.ok) throw new Error(payload.message ?? "本机 AI 未返回有效建议");
      if (payload.model !== model || payload.upstreamHost !== upstreamHost || payload.revision !== revision) throw new Error("服务配置已变化，旧响应未采用");
      showSuggestion(validateAiSuggestion(payload.suggestion, task.estimator), model);
    } catch (error) {
      if (aiRequest === controller) aiStatus.textContent = `AI 请求失败：${errorText(error)}。本地结果保留。` +
        (requestsUsed < ROUNDS ? `可在 AI 设置修正后重试（剩余 ${ROUNDS - requestsUsed} 次）。` : "本轮请求已用完，可继续验证当前候选。");
    } finally { if (aiRequest === controller) { aiRequest = null; refresh(); } }
  });
  on(exportReport, "click", () => {
    if (replayLoading || !result || !task || job) return;
    try {
      const report = currentReport();
      const url = URL.createObjectURL(new Blob([serializeTuningReport(report)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = `tuning-report-${Date.now()}.json`;
      dialog.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
      setStatus("报告已导出。");
    } catch (error) { setStatus(`报告导出失败：${errorText(error)}`); }
  });
  const reportFile = input("tuning-report-file");
  on(button("btn-tuning-import"), "click", () => reportFile.click());
  on(reportFile, "change", async () => {
    const file = reportFile.files?.[0]; reportFile.value = ""; if (!file) return;
    try {
      const report = validateTuningReport(JSON.parse(await file.text()));
      if (disposed) return;
      const history = get("tuning-history");
      history.replaceChildren(); history.hidden = false;
      note(history, `只读调参报告 · ${algorithmName(report.task.estimator)} · ${report.task.source} / ${report.task.evaluation} · ${report.buildId} · ${report.createdAtIso} · 报告内历史结论，不决定当前应用资格：${report.selection.reason}。${report.acceptance?.reason ?? "未验证"}。`, "tuning-report-view");
      const close = document.createElement("button"); close.type = "button"; close.className = "btn";
      close.id = "tuning-history-close"; close.textContent = "关闭历史报告";
      close.addEventListener("click", () => { history.replaceChildren(); history.hidden = true; button("btn-tuning-import").focus(); });
      history.append(close);
      // 紧凑报告只提供展示/评分所需字段，不恢复运行轨迹或当前任务。
      const records = (runs: TuningReportRun[]): TuningRunRecord[] => runs.map(run => ({ ...run, run: run as unknown as TuningRunRecord["run"] }));
      renderResults(history, report.task, { ...report, evaluation: report.task.evaluation,
        baseline: records(report.baseline), search: report.search.map(item => ({ ...item, runs: records(item.runs) })), holdout: records(report.holdout),
      }, "tuning-history");
      note(history, report.aiSearch ? `AI 请求 ${report.aiSearch.requestsUsed}/${report.aiSearch.requestLimit} · 候选 ${report.aiSearch.candidatesUsed}/${report.aiSearch.candidateLimit}；` +
        report.aiSearch.rounds.map(round => `第 ${round.index} 轮 ${round.model ?? "模型未记录"}：${round.candidateCount} 个候选`).join("；") : "AI 轮次与模型：未记录。");
      const review = report.review;
      note(history, review ? review.appliedAtIso
        ? `历史应用记录：${review.appliedAtIso} 已应用锁定参数，读回一致（仅为报告记录，不表示当前配置）。`
        : "历史应用记录：截至导出尚未成功应用，不代表主动拒绝。"
        : "AI 假设摘要、用户应用决定：未记录。", "tuning-history-application");
      if (review) {
        const details = document.createElement("details"), summary = document.createElement("summary");
        details.id = "tuning-history-ai"; summary.textContent = "AI 假设摘要（待验证，不作为精度证据）"; details.append(summary);
        if (!review.ai.length) note(details, "本任务没有已返回的 AI 假设记录。");
        for (const item of review.ai) note(details, `第 ${item.index} 轮 · ${item.model}：${item.hypotheses.join("；") || "未提供假设"}`);
        history.append(details);
      }
      get("tuning-report-view").scrollIntoView({ block: "nearest" }); setStatus("只读报告已载入；未修改当前解算。");
    } catch (error) { setStatus(`报告导入失败：${errorText(error)}`); }
  });
  function markStale(): void {
    if (!task || applied || !isStale()) return;
    cancelWork();
    if (result) render(); else title.textContent = "结果已过期";
    setStatus("当前解算配置已变化，请重新对照。");
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true; lifetime.abort();
    imports.search++; imports.holdout++;
    job?.controller.abort(); job = null; releaseWorker(); clearAi();
    task = result = null;
  }
  on(button("btn-tuning-close"), "click", () => dialog.close());
  on(dialog, "click", event => { if (event.target === dialog) dialog.close(); });
  on(window, "storage", () => { if (result && !job && !isStale()) render(); refresh(); });
  on(window, "pagehide", dispose);
  syncData(false);
  return {
    open: () => { if (disposed) return; if (!dialog.open) dialog.showModal(); markStale(); refresh(); }, markStale, dispose,
    state: () => ({ status: status.textContent ?? "", running: Boolean(job), jobId, result,
      accepted: canApply(),
      aiRequestsUsed: requestsUsed, aiCandidatesUsed: candidatesUsed(), best: result?.locked ?? null, holdoutUsed }),
  };
}
