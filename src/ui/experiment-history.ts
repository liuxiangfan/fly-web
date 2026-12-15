import { compareSettings, parseHistory, rerunMetrics, type HistoryRecord } from "../core/experiment-history";
import { archiveUiSteps } from "../core/archive-ui";
import type { ExperimentConfig } from "../core/experiment-config";
import { buildExperimentReport } from "../core/experiment-report";

interface HistoryStore {
  read(): Promise<string | null>;
  append(record: string): Promise<string>;
}
declare global { interface Window { experimentStore?: HistoryStore } }

const key = "quat-experiments-v1";
let session = 0;
const sliders = (config: ExperimentConfig) => archiveUiSteps(config).filter(s => s.kind === "slider")
  .map(s => document.getElementById(s.id) as HTMLInputElement);

// 先换步距再交给档案事务量化。改 step 可能使浏览器自动吸附当前值，失败须一起复原。
function restoreRecord(r: HistoryRecord, apply: (config: ExperimentConfig) => string): string {
  const rollback: (() => void)[] = [];
  let committed = false;
  try {
    if (r.steps) for (const input of sliders(r.archive.config)) {
      const { step, value, id } = input;
      const next = r.steps[id];
      if (next === undefined || next === Number(step)) continue;
      if (next > (Number(input.max) - Number(input.min)) / 2) return "记录的步距超出控件范围。";
      const box = document.querySelector<HTMLInputElement>(`[data-step="${id}"]`)!;
      const previous = box.value;
      rollback.push(() => { input.step = step; input.value = value; box.value = previous; });
      input.step = box.value = String(next);
    }
    const error = apply(r.archive.config);
    committed = !error;
    return error;
  } finally { if (!committed) rollback.forEach(undo => undo()); }
}
const names: Record<string, string> = { pure: "纯积分", comp: "互补", mahony: "Mahony", madg: "Madgwick", kalman: "卡尔曼" };
const refs: Record<string, string> = { groundTruth: "模拟真值", external: "外部参考", mahony: "相对 Mahony，非真值", none: "无参考" };

export function replayLabel(calibrated: boolean | null, modes: ReadonlySet<boolean>): string {
  return calibrated ? "已校准" : modes.size > 1 ? "中途切换校准" : modes.has(true) ? "按当前校准" : modes.has(false) ? "旁路校准" : "";
}

function solveLabel(r: HistoryRecord): string {
  if (r.replay === "中途切换校准") return "回放按帧 · 中途切换校准（校准开关取最后一次解算）";
  return r.replay || r.archive.run.dataSource.includes("回放")
    ? `回放按帧 · ${r.replay || "校准未记录"}` : `${r.archive.config.solveRateHz} Hz`;
}

export function openHistory(deps: {
  snapshot(): Omit<HistoryRecord, "note">;
  restore(config: ExperimentConfig): string;
  download(data: string, type: string, name: string, extension: string): void;
}): void {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(`history-${id}`) as T;
  const dialog = get<HTMLDialogElement>("dialog");
  if (dialog.open) return;
  const save = get<HTMLButtonElement>("save"), run = get<HTMLButtonElement>("run"), restore = get<HTMLButtonElement>("restore");
  const a = get<HTMLSelectElement>("a"), b = get<HTMLSelectElement>("b"), note = get<HTMLInputElement>("note");
  const status = get("status"), table = get<HTMLTableElement>("table");
  const store = window.experimentStore;
  const current = ++session;
  const active = () => dialog.open && current === session;
  const missingBridge = !store && /\bElectron\//.test(navigator.userAgent);
  const readOnly = !store && !navigator.locks && !missingBridge;
  let records: HistoryRecord[] = [];
  let generation = 0;
  const selected = () => records[Number(a.value)];
  const message = (text: string) => { status.textContent = readOnly ? `浏览器不支持存储锁，为防覆盖，实验记录只读。${text}` : text; };
  const showError = (e: unknown) => { if (active()) message(`操作未完成，已保留原记录。${e instanceof Error ? e.message : String(e)}`); };
  get("saved").hidden = true;
  save.disabled = true;
  dialog.showModal();
  if (missingBridge || store && (!store.read || !store.append)) return message("桌面实验记录存储桥不可用，请重启桌面版。");

  function display(replay?: HistoryRecord): void {
    generation++;
    const first = selected();
    const second = replay ?? records[Number(b.value)];
    const cols = second ? [first, second] : [first];
    table.replaceChildren();
    const heading = table.createTHead().insertRow();
    for (const text of ["条件与姿态角差", "A", ...(second ? [replay ? "A 重跑" : "B"] : [])]) {
      const th = document.createElement("th"); th.textContent = text; heading.append(th);
    }
    const body = table.createTBody();
    function row(label: string, values: string[], diff = false): void {
      const tr = body.insertRow();
      if (diff) tr.className = "diff";
      for (const value of [label, ...values]) tr.insertCell().textContent = value;
    }
    const field = (label: string, read: (r: HistoryRecord) => string) => row(label, cols.map(read));
    field("笔记", r => r.note || "—");
    field("构建版本", r => r.build);
    field("工况 / 种子", r => `${r.archive.config.scenario} / ${r.archive.config.seed}`);
    field("初态 / 解算", r => `${r.archive.config.initialAttitude.kind === "random" ? "种子随机偏差" : "水平"} / ${solveLabel(r)}`);
    field("保存时 A/B", r => (r.ab === undefined ? "未记录" : r.ab ? "开启（仅保存 A）" : "关闭") + (r.abAligned ? " · 本轮曾共同粗对准" : ""));
    field("数据 / 参考", r => `${r.archive.run.dataSource} / ${refs[r.archive.run.reference]}`);
    if (cols.some(r => r.log)) field("原日志未内嵌", r => r.log ? `缺少 ${r.log}，请另行导入` : "—");
    field("本轮窗口 / 样本", r => `0–${r.archive.run.elapsedSec.toFixed(3)} s / ${r.archive.run.metrics[0]?.n ?? 0}`);
    if (second) for (const [path, x, y] of compareSettings(first.archive.config, second.archive.config)) row(path, [x, y], true);
    let same = true;
    for (const { id } of first.archive.run.metrics) {
      const values = cols.map(r => {
        const m = r.archive.run.metrics.find(item => item.id === id);
        return m?.n ? [m.mean, m.rmse, m.max].map(v => v!.toFixed(2)).join(" / ") : "无样本";
      });
      row(`${names[id] ?? id} 均值 / RMSE / 峰值 (°)`, values);
      if (values[0] !== values[1]) same = false;
    }
    get("window").scrollTop = 0;
    const abAlign = first.abAligned ?? (first.ab && first.archive.config.autoCoarseAlign !== false);
    run.disabled = !!(abAlign || first.log || first.replay) || first.archive.run.reference !== "groundTruth" || first.archive.run.elapsedSec < 0.1 || first.archive.run.elapsedSec > 86400;
    message(replay ? (same && first.archive.run.metrics[0]?.n === replay.archive.run.metrics[0]?.n ? "重跑与 A 一致（精确到 0.01°）。" : "重跑有差异。请核对版本和运行中改动的参数。")
      : abAlign && !first.abAligned ? "旧记录未注明 A/B 是否共同粗对准，无法保证一致重跑。"
      : abAlign ? "A/B 共同参与粗对准，未保存 B 组轨迹，无法一致重跑。"
      : run.disabled ? "仅支持重跑 0.1 至 86400 秒的模拟记录。外部数据需另行载入原日志。"
      : second && first.archive.run.reference !== second.archive.run.reference ? "参考不同，不能直接比较误差大小。" : "按本轮曲线采样统计。重跑使用保存时的固定参数。 ");
  }
  function populate(items: HistoryRecord[]): void {
    records = items;
    get("saved").hidden = !items.length;
    if (!items.length) return message("暂无记录。运行实验后，写下观察并保存本轮。");
    a.replaceChildren(); b.replaceChildren(new Option("不比较", "-1"));
    items.forEach((r, i) => {
      const label = `${new Date(r.archive.run.finishedAtIso).toLocaleString()} · ${r.note || r.archive.config.scenario}`;
      for (const target of [a, b]) target.add(new Option(label, String(i)));
    });
    b.value = items.length > 1 ? "1" : "-1";
    display();
  }
  a.onchange = b.onchange = () => display();
  message("正在读取实验记录…");
  const read = () => parseHistory(localStorage.getItem(key));
  void (async () => {
    const items = store ? parseHistory(await store.read()) : readOnly ? read() : await navigator.locks.request(key, read);
    if (!active()) return;
    populate(items);
    save.disabled = readOnly;
  })().catch(showError);
  save.onclick = async () => {
    if (!active() || save.disabled) return;
    save.disabled = true;
    try {
      const draft = note.value;
      const record = { ...deps.snapshot(), note: draft.trim() };
      if (!record.archive.run.metrics.some(m => m.n)) return message("本轮还没有误差样本，请先运行实验。");
      record.steps = Object.fromEntries(sliders(record.archive.config).map(input => [input.id, Number(input.step)]));
      const json = JSON.stringify(record);
      parseHistory(`[${json}]`);
      const items = store ? parseHistory(await store.append(json)) : await navigator.locks.request(key, () => {
        const items = [record, ...read()];
        localStorage.setItem(key, JSON.stringify(items));
        return items;
      });
      if (!active()) return;
      if (note.value === draft) note.value = "";
      populate(items);
    } catch (e) { showError(e); }
    finally { if (active()) save.disabled = false; }
  };
  run.onclick = async () => {
    if (!active() || run.disabled) return;
    const first = selected(), token = ++generation;
    const cancelled = () => !active() || generation !== token;
    run.disabled = true;
    message("正在从种子起点重跑 A，关闭窗口可取消。");
    try {
      const metrics = await rerunMetrics(first.archive.config, cancelled);
      if (!cancelled()) display({ ...first, build: deps.snapshot().build, note: "固定参数重跑", archive: {
        ...first.archive, run: { ...first.archive.run, metrics },
      } });
    } catch (e) { if (!cancelled()) { run.disabled = false; showError(e); } }
  };
  restore.onclick = () => {
    if (!confirm("仅恢复 A 的配置和步距并暂停，当前曲线会清空。继续吗？")) return;
    try {
      const error = restoreRecord(selected(), deps.restore);
      if (error) message(error); else dialog.close();
    } catch (e) { showError(e); }
  };
  get("export").onclick = () => {
    const r = selected();
    const report = buildExperimentReport({ archive: r.archive, build: null, fromHistory: true, events: null, comparison: null, createdAtIso: r.archive.run.finishedAtIso });
    report.notes.push(`历史构建 ${r.build}`, `笔记 ${r.note}`, solveLabel(r), ...(r.log ? [`原日志未内嵌 ${r.log}`] : []));
    if (r.abAligned) report.notes.push("本轮 A/B 曾共同粗对准，无法独立重跑 A。");
    deps.download(JSON.stringify(report, null, 2), "application/json", "history", "json");
  };
}
