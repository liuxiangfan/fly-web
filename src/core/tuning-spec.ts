/**
 * 调参任务的冻结契约：按估计器限制参数，评分一律使用量化后的有效值。
 * 本模块不依赖 DOM；Worker 从原值重算有效值，不信任调用方提交的读回值。
 */
import {
  canonicalizeExperimentConfig,
  DEFAULT_FEEDBACK_SOURCE,
  effectiveClosedLoop,
  experimentConfigProblems,
  type ExperimentConfig,
} from "./experiment-config";
import { scenarios } from "./scenarios";

export const TUNING_SCHEMA = 1;
export const TUNING_PARAMETERS = ["kp", "ki"] as const; // 旧 Mahony 白名单
export type TuningEstimator = "mahony" | "madg" | "comp" | "kalman";
export type TuningParameter = "kp" | "ki" | "beta" | "alpha" | "gyroNoiseDps" | "obsNoise";
const TUNING_KEYS = { mahony: TUNING_PARAMETERS, madg: ["beta"], comp: ["alpha"], kalman: ["gyroNoiseDps", "obsNoise"] } as const;
export const tuningKeys = (estimator: TuningEstimator): readonly TuningParameter[] => TUNING_KEYS[estimator];
type OnlyValues<K extends TuningParameter> = Record<K, number> & Partial<Record<Exclude<TuningParameter, K>, never>>;
export type MahonyValues = OnlyValues<"kp" | "ki">;
export type KalmanValues = OnlyValues<"gyroNoiseDps" | "obsNoise">;
export type TuningValues = MahonyValues | OnlyValues<"beta"> | OnlyValues<"alpha"> | KalmanValues;

/** schema=1 的算法专属固定规则；仅 Kalman 任务必须携带，禁止调用方改阈值。 */
export const KALMAN_TUNING_POLICY = {
  id: "kalman-two-noise/v1",
  durationSec: 20,
  searchSeedCount: 3,
  holdoutSeedCount: 8,
  grid: { gyroNoiseDps: 4, obsNoise: 3 },
  maxCandidates: 12,
  ranges: { gyroNoiseDps: { min: 0.01, max: 2 }, obsNoise: { min: 0.005, max: 1 } },
  improvement: { absoluteDeg: 0.02, baselineFraction: 0.05 },
  scenarioRegression: { absoluteDeg: 0.05, baselineFraction: 0.1 },
  peakRegression: { absoluteDeg: 1, baselineFraction: 0.2 },
  frozen: "all-other-parameters-and-switches",
  ranking: "scenario-equal-steady-rmse",
  incompleteOrUnstable: "insufficient",
  convergence: "reject-baseline-converged-candidate-unconverged",
  consistency: "diagnostic-only",
  covarianceReset: "preserve-and-record",
} as const;
export const KALMAN_AI_TUNING_POLICY = {
  ...KALMAN_TUNING_POLICY,
  id: "kalman-two-noise/v2",
  maxCandidates: 20,
  ai: { requestLimit: 2, candidatesPerRound: 4, candidateLimit: 8 },
} as const;
export type TuningOrigin = "grid" | "refine" | "user" | "ai";

export interface TuningControl {
  min: number;
  max: number;
  step: number;
}
export interface TuningParameterSpec {
  control: TuningControl;
  search: { min: number; max: number };
}
export interface TuningCandidate {
  proposed: TuningValues;
  origin: TuningOrigin;
}
export type TuningProposal = Partial<Record<TuningParameter, number>>;
export interface EffectiveCandidate extends TuningCandidate {
  effective: TuningValues;
}

export type TuningSource = "simulation" | "recorded-imu";
export type TuningEvaluation = "physical" | "static" | "diagnostic";
export interface TuningDatasetRef {
  id: string;
  sha256: string;
  role: "search" | "holdout";
  frameCount: number;
  durationSec: number;
  reference: "external" | "none";
  imuCalibrated: boolean | null;
}

/** 仿真用种子；真实日志用不可变数据引用。两种来源共用候选与预算。 */
export type SimulationTuningTask = MahonyTuningTask & {
  source: "simulation";
  evaluation: "physical";
  simulation: NonNullable<MahonyTuningTask["simulation"]>;
};

interface TuningTaskBase {
  schema: typeof TUNING_SCHEMA;
  source: TuningSource;
  evaluation: TuningEvaluation;
  baseConfig: ExperimentConfig;
  simulation?: {
    scenarios: string[];
    searchSeeds: number[];
    holdoutSeeds: number[];
  };
  datasets?: {
    search: TuningDatasetRef;
    holdout?: TuningDatasetRef;
  };
  /** 只有用户显式声明“本段设备姿态不变”才允许 static。 */
  staticConfirmed?: true;
  /** 真实日志留出必须由用户确认来自独立采集批次；文件哈希不同不算证明。 */
  holdoutIndependent?: true;
  /** 实录物理评价：用户确认真值来自独立参考，且坐标与时钟已对齐。 */
  truthConfirmed?: true;
  /** 多轮搜索先只排序选参集，留到最后一次验收，避免反复消耗留出。 */
  deferHoldout?: true;
  budget: { maxCandidates: number };
  minImprovementDeg: number;
  maxErrorDeg?: number;
}

type ParameterSpecs<K extends TuningParameter> = Record<K, TuningParameterSpec> & Partial<Record<Exclude<TuningParameter, K>, never>>;
export interface MahonyTuningTask extends TuningTaskBase {
  estimator: "mahony";
  parameters: ParameterSpecs<"kp" | "ki">;
}
export interface MadgwickTuningTask extends TuningTaskBase {
  estimator: "madg";
  parameters: ParameterSpecs<"beta">;
}
export interface ComplementaryTuningTask extends TuningTaskBase {
  estimator: "comp";
  parameters: ParameterSpecs<"alpha">;
}
export interface KalmanTuningTask extends TuningTaskBase {
  estimator: "kalman";
  parameters: ParameterSpecs<"gyroNoiseDps" | "obsNoise">;
  policy: typeof KALMAN_TUNING_POLICY | typeof KALMAN_AI_TUNING_POLICY;
}
export type TuningTask = MahonyTuningTask | MadgwickTuningTask | ComplementaryTuningTask | KalmanTuningTask;

export type TuningResult<T> = { ok: true; value: T } | { ok: false; error: string };
const sameKeys = (value: unknown, expected: readonly string[]): boolean =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Reflect.ownKeys(value).length === expected.length && expected.every(key => Object.prototype.propertyIsEnumerable.call(value, key));
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const rangeText = (control: TuningControl): string =>
  [control.min, control.max, control.step].every(finite) ? `[${control.min}, ${control.max}]，步距 ${control.step}` : "控件数值非法";

export function tuningSearchTicks({ control, search }: TuningParameterSpec): [first: number, last: number] {
  return [Math.ceil((search.min - control.min) / control.step - 1e-9), Math.floor((search.max - control.min) / control.step + 1e-9)];
}

function validateControl(spec: TuningParameterSpec): string | null {
  const { control: c, search: s } = spec;
  if (!finite(c.min) || !finite(c.max) || !finite(c.step) || c.step <= 0 || c.max <= c.min) return "控件必须有有限 min/max 与正的 step";
  if (!finite(s.min) || !finite(s.max) || s.max < s.min || s.min < c.min || s.max > c.max) return "搜索域必须位于控件范围内";
  const [first, last] = tuningSearchTicks(spec);
  if (!Number.isSafeInteger(last) || first > last) return "搜索域没有控件可表达的参数";
  return null;
}

/** 量化前先拒绝越界/非有限原值；量化后再检查，不允许舍入越过搜索边界。 */
export function quantizeTuningValue(raw: unknown, spec: TuningParameterSpec, withinSearch = true): TuningResult<number> {
  const specError = validateControl(spec);
  if (specError) return { ok: false, error: specError };
  if (!finite(raw)) return { ok: false, error: "参数必须是有限数" };
  const { control: c, search: s } = spec;
  if (withinSearch && (raw < s.min - 1e-9 || raw > s.max + 1e-9)) return { ok: false, error: `参数 ${raw} 超出搜索域 [${s.min}, ${s.max}]` };
  if (raw < c.min - 1e-9 || raw > c.max + 1e-9) return { ok: false, error: `参数 ${raw} 超出控件范围 [${c.min}, ${c.max}]` };
  const snapped = c.min + Math.round((raw - c.min) / c.step) * c.step;
  const value = Number(snapped.toFixed(6));
  if (!finite(value) || value < c.min - 1e-9 || value > c.max + 1e-9) return { ok: false, error: `参数量化后 ${value} 超出控件范围 [${c.min}, ${c.max}]` };
  if (withinSearch && (value < s.min - 1e-9 || value > s.max + 1e-9)) return { ok: false, error: `参数量化后 ${value} 越过搜索域 [${s.min}, ${s.max}]` };
  return { ok: true, value };
}

function effectiveValues(task: TuningTask, proposed: TuningProposal, withinSearch: boolean): TuningResult<TuningValues> {
  const keys = tuningKeys(task.estimator);
  if (!sameKeys(proposed, keys)) return { ok: false, error: `候选必须且只能包含 ${keys.join(" / ")}` };
  const effective: TuningProposal = {};
  for (const key of keys) {
    const result = quantizeTuningValue(proposed[key], task.parameters[key]!, withinSearch);
    if (!result.ok) return { ok: false, error: `${key}：${result.error}` };
    effective[key] = result.value;
  }
  return { ok: true, value: effective as TuningValues };
}

export function effectiveTuningValues(task: TuningTask, proposed: TuningProposal): TuningResult<TuningValues> {
  return effectiveValues(task, proposed, true);
}

/** 基线不参与候选预算/搜索边界，但仍必须能被当前控件原样读回。 */
export function effectiveBaselineValues(task: TuningTask): TuningResult<TuningValues> {
  const effective = effectiveValues(task, task.baseConfig.estimators[task.estimator].params, false);
  return effective.ok && isBaselineCandidate(task, effective.value)
    ? effective : { ok: false, error: "实际基线必须能由冻结的控件步距原样读回" };
}

export function applyTuningValues(config: ExperimentConfig, values: TuningValues, estimator: TuningEstimator = "mahony"): ExperimentConfig {
  const keys = tuningKeys(estimator);
  if (!keys || !sameKeys(values, keys)) throw new Error(`参数形状不符合 ${estimator}`);
  const out = structuredClone(config);
  for (const key of keys) {
    const value = values[key];
    if (!finite(value)) throw new Error(`${key} 必须是有限数`);
    out.estimators[estimator].params[key] = value;
  }
  return out;
}

/** 调用方先应用参数以保留错误顺序；这里只比对配置，不判定选参/留出或日志证据。 */
export function tuningRunConfigMatches(expected: ExperimentConfig, source: TuningSource,
  record: { seed: number; scenario: string; run: { config: ExperimentConfig } }): boolean {
  // runner 在替换工况后会再次规范化，运动学工况的闭环必为关闭。
  const config = source === "simulation" ? canonicalizeExperimentConfig({ ...expected, seed: record.seed, scenario: record.scenario }) : expected;
  return experimentConfigProblems(record.run.config).length === 0 &&
    JSON.stringify(canonicalizeExperimentConfig(record.run.config)) === JSON.stringify(config);
}

export function isBaselineCandidate(task: TuningTask, values: TuningValues): boolean {
  const keys = tuningKeys(task.estimator);
  return sameKeys(values, keys) && keys.every(key => Object.is(values[key], task.baseConfig.estimators[task.estimator].params[key]));
}

/** 零噪声 + 固定初态时，换种子不产生不同输入，不能包装成独立留出数据。 */
export function simulationSeedDependent(config: ExperimentConfig): boolean {
  const p = config.imu;
  // 只有真正消耗高斯随机流的参数（及随机初态）会让不同 seed 产生不同输入；
  // 振动、硬铁、量化、延迟等都是确定性模型，换 seed 不会改变同一段数据。
  return config.initialAttitude.kind === "random" ||
    [p.gyroNoiseDps, p.gyroWalkDps, p.accelNoise, p.magNoise].some(value => (value ?? 0) !== 0);
}

export function candidateKey(values: TuningValues): string {
  return values.gyroNoiseDps !== undefined ? `kalman/${values.gyroNoiseDps}/${values.obsNoise}`
    : values.alpha !== undefined ? `alpha/${values.alpha}` : values.beta !== undefined ? `beta/${values.beta}` : `${values.kp}/${values.ki}`;
}

/** 一次 splitmix32 种子表再切分；旧算法保留原 3+2，Kalman 使用 3+8。 */
export function tuningSeedGroups(baseSeed: number, estimator?: TuningEstimator): { searchSeeds: number[]; holdoutSeeds: number[] } {
  const out: number[] = [];
  let x = baseSeed >>> 0;
  const count = estimator === "kalman" ? KALMAN_TUNING_POLICY.searchSeedCount + KALMAN_TUNING_POLICY.holdoutSeedCount : 5;
  for (let i = 0; i < count; i++) {
    x = (x + 0x9e3779b9) >>> 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
    out.push((z ^ (z >>> 15)) >>> 0);
  }
  return { searchSeeds: out.slice(0, 3), holdoutSeeds: out.slice(3) };
}

/** 固定 4×3 控件网格；来源不能仅由调用方的 origin 标签决定。 */
export function kalmanGridProposals(task: KalmanTuningTask): KalmanValues[] {
  const axes = (["gyroNoiseDps", "obsNoise"] as const).map(key => {
    const spec = task.parameters[key], { min, step } = spec.control;
    const [first, last] = tuningSearchTicks(spec);
    const count = KALMAN_TUNING_POLICY.grid[key];
    return Array.from({ length: count }, (_, i) => {
      const raw = Math.exp(Math.log(spec.search.min) + (Math.log(spec.search.max) - Math.log(spec.search.min)) * i / (count - 1));
      const tick = Math.max(first, Math.min(last, Math.round((raw - min) / step)));
      return Number((min + tick * step).toFixed(6));
    });
  });
  return axes[0].flatMap(gyroNoiseDps => axes[1].map(obsNoise => ({ gyroNoiseDps, obsNoise })));
}

/** 所有候选共用这条拒绝→量化→去重→预算路径；基线不占新候选名额。 */
export function acceptCandidate(
  task: TuningTask,
  proposed: TuningProposal,
  origin: TuningOrigin,
  seen: ReadonlySet<string>,
): TuningResult<EffectiveCandidate | null> {
  if (!["grid", "refine", "user", "ai"].includes(origin)) return { ok: false, error: "候选来源非法" };
  if (task.estimator === "kalman" && origin !== "grid") {
    if (task.policy.id !== KALMAN_AI_TUNING_POLICY.id) return { ok: false, error: "Kalman 两噪声仅支持本地固定网格，不接受 AI 或自定义候选" };
    if (origin !== "ai") return { ok: false, error: "Kalman v2 仅接受固定网格或有限 AI 候选，不接受 user/refine" };
  }
  const effective = effectiveTuningValues(task, proposed);
  if (!effective.ok) return effective;
  if (task.estimator === "kalman" && origin === "grid" &&
      !kalmanGridProposals(task).some(values => candidateKey(values) === candidateKey(effective.value))) {
    return { ok: false, error: "Kalman grid 候选必须来自冻结的 4×3 网格" };
  }
  if (isBaselineCandidate(task, effective.value) || seen.has(candidateKey(effective.value))) return { ok: true, value: null };
  if (seen.size >= task.budget.maxCandidates) return { ok: false, error: `有效候选已达到预算 ${task.budget.maxCandidates}` };
  return { ok: true, value: { proposed: { ...proposed } as TuningValues, effective: effective.value, origin } };
}

function datasetRefProblems(raw: unknown, role: TuningDatasetRef["role"]): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [`${role} 日志引用缺失`];
  const ref = raw as Partial<TuningDatasetRef>;
  const problems: string[] = [];
  if (ref.role !== role) problems.push(`${role} 日志角色不符`);
  if (typeof ref.id !== "string" || !ref.id || ref.id.length > 128) problems.push(`${role} 日志 id 非法`);
  if (typeof ref.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256)) problems.push(`${role} 日志 SHA-256 非法`);
  if (!Number.isSafeInteger(ref.frameCount) || (ref.frameCount ?? 0) < 20) problems.push(`${role} 日志至少需要 20 帧`);
  if (!finite(ref.durationSec) || ref.durationSec <= 0) problems.push(`${role} 日志时长必须是正有限数`);
  if (ref.reference !== "external" && ref.reference !== "none") problems.push(`${role} 日志参考类型非法`);
  if (ref.imuCalibrated !== null && typeof ref.imuCalibrated !== "boolean") problems.push(`${role} 日志校准语义非法`);
  return problems;
}

const fixedPolicyMatches = (raw: unknown, expected: unknown): boolean =>
  expected !== null && typeof expected === "object"
    ? sameKeys(raw, Object.keys(expected)) && Object.entries(expected).every(([key, value]) =>
        fixedPolicyMatches((raw as Record<string, unknown>)[key], value))
    : raw === expected;

function tuningTaskProblems(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["任务必须是普通对象"];
  const task = raw as Partial<TuningTask>;
  const problems: string[] = [];
  const keys = task.estimator === "mahony" || task.estimator === "madg" || task.estimator === "comp" || task.estimator === "kalman" ? tuningKeys(task.estimator) : null;
  if (task.schema !== TUNING_SCHEMA || !keys ||
      (task.source !== "simulation" && task.source !== "recorded-imu") ||
      !["physical", "static", "diagnostic"].includes(task.evaluation ?? "")) {
    problems.push("只支持 schema=1 的 Mahony / Madgwick / 互补滤波 / Kalman 调参任务");
  }
  if (task.estimator === "kalman") {
    const p = task.policy?.id === KALMAN_AI_TUNING_POLICY.id ? KALMAN_AI_TUNING_POLICY : KALMAN_TUNING_POLICY;
    if (!fixedPolicyMatches(task.policy, p)) problems.push("Kalman policy 必须为固定的 kalman-two-noise/v1 或 kalman-two-noise/v2");
    const c = task.baseConfig;
    if (!c?.estimators?.kalman?.enabled) problems.push("请先启用 ESKF，再运行调参");
    if (task.source === "simulation") {
      if (c?.durationSec !== p.durationSec) problems.push("Kalman 调参窗口必须为 20 s");
      if (c?.steadyFromSec != null && (!finite(c.steadyFromSec) || c.steadyFromSec < 0 || c.steadyFromSec >= p.durationSec)) problems.push("Kalman 稳态窗口起点必须位于 [0,20) s");
      if (task.simulation?.searchSeeds?.length !== p.searchSeedCount || task.simulation?.holdoutSeeds?.length !== p.holdoutSeedCount) problems.push("Kalman 必须使用 3 个选参种子和 8 个留出种子");
    } else if (c?.steadyFromSec != null && (!finite(c.steadyFromSec) || c.steadyFromSec < 0 ||
        [task.datasets?.search, task.datasets?.holdout].some(ref => ref && c.steadyFromSec! >= ref.durationSec))) {
      problems.push("Kalman 稳态窗口起点必须位于各日志时长内");
    }
    if (task.minImprovementDeg !== p.improvement.absoluteDeg || task.maxErrorDeg !== undefined) problems.push("Kalman 改善/峰值阈值由固定 policy 决定：minImprovementDeg=0.02，省略 maxErrorDeg");
    if (p.id === KALMAN_TUNING_POLICY.id && task.budget?.maxCandidates !== p.maxCandidates) problems.push("Kalman 固定网格预算必须为 12");
  }
  const configProblems = task.baseConfig ? experimentConfigProblems(task.baseConfig) : [{ path: "baseConfig", message: "缺失" }];
  for (const problem of configProblems) problems.push(`${problem.path}：${problem.message}`);
  if (keys) {
    if (!sameKeys(task.parameters, keys)) problems.push(`parameters 必须且只能包含 ${keys.join(" / ")}`);
    else for (const key of keys) {
      const spec = task.parameters?.[key];
      if (!spec || !sameKeys(spec, ["control", "search"]) ||
          !sameKeys(spec.control, ["min", "max", "step"]) ||
          !sameKeys(spec.search, ["min", "max"])) {
        problems.push(`${key} 的参数定义不完整`);
        continue;
      }
      const error = validateControl(spec);
      if (error) problems.push(`${key}：${error}（${rangeText(spec.control)}）`);
      else if (key === "beta" && (spec.control.min < 0.01 || spec.control.max > 1)) problems.push("beta 控件范围必须位于 [0.01, 1]");
      else if (key === "alpha" && (spec.control.min < 0.05 || spec.control.max > 5)) problems.push("alpha 控件范围必须位于 [0.05, 5]");
      else if (task.estimator === "kalman") {
        const range = KALMAN_TUNING_POLICY.ranges[key as keyof typeof KALMAN_TUNING_POLICY.ranges];
        if (spec.control.min < range.min || spec.control.max > range.max || !fixedPolicyMatches(spec.search, range)) problems.push(`${key} 必须使用固定搜索域 [${range.min}, ${range.max}]`);
      }
    }
  }
  const validSeeds = (values: unknown): values is number[] => Array.isArray(values) && values.length > 0 && values.length <= 32 &&
    new Set(values).size === values.length && values.every(seed => Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  if (task.source === "simulation") {
    const sim = task.simulation;
    if (task.evaluation !== "physical") problems.push("仿真来源只支持物理误差评价");
    if (task.datasets !== undefined) problems.push("仿真任务不能携带真实日志引用");
    if (!sim || typeof sim !== "object" || !sameKeys(sim, ["scenarios", "searchSeeds", "holdoutSeeds"])) {
      problems.push("simulation 必须包含工况、选参种子和留出种子");
    } else {
      if (!Array.isArray(sim.scenarios) || sim.scenarios.length === 0 || new Set(sim.scenarios).size !== sim.scenarios.length ||
          !sim.scenarios.every(id => typeof id === "string" && Object.prototype.hasOwnProperty.call(scenarios, id))) problems.push("工况必须是已知且不重复的仿真场景");
      else if (task.baseConfig && !configProblems.length) {
        const c = task.baseConfig, feedback = c.feedbackSource ?? DEFAULT_FEEDBACK_SOURCE;
        // SolveLoop 根据所有融合算法的最大误差共同粗对准，其他融合算法也可能间接受待调参数影响。
        const coupled = feedback === task.estimator || (feedback !== "truth" && feedback !== "pure" && c.autoCoarseAlign !== false);
        if (coupled && effectiveClosedLoop(c.scenario, c.closedLoop) && sim.scenarios.some(id => effectiveClosedLoop(id, true))) {
          problems.push("估计器闭环会让待调参数直接或经粗对准改变轨迹，无法保证基线与候选的 IMU 输入相同。请关闭闭环或改用真值反馈后重新对照。");
        }
      }
      if (!validSeeds(sim.searchSeeds)) problems.push("选参种子必须是 1–32 个不重复的 uint32");
      if (!validSeeds(sim.holdoutSeeds)) problems.push("留出种子必须是 1–32 个不重复的 uint32");
      if (validSeeds(sim.searchSeeds) && validSeeds(sim.holdoutSeeds) && sim.holdoutSeeds.some(seed => sim.searchSeeds.includes(seed))) {
        problems.push("选参种子与留出种子必须互斥");
      }
    }
  } else if (task.source === "recorded-imu") {
    if (task.simulation !== undefined) problems.push("真实日志任务不能携带仿真种子");
    const datasets = task.datasets;
    if (!datasets || typeof datasets !== "object" || !sameKeys(datasets, datasets.holdout ? ["search", "holdout"] : ["search"])) {
      problems.push("真实日志任务必须包含 search 日志引用，holdout 可选");
    } else {
      const searchProblems = datasetRefProblems(datasets.search, "search");
      problems.push(...searchProblems);
      if (datasets.holdout !== undefined) problems.push(...datasetRefProblems(datasets.holdout, "holdout"));
      if (datasets.search?.sha256 && datasets.holdout?.sha256 === datasets.search.sha256) problems.push("选参与留出不能引用同一份日志");
      if (task.evaluation === "physical" && datasets.search?.reference !== "external") problems.push("物理评价缺少独立外部参考");
      if (task.evaluation === "physical" && datasets.holdout && datasets.holdout.reference !== "external") problems.push("物理留出日志缺少独立外部参考");
      if (datasets.holdout && task.holdoutIndependent !== true) problems.push("留出日志必须由用户确认来自独立采集批次");
    }
    if (task.evaluation === "physical" && task.truthConfirmed !== true) problems.push("实录物理评价必须确认独立参考、坐标与时钟已对齐");
    if (task.evaluation === "static" && task.staticConfirmed !== true) problems.push("静止约束模式必须显式确认整段设备静止");
  }
  if (task.truthConfirmed !== undefined && task.truthConfirmed !== true) problems.push("truthConfirmed 只能为 true 或省略");
  if (task.deferHoldout !== undefined && task.deferHoldout !== true) problems.push("deferHoldout 只能为 true 或省略");
  const limit = task.estimator === "kalman" ? (task.policy?.id === KALMAN_AI_TUNING_POLICY.id ? 20 : 12)
    : task.estimator === "comp" || task.estimator === "madg" ? 20 : 64;
  if (!task.budget || !sameKeys(task.budget, ["maxCandidates"]) ||
      !Number.isSafeInteger(task.budget.maxCandidates) || task.budget.maxCandidates < 1 || task.budget.maxCandidates > limit) {
    problems.push(`maxCandidates 必须是 1–${limit} 的整数`);
  }
  if (!finite(task.minImprovementDeg) || task.minImprovementDeg < 0 || task.minImprovementDeg > 180) problems.push("最小改善量必须是 [0,180] 的有限角度");
  if (task.maxErrorDeg !== undefined && (!finite(task.maxErrorDeg) || task.maxErrorDeg < 0 || task.maxErrorDeg > 180)) problems.push("最大误差阈值必须是 [0,180] 的有限角度");
  return problems;
}

export function mahonyTuningTaskProblems(raw: unknown): string[] {
  return raw && typeof raw === "object" && (raw as Partial<TuningTask>).estimator !== "mahony"
    ? ["只支持 schema=1 的 Mahony 仿真或真实日志调参任务"] : tuningTaskProblems(raw);
}

export function parseTuningTask(raw: unknown): TuningResult<TuningTask> {
  const problems = tuningTaskProblems(raw);
  if (problems.length) return { ok: false, error: problems.join("；") };
  const input = raw as TuningTask;
  const copyRef = (ref: TuningDatasetRef, role: TuningDatasetRef["role"]): TuningDatasetRef => ({
    id: ref.id, sha256: ref.sha256, role, frameCount: ref.frameCount, durationSec: ref.durationSec,
    reference: ref.reference, imuCalibrated: ref.imuCalibrated,
  });
  const copySpec = ({ control, search }: TuningParameterSpec): TuningParameterSpec => ({ control: { ...control }, search: { ...search } });
  const common: TuningTaskBase = {
    schema: TUNING_SCHEMA,
    source: input.source,
    evaluation: input.evaluation,
    minImprovementDeg: input.minImprovementDeg,
    ...(input.maxErrorDeg !== undefined ? { maxErrorDeg: input.maxErrorDeg } : {}),
    baseConfig: canonicalizeExperimentConfig(input.baseConfig),
    budget: { ...input.budget },
    ...(input.deferHoldout ? { deferHoldout: true as const } : {}),
    ...(input.source === "simulation"
      ? { simulation: { scenarios: [...input.simulation!.scenarios], searchSeeds: [...input.simulation!.searchSeeds], holdoutSeeds: [...input.simulation!.holdoutSeeds] } }
      : {
          datasets: {
            search: copyRef(input.datasets!.search, "search"),
            ...(input.datasets!.holdout ? { holdout: copyRef(input.datasets!.holdout, "holdout") } : {}),
          },
          ...(input.evaluation === "static" ? { staticConfirmed: true as const } : {}),
          ...(input.holdoutIndependent === true ? { holdoutIndependent: true as const } : {}),
          ...(input.truthConfirmed === true ? { truthConfirmed: true as const } : {}),
        }),
  };
  const task = {
    ...common, estimator: input.estimator,
    parameters: Object.fromEntries(tuningKeys(input.estimator).map(key => [key, copySpec(input.parameters[key]!)])),
    ...(input.estimator === "kalman" ? {
      policy: structuredClone(input.policy.id === KALMAN_AI_TUNING_POLICY.id ? KALMAN_AI_TUNING_POLICY : KALMAN_TUNING_POLICY),
    } : {}),
  } as unknown as TuningTask;
  const effective = effectiveBaselineValues(task);
  return effective.ok ? { ok: true, value: task } : effective;
}

export function parseMahonyTuningTask(raw: unknown): TuningResult<MahonyTuningTask> {
  const parsed = parseTuningTask(raw);
  if (!parsed.ok) return parsed;
  return parsed.value.estimator === "mahony" ? { ok: true, value: parsed.value }
    : { ok: false, error: "只支持 schema=1 的 Mahony 仿真或真实日志调参任务" };
}
