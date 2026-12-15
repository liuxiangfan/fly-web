/** 小型版本化学习进度存储：只保存题目、完成标记和纯文本笔记，不保存运行现场。 */
export const STUDY_PROGRESS_KEY = "quat-demo:study-progress:v1";
export interface StudyStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }
export interface StudyProgress {
  schema: "study-progress/v1";
  selectedId: string | null;
  completed: string[];
  notes: Record<string, string>;
}
const empty = (): StudyProgress => ({ schema: "study-progress/v1", selectedId: null, completed: [], notes: {} });
function storageOrDefault(storage?: StudyStorage): StudyStorage | null {
  if (storage) return storage;
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function loadStudyProgress(storage?: StudyStorage): StudyProgress {
  try { return readProgress(storageOrDefault(storage)); } catch { return empty(); }
}

function readProgress(storage: StudyStorage | null): StudyProgress {
  const raw = storage?.getItem(STUDY_PROGRESS_KEY);
  if (!raw) return empty();
  try {
    const value = JSON.parse(raw) as Partial<StudyProgress>;
    if (value.schema !== "study-progress/v1") return empty();
    const selectedId = value.selectedId === null || typeof value.selectedId === "string" ? value.selectedId : null;
    const completed = Array.isArray(value.completed)
      ? [...new Set(value.completed.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
    const notes: Record<string, string> = {};
    if (value.notes && typeof value.notes === "object" && !Array.isArray(value.notes)) {
      for (const [id, note] of Object.entries(value.notes)) if (typeof note === "string") notes[id] = note;
    }
    return { schema: "study-progress/v1", selectedId, completed, notes };
  } catch { return empty(); }
}

export function studyLocks(): LockManager | undefined {
  try {
    const locks = globalThis.navigator?.locks;
    return typeof locks?.request === "function" ? locks : undefined;
  } catch { return undefined; }
}

export async function saveStudyProgress(progress: StudyProgress, storage?: StudyStorage, noteId?: string, base = ""): Promise<boolean> {
  // 在排队前取走本次点击的内容，切题或读写失败都不能顺带提交草稿。
  const { selectedId } = progress;
  const value = noteId ? progress.notes[noteId] ?? "" : "";
  if (noteId) progress.notes[noteId] = base;
  try {
    const target = storageOrDefault(storage);
    const locks = studyLocks();
    if (!target || !locks) return false;
    // 所有题目、完成记录和选题共用一个键，必须在同一把独占锁内重读、检查并写回。
    return await locks.request(STUDY_PROGRESS_KEY, async () => {
      const latest = readProgress(target);
      progress.completed = [...new Set([...latest.completed, ...progress.completed])];
      let notes: StudyProgress["notes"];
      if (noteId) {
        progress.notes = latest.notes;
        const current = latest.notes[noteId] ?? "";
        if (current !== base && current !== value) return false;
        notes = { ...latest.notes, [noteId]: value };
      } else {
        notes = { ...progress.notes, ...latest.notes };
      }
      target.setItem(STUDY_PROGRESS_KEY, JSON.stringify({ ...progress, selectedId, notes }));
      progress.notes = notes;
      return true;
    });
  } catch { return false; }
}
