import { parseArchive, type ArchiveRunInfo, type ExperimentArchive } from "./experiment-archive";
import type { ExperimentConfig } from "./experiment-config";
import { ErrorTracker } from "./stats";
import { loadRunner } from "../ui/runner-loader";

/** 只保存当轮档案和个人结论。外部日志只记来源，绝不以模拟替代。 */
export interface HistoryRecord {
  archive: ExperimentArchive;
  build: string;
  note: string;
  log: string;
  ab?: boolean;
  abAligned?: boolean;
  replay?: string;
  steps?: Record<string, number>;
}

export function parseHistory(json: string | null): HistoryRecord[] {
  if (json === null) return [];
  const records: unknown = JSON.parse(json);
  const bad = new Error("实验记录损坏，未覆盖原数据");
  if (!Array.isArray(records)) throw bad;
  return records.map(item => {
    const parsed = parseArchive(item?.archive);
    if (!parsed.ok || !parsed.run || ![item.build, item.note, item.log].every(v => typeof v === "string")) throw bad;
    const { ab, abAligned, replay, steps } = item;
    if (ab !== undefined && typeof ab !== "boolean" ||
        abAligned !== undefined && typeof abAligned !== "boolean" ||
        replay !== undefined && !["", "已校准", "按当前校准", "旁路校准", "中途切换校准"].includes(replay) ||
        steps !== undefined && (!steps || typeof steps !== "object" || Array.isArray(steps) ||
          !Object.values(steps).every(v => typeof v === "number" && Number.isFinite(v) && v > 0))) throw bad;
    return { build: item.build, note: item.note, log: item.log, ab, abAligned, replay, steps,
      archive: { ...item.archive, config: parsed.config, run: parsed.run } };
  });
}

export function compareSettings(a: ExperimentConfig, b: ExperimentConfig): string[][] {
  const rows: string[][] = [];
  function compare(path: string, x: unknown, y: unknown): void {
    if (x === y) return;
    if (x && y && typeof x === "object" && typeof y === "object") {
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
        compare(path ? `${path}.${key}` : key, (x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key]);
      }
    } else rows.push([path, JSON.stringify(x) ?? "—", JSON.stringify(y) ?? "—"]);
  }
  compare("", a, b);
  return rows;
}

export async function rerunMetrics(config: ExperimentConfig, cancelled: () => boolean): Promise<ArchiveRunInfo["metrics"]> {
  const trackers = new Map<string, ErrorTracker>();
  const runner = await loadRunner();
  await runner.runExperimentAsync(config, {
    shouldCancel: cancelled,
    onChartSample(t, id, error) {
      if (!trackers.has(id)) trackers.set(id, new ErrorTracker());
      trackers.get(id)!.add(error, t);
    },
  });
  if (cancelled()) throw new Error("重跑已取消");
  return Array.from(trackers, ([id, tracker]) => {
    const { n, mean, rmse, max, convergedAt } = tracker.summary();
    return { id, n, mean, rmse, max, convergedAt };
  });
}
