import {
  IMU_EXPORT_COLUMNS,
  serializeAttitudeCsv,
  rawReferenceColumns,
  serializeRawImuCsv,
  type LogRow,
  type RawRow,
} from "../core/csv-export";
import type { ReferenceKind } from "../core/data-source";
import type { ImuParams, ImuSample } from "../core/imu";

export interface ExportDialogDeps {
  logRows(): readonly LogRow[];
  rawRecord(): { rows: readonly RawRow[]; sourceCalibrated: boolean; dropped: number; saved: boolean; reference: ReferenceKind };
  pendingRaw(): { rows: readonly RawRow[]; sourceCalibrated: boolean; dropped: number; reference: ReferenceKind }[];
  logDropped(): number;
  state(): { simTime: number; real: boolean; lastImu: ImuSample | null };
  estimatorIds(): readonly string[];
  comp(): { alpha: number };
  mahony(): { kp: number; ki: number };
  madg(): { beta: number };
  kalman(): { gyroNoiseDps: number; obsNoise: number };
  imuParams(): ImuParams;
  solveState(): { hz: number };
  insState(): { on: boolean; scale: string };
  scenarioSelect(): HTMLSelectElement;
  experimentConfig(): { seed: number };
  dataSourceLabel(): string;
  currentReferenceKind(): ReferenceKind;
  toast(text: string, color?: string): void;
  downloadExport(contents: string, type: string, name: string, extension: string): void;
}

let deps: ExportDialogDeps;
let listenersBound = false;
let exportIncludeQuat = false;
/** 是否附加原始 IMU 九列（勾上后这份文件可直接用「导入 IMU 日志回放」喂回装置） */
let exportIncludeImu = false;

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

function segment(rows: readonly { t: number }[], dropped: number): string {
  const range = rows.length ? `，${rows[0].t.toFixed(3)}–${rows[rows.length - 1].t.toFixed(3)} s` : "";
  return `采集 ${rows.length + dropped}，保留 ${rows.length}，丢弃 ${dropped}${range}`;
}

// 换段会换数组，滚动裁剪后保留数可能相同。只记下载时的窗口，不额外持有整段数据。
const rawDownloads = new WeakMap<readonly RawRow[], { count: number; dropped: number }>();

function offerRawConfirmation(meta: HTMLElement, dlg: HTMLDialogElement): void {
  const record = deps.rawRecord();
  const snapshot = rawDownloads.get(record.rows);
  if (!snapshot || record.saved) return;
  const group = document.createElement("span");
  group.className = "dlg-opts";
  meta.append(group);
  const matches = (current: typeof record) => rawDownloads.get(current.rows) === snapshot &&
    current.rows.length === snapshot.count && current.dropped === snapshot.dropped;
  const changed = "下载后全帧记录已变化。请暂停采集，重新导出全帧源 IMU。";
  if (!matches(record)) {
    group.textContent = changed;
    return;
  }
  const check = document.createElement("input");
  check.type = "checkbox";
  check.id = "export-raw-check";
  const label = document.createElement("label");
  label.className = "dlg-extra";
  label.append(check, `我已核对当前段的全帧 CSV（${segment(record.rows, record.dropped)}）`);
  const save = document.createElement("button");
  save.type = "button";
  save.id = "export-raw-saved";
  save.className = "btn";
  save.textContent = "确认当前段已保存";
  save.disabled = true;
  check.onchange = () => { save.disabled = !check.checked; };
  save.onclick = () => {
    if (!check.checked) return;
    // 弹窗打开期间仍可采集。确认只对下载时的同一段、同一窗口生效。
    const current = deps.rawRecord();
    if (!matches(current)) {
      group.textContent = changed;
      return;
    }
    current.saved = true;
    rawDownloads.delete(current.rows);
    dlg.close();
    deps.toast(`已确认当前段 ${snapshot.count} 帧全帧源 IMU 已保存`);
  };
  group.append(label, save);
}

function openExportDialog(): void {
  const dlg = document.getElementById("export-dialog") as HTMLDialogElement | null;
  if (!dlg) return;
  const logRows = deps.logRows();
  const rawRecord = deps.rawRecord();
  const pending = deps.pendingRaw();
  const list = document.getElementById("export-pending");
  if (list) {
    list.replaceChildren();
    for (const record of pending) {
      const button = document.createElement("button");
      button.className = "btn";
      button.textContent = `导出前一轮全帧 · ${segment(record.rows, record.dropped)}`;
      button.onclick = () => {
        const csv = serializeRawImuCsv(record.rows, [`# imu=${record.sourceCalibrated ? "calibrated" : "raw"}`, `# dropped=${record.dropped}`], record.reference);
        deps.downloadExport(csv, "text/csv;charset=utf-8", "previous-imu", "csv");
        button.textContent = "确认已保存，移除该段缓存";
        button.onclick = () => { pending.splice(pending.indexOf(record), 1); button.remove(); };
      };
      list.append(button);
    }
  }
  if (!pending.length && logRows.length === 0 && rawRecord.rows.length === 0) {
    deps.toast("还没有记录到数据——等一两秒再导出", "#fbbf24");
    return;
  }
  const meta = document.getElementById("export-meta");
  if (meta) {
    const ref = deps.currentReferenceKind();
    const baseline = ref === "groundTruth" ? `模拟真值，剧本 ${deps.scenarioSelect().selectedOptions[0]?.textContent ?? "—"}`
      : ref === "external" ? "外部参考" : "Mahony";
    meta.textContent =
      `曲线（25 Hz）${segment(logRows, deps.logDropped())} · ` +
      `数据源：${deps.dataSourceLabel()}（基准 = ${baseline}）`;
    offerRawConfirmation(meta, dlg);
  }
  // 单选组必须**恰好**选中一个：旧写法 `(value === "quat") === exportIncludeQuat`
  // 在 exportIncludeQuat=false 时会把 "angles" 与 "raw" 同时选中（浏览器取最后一个 → 默认档变成全帧导出）。
  const scopeWanted = exportIncludeQuat ? "quat" : "angles";
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="export-scope"]')) {
    r.checked = r.value === scopeWanted;
  }
  ($("export-imu") as HTMLInputElement).checked = exportIncludeImu;
  updateExportCount();
  dlg.showModal();
}

/** 已校准日志的源快照禁止二次校准。一份表头无法表示混合的源读数。 */
function imuSemantics(rows: readonly LogRow[], consumed: boolean): "raw" | "calibrated" | null {
  if (consumed) return "calibrated";
  const calibrated = rows[0]?.sourceCalibrated;
  if (rows.some(row => row.sourceCalibrated !== calibrated)) return null;
  return calibrated ? "calibrated" : "raw";
}

function exportCsv(quatOn: boolean, imuOn: boolean, imuCalibratedCols = false): void {
  const logRows = deps.logRows();
  const semantics = imuSemantics(logRows, imuCalibratedCols);
  if (imuOn && !semantics) {
    deps.toast("这批记录混了「原始」与「已校准」两种源读数——表头只能标一种语义，请分段导出", "#f85149");
    return;
  }
  const refKind = deps.currentReferenceKind();
  const reference = refKind === "groundTruth" ? "ground truth (simulation)"
    : refKind === "external" ? "external reference" : "Mahony (algorithm comparison only)";
  const state = deps.state();
  const comp = deps.comp();
  const mahony = deps.mahony();
  const madg = deps.madg();
  const kalman = deps.kalman();
  const meta = [
    `# quaternion-attitude-demo export`,
    state.real ? `# mode=external source=${deps.dataSourceLabel()}` : `# mode=simulation scenario=${deps.scenarioSelect().value}`,
    `# algorithm_params=${JSON.stringify({
      compAlpha: comp.alpha,
      mahonyKp: mahony.kp,
      mahonyKi: mahony.ki,
      madgwickBeta: madg.beta,
      kalmanQ: kalman.gyroNoiseDps,
      kalmanR: kalman.obsNoise,
      magEnabled: ($("mag-enable") as HTMLInputElement).checked,
      magMode: $<HTMLSelectElement>("mag-mode").value,
      accelGate: ($("gate-toggle") as HTMLInputElement).checked,
      gateDeg: $<HTMLInputElement>("gate-deg").valueAsNumber,
      gateMagPct: $<HTMLInputElement>("gate-mag").valueAsNumber / 100,
      gateRecovery: ($("gate-recovery") as HTMLInputElement).checked,
      solveRateHz: deps.solveState().hz,
      insEnabled: deps.insState().on,
      insScale: deps.insState().scale,
    })}`,
    `# imu_params=${JSON.stringify(deps.imuParams())}`,
    // 三路滞后（各通道采样时刻与当前时刻之差）：有带宽/降采样/延迟时才存在
    ...(state.lastImu?.times
      ? [`# sensor_lag_ms=gyro:${((state.simTime - state.lastImu.times.gyro) * 1000).toFixed(2)},accel:${((state.simTime - state.lastImu.times.accel) * 1000).toFixed(2)},mag:${((state.simTime - state.lastImu.times.mag) * 1000).toFixed(2)}`]
      : []),
    ...(imuOn ? [
      `# imu=${semantics}`,
      `# imu_note=${imuCalibratedCols ? "消费" : "源"}快照，不随后续改标定变化`,
    ] : []),
    `# note: reference = ${reference}`,
  ];
  const csv = serializeAttitudeCsv(logRows, deps.estimatorIds(), refKind, quatOn, imuOn, imuCalibratedCols, meta);
  deps.downloadExport(csv, "text/csv;charset=utf-8", "log", "csv");
  deps.toast(`已导出 ${logRows.length} 行 CSV${imuOn ? `（IMU 列=${imuCalibratedCols ? "消费" : semantics}）` : ""}`);
}

/**
 * 全帧源 IMU 导出：按数据源真实帧率写 t + 九轴；列名与回放识别规则一致，
 * 因此这份文件可以直接用「导入 IMU 日志回放」喂回装置（与 25 Hz 记录导出的闭环互补）。
 *
 * 「源」而不是「原始」：记录点在校准链之前，所以模拟/串口来源写出的确实是原始读数；
 * 但**回放一份声明了 `# imu=calibrated` 的日志**时，记录下来的本来就是校准后读数。
 * 早期版本无条件写 `# imu=raw`，于是这种文件被再导入时会被**二次校准**（复核实测：
 * 实际消费的磁值 25 → 20 → 20，多轮往返持续走偏）。
 */
function exportRawCsv(): void {
  const rawRecord = deps.rawRecord();
  if (rawRecord.rows.length === 0) {
    deps.toast("全帧记录为空——先在 IMU 面板勾选「记录全帧源 IMU」，让它跑一会儿再导出", "#fbbf24");
    return;
  }
  // 记录期间换过来源也不会混语义：recordRaw 在语义变化时已清空重记，这里直接读标注
  const calibrated = rawRecord.sourceCalibrated;
  const state = deps.state();
  const meta = [
    "# quaternion-attitude-demo raw IMU export",
    `# source=${deps.dataSourceLabel()} scenario=${state.real ? "external" : deps.scenarioSelect().value} seed=${deps.experimentConfig().seed}`,
    `# dropped=${rawRecord.dropped}`,
    `# rows=${rawRecord.rows.length} duration_s=${(rawRecord.rows[rawRecord.rows.length - 1].t - rawRecord.rows[0].t).toFixed(3)}`,
    // 语义标注：raw = 校准链之前的读数（回放时按需补校准）；calibrated = 已经是校准后读数（回放不得再校准）
    `# imu=${calibrated ? "calibrated" : "raw"}`,
    "# note: 列名与「导入 IMU 日志回放」的识别规则一致，导出后可直接回放",
  ];
  const { rows, dropped } = rawRecord;
  const snapshot = { count: rows.length, dropped };
  deps.downloadExport(serializeRawImuCsv(rows, meta, rawRecord.reference), "text/csv;charset=utf-8", "raw-imu", "csv");
  // 浏览器不会通知页面用户是否取消下载。已有确认的同一段重复下载也不撤销原确认。
  if (!rawRecord.saved) rawDownloads.set(rows, snapshot);
  deps.toast(`已请求下载 ${snapshot.count} 帧全帧源 IMU` +
    (rawRecord.saved ? "" : "。请核对文件后重开「导出 CSV」确认保存。"));
}

/** 导出弹窗的实时列数：让「多 24 列 / 多 9 列」这种代价在选择前就可见 */
function updateExportCount(): void {
  const el = document.getElementById("export-count");
  if (!el) return;
  const picked = document.querySelector<HTMLInputElement>('input[name="export-scope"]:checked')?.value;
  if (picked === "raw") {
    const rawRecord = deps.rawRecord();
    const ref = rawReferenceColumns(rawRecord.rows, rawRecord.reference);
    el.textContent = `将导出 ${1 + IMU_EXPORT_COLUMNS.length + ref.length} 列全帧源 IMU${ref.length ? "（含参考四元数）" : ""}，${segment(rawRecord.rows, rawRecord.dropped)}，标注 # imu=${rawRecord.sourceCalibrated ? "calibrated" : "raw"}，可直接回放`;
    return;
  }
  const quat = picked === "quat";
  const imu = ($("export-imu") as HTMLInputElement).checked;
  const calBox = $<HTMLInputElement>("export-imu-calibrated");
  if (calBox) calBox.disabled = !imu || picked === "raw";
  const cols = 24 + (quat ? 24 : 0) + (imu ? IMU_EXPORT_COLUMNS.length : 0);
  const semantics = imu && imuSemantics(deps.logRows(), calBox.checked);
  const imuKind = !imu ? "" : semantics
    ? `（${calBox.checked ? "消费" : "源"} IMU，标注 # imu=${semantics}）`
    : "（源 IMU 混有原始与已校准读数，请分段导出）";
  el.textContent = `将导出 ${cols} 列${imuKind}`;
}

function bindListeners(): void {
  document.getElementById("export-cancel")?.addEventListener("click", () => {
    (document.getElementById("export-dialog") as HTMLDialogElement | null)?.close();
  });
  document.querySelectorAll('input[name="export-scope"]').forEach((r) =>
    r.addEventListener("change", updateExportCount),
  );
  $("export-imu").addEventListener("change", updateExportCount);
  $("export-imu-calibrated").addEventListener("change", updateExportCount);

  document.getElementById("export-confirm")?.addEventListener("click", () => {
    const picked = document.querySelector<HTMLInputElement>('input[name="export-scope"]:checked');
    const scope = picked?.value ?? "angles";
    (document.getElementById("export-dialog") as HTMLDialogElement | null)?.close();
    if (scope === "raw") {
      exportRawCsv();
      return;
    }
    exportIncludeQuat = scope === "quat";
    const imuOn = ($("export-imu") as HTMLInputElement).checked;
    const imuCalCols = imuOn && ($("export-imu-calibrated") as HTMLInputElement).checked;
    exportIncludeImu = imuOn;
    exportCsv(exportIncludeQuat, imuOn, imuCalCols);
  });
}

/** 首次创建时绑定弹窗监听；重复创建复用同一会话态与监听。 */
export function createExportDialog(nextDeps: ExportDialogDeps): { open(): void } {
  deps = nextDeps;
  if (!listenersBound) {
    bindListeners();
    listenersBound = true;
  }
  return { open: openExportDialog };
}
