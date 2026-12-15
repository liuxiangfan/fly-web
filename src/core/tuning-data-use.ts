/** 已见过的数据不能再作为独立验证。这里只保存种子和日志指纹，不保存样本。 */
import { DEG } from "./quat";
import type { ReplayFrame } from "./replay";

// 与回放→全帧 CSV 一致：起点先归零，秒和读数保留六位，陀螺经 rad/s 再转回 °/s。
// 沿用 imu-us 的数组结构，已在导出精度内的原日志可直接命中旧账本。
const csvNumber = (value: number) => Number(value.toFixed(6));
export function tuningCsvFrame(f: ReplayFrame, relativeMs: number) {
  return [Math.round(csvNumber(relativeMs / 1000) * 1e6), f.gyroDps.map(v => csvNumber(v * Math.PI / 180 * DEG)),
    f.accelMs2.map(csvNumber), f.magUt.map(csvNumber), f.hasMag, f.gyroValid, f.accelValid];
}
const key = "quat-tuning-seen-v1";
const desktopError = "数据用途记录损坏或无法读写，已停止独立性判定。请检查 tuning-data-use.json 后重启桌面版。";
const storageError = "数据用途记录损坏或无法读写，已停止独立性判定。";

interface TuningDataStore {
  unseen(ids: readonly string[]): boolean | null;
  record(ids: readonly string[], requireUnseen: boolean): Promise<boolean | null>;
  available(): boolean;
}
declare global { interface Window { tuningDataStore?: TuningDataStore } }

// 普通浏览器预览沿用同源存储。Electron 缺桥或桥出错时不得降级到临时会话。
function desktopStore(): TuningDataStore | undefined {
  const store = typeof window === "undefined" ? undefined : window.tuningDataStore;
  if (!store && /\bElectron\//.test(navigator.userAgent)) throw new Error(desktopError);
  return store;
}

function validIds(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length && ids.every(id => typeof id === "string" && (
    /^seed:(0|[1-9]\d{0,9})$/.test(id) && Number(id.slice(5)) <= 0xffffffff || /^imu(?:-us)?:[0-9a-f]{64}$/.test(id)));
}

function readSeen(): Set<string> {
  const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
  if (!Array.isArray(value) || !validIds(value)) throw new Error(storageError);
  return new Set(value);
}

export function tuningDataError(): string {
  try {
    const store = desktopStore();
    if (store) return store.available() === true ? "" : desktopError;
    readSeen();
    return "";
  } catch { return storageError; }
}

export function unseenTuningData(ids: readonly string[]): boolean {
  if (!ids.length || !validIds(ids)) return false;
  try {
    const store = desktopStore();
    if (store) return store.unseen(ids) === true;
    const seen = readSeen();
    return ids.every(id => !seen.has(id));
  } catch { return false; }
}

/** 桌面宿主串行登记，浏览器预览用同源锁。登记完成后即使取消或执行失败也不退还。 */
export async function recordTuningData(ids: readonly string[], requireUnseen: boolean, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || !ids.length || !validIds(ids)) return false;
  try {
    const store = desktopStore();
    if (store) return await store.record(ids, requireUnseen) === true;
    return await navigator.locks.request(key, { signal }, () => {
      if (signal.aborted) return false;
      const seen = readSeen();
      if (requireUnseen && ids.some(id => seen.has(id))) return false;
      ids.forEach(id => seen.add(id));
      localStorage.setItem(key, JSON.stringify([...seen]));
      return true;
    });
  } catch { return false; }
}
