/** 调参工作台的宿主装配：只在按需打开时加载，避免把配置/读回逻辑静态塞进主包。 */
import "./tuning.css";
import { mountTuningPanel, type TuningPanelApi } from "./tuning-panel";
import { quantizeSliderValue } from "../core/archive-ui";
import type { ExperimentConfig } from "../core/experiment-config";
import { tuningKeys, type TuningEstimator, type TuningParameter, type TuningValues } from "../core/tuning-spec";

export interface TuningEntryHost {
  currentConfig(): ExperimentConfig;
  /** 写指定算法的单个增益及其控件，不派发配置事件。 */
  writeParameter(key: TuningParameter, value: number): void;
  notifyApplied(): void;
  revision(): string;
  element(id: string): HTMLElement | null;
  buildId(): string;
}

export function mountTuningEntry(host: TuningEntryHost): TuningPanelApi {
  const readControl = (key: TuningParameter) => {
    const id = key === "gyroNoiseDps" ? "kalman-proc" : key === "obsNoise" ? "kalman-obs"
      : key === "alpha" ? "comp-alpha" : key === "beta" ? "madg-beta" : `mahony-${key}`;
    const input = host.element(id) as HTMLInputElement | null;
    const number = input?.parentElement?.querySelector<HTMLInputElement>(`[data-num="${id}"]`);
    const read = (attr: "min" | "max" | "step") => Number(input?.getAttribute(attr) ?? NaN);
    return {
      spec: { min: read("min"), max: read("max"), step: read("step") },
      rangeValue: input?.valueAsNumber,
      numberValue: number?.valueAsNumber,
    };
  };
  const snapshot = () => ({
    config: host.currentConfig(),
    controls: { kp: readControl("kp"), ki: readControl("ki"), beta: readControl("beta"), alpha: readControl("alpha"),
      gyroNoiseDps: readControl("gyroNoiseDps"), obsNoise: readControl("obsNoise") },
  });
  let frozen: { revision: string; fingerprint: string; controls: ReturnType<typeof snapshot>["controls"] } | null = null;
  // 版本可捕获改了又改回的操作；快照补齐未派发控件事件的配置/步距变化。
  const stale = (live?: ReturnType<typeof snapshot>): boolean => frozen !== null &&
    (host.revision() !== frozen.revision || JSON.stringify(live ?? snapshot()) !== frozen.fingerprint);

  const apply = (estimator: TuningEstimator, values: TuningValues): { ok: boolean; error?: string } => {
    const live = snapshot();
    if (!frozen || stale(live)) return { ok: false, error: "当前配置或调参控件已变化，请重新运行" };
    const keys = tuningKeys(estimator);
    const params: Partial<Record<TuningParameter, number>> = values;
    const expected = structuredClone(live);
    for (const key of keys) {
      const { min, max, step } = live.controls[key].spec;
      const value = params[key];
      if (value === undefined || !Number.isFinite(value) || !(value >= min && value <= max && step > 0) ||
          quantizeSliderValue(value, min, max, step) !== value) {
        return { ok: false, error: `当前滑块无法原样写入 ${key}` };
      }
      expected.config.estimators[estimator].params[key] = value;
      expected.controls[key].rangeValue = expected.controls[key].numberValue = value;
    }
    for (const key of keys) host.writeParameter(key, expected.config.estimators[estimator].params[key]);
    if (JSON.stringify(snapshot()) !== JSON.stringify(expected)) {
      for (const key of keys) host.writeParameter(key, live.config.estimators[estimator].params[key]);
      return { ok: false, error: "参数或控件读回不一致，已写回原参数" };
    }
    host.notifyApplied(); // 主线程异步通知过期，等面板处理完本次成功回执。
    return { ok: true };
  };

  const panel = mountTuningPanel({
    baseConfig: () => {
      const live = snapshot();
      frozen = { revision: host.revision(), fingerprint: JSON.stringify(live), controls: live.controls };
      return structuredClone(live.config);
    },
    controls: () => {
      const { kp, ki, beta, alpha, gyroNoiseDps, obsNoise } = frozen?.controls ?? snapshot().controls;
      return { kp: kp.spec, ki: ki.spec, beta: beta.spec, alpha: alpha.spec,
        gyroNoiseDps: gyroNoiseDps.spec, obsNoise: obsNoise.spec };
    },
    buildId: host.buildId,
    apply,
    stale,
  });
  const markStale = () => { if (stale()) panel.markStale(); };
  return { ...panel, markStale, open: () => { markStale(); panel.open(); } };
}
