/** 已见过的数据不能再作为独立验证。这里只保存种子和日志指纹，不保存样本。 */
const key = "quat-tuning-seen-v1";

export function unseenTuningData(ids: readonly string[]): boolean {
  try {
    const seen = readSeen();
    return ids.length > 0 && ids.every(id => !seen.has(id));
  } catch { return false; }
}

function readSeen(): Set<string> {
  const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
  if (!Array.isArray(value) || value.some(id => typeof id !== "string")) throw new Error("数据用途记录不可读取");
  return new Set(value);
}

/** 同源标签页串行登记；验证在开跑前即消耗该批数据，包括取消或执行失败。 */
export async function recordTuningData(ids: readonly string[], requireUnseen: boolean, signal: AbortSignal): Promise<boolean> {
  try {
    return await navigator.locks.request(key, { signal }, () => {
      if (signal.aborted || !ids.length) return false;
      const seen = readSeen();
      if (requireUnseen && ids.some(id => seen.has(id))) return false;
      ids.forEach(id => seen.add(id));
      localStorage.setItem(key, JSON.stringify([...seen]));
      return true;
    });
  } catch { return false; }
}
