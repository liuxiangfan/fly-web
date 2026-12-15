import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { navigationTarget } from "./host.mjs";

const maxBytes = 4 * 1024 * 1024;
const validId = id => typeof id === "string" && (
  /^seed:(0|[1-9]\d{0,9})$/.test(id) && Number(id.slice(5)) <= 0xffffffff || /^imu(?:-us)?:[0-9a-f]{64}$/.test(id));
function validIds(ids) {
  if (!Array.isArray(ids) || !ids.length) return false;
  const unique = new Set(ids);
  return unique.size === ids.length && [...unique].every(validId);
}

async function read(file, io) {
  let stat;
  try { stat = await io.lstat(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isFile() || stat.size > maxBytes) throw new Error("无法读取记录");
  const bytes = await io.readFile(file);
  if (bytes.length !== stat.size) throw new Error("读取时记录发生变化");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function replace(file, text, io) {
  if (typeof text !== "string" || Buffer.byteLength(text) > maxBytes) throw new Error("记录超限");
  const temporary = `${file}.${randomBytes(16).toString("hex")}.tmp`;
  try {
    await io.writeFile(temporary, text, { flag: "wx", mode: 0o600, flush: true });
    await io.rename(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST") await io.unlink(temporary).catch(() => {});
    throw error;
  }
}

/** 只向本窗口的同源主框架开放两个固定文件。单实例内，查重与替换排在同一队列中。 */
export function installStudyStore(contents, origin, userData, io = fs) {
  const history = join(userData, "experiment-history.json");
  const ledger = join(userData, "tuning-data-use.json");
  let previous = null, blocked = false, closing = false;
  let pending = Promise.resolve();
  const allowed = event => {
    const frame = event.senderFrame;
    return !closing && !contents.isDestroyed() && event.sender === contents && frame && frame === contents.mainFrame &&
      !frame.detached && frame.origin === origin && navigationTarget(frame.url, origin) === "app";
  };
  // 不把系统路径或文件错误细节带回页面。实验记录的 JSON 结构由历史面板校验。
  const queue = (event, operation, failure) => {
    if (!allowed(event)) return Promise.resolve(failure);
    pending = pending.then(operation).catch(() => failure);
    return pending;
  };
  // 页面读回并校验整份历史。点击保存只交一条，读、追加、替换不再跨两次 IPC。
  let lastRead, saving;
  contents.ipc.handle("experiment:read", event => queue(event, async () => lastRead = await read(history, io), false));
  contents.ipc.handle("experiment:append", (event, json) => {
    if (typeof json !== "string" || Buffer.byteLength(json) > maxBytes || !allowed(event)) return false;
    const save = queue(event, async () => {
      const before = await read(history, io);
      if (before !== lastRead) return false; // 文件在校验后被外部修改，须重新打开。
      const records = JSON.parse(before ?? "[]"), record = JSON.parse(json);
      if (!Array.isArray(records) || typeof record?.note !== "string") return false;
      const next = JSON.stringify([record, ...records]);
      await replace(history, next, io);
      lastRead = next;
      return next;
    }, false);
    saving = save;
    save.then(() => { if (saving === save) saving = null; });
    return save;
  });

  // 不信任页面传入的标识。每次重新核对磁盘，坏文件或本进程内回退均锁定到重启。
  async function check(ids, requireUnseen) {
    if (blocked) return null;
    try {
      const text = await read(ledger, io);
      let seen = new Set();
      if (text !== null) {
        const value = JSON.parse(text);
        if (value?.version !== 1 || Object.keys(value).length !== 2 || !validIds(value.ids)) throw new Error("用途记录损坏");
        seen = new Set(value.ids);
      }
      if (previous && [...previous].some(id => !seen.has(id))) throw new Error("用途记录不完整");
      previous = seen;
      if (ids === undefined) return true; // 仅检查文件健康状态。
      if (!validIds(ids) || ids.length > 32) return false;
      const fresh = ids.every(id => !seen.has(id));
      if (requireUnseen === undefined) return fresh;
      if (requireUnseen && !fresh) return false;
      const size = seen.size;
      ids.forEach(id => seen.add(id));
      if (size !== seen.size) await replace(ledger, JSON.stringify({ version: 1, ids: [...seen] }), io);
      return true;
    } catch {
      blocked = true;
      return null;
    }
  }
  // 面板的同步预检只在交互时调用。开跑前异步登记会在同一个事务中再次查重。
  contents.ipc.on("tuning-data:unseen", async (event, ids) => {
    event.returnValue = await queue(event, () => check(ids), null);
  });
  contents.ipc.handle("tuning-data:record", (event, ids, requireUnseen) => {
    if (!Array.isArray(ids) || typeof requireUnseen !== "boolean") return false;
    return queue(event, () => check(ids, requireUnseen), null);
  });
  let retryClose, timer, requestId = 0, resuming = false;
  function finishClose(ok) {
    clearTimeout(timer);
    const retry = retryClose;
    retryClose = null;
    if (!ok || contents.isDestroyed()) return;
    // 只放行重试产生的下一次 close。CSV 提示取消后须重新检查。
    resuming = true;
    retry();
  }
  contents.ipc.on("experiment:close-result", (event, id, ok) => {
    if (retryClose && id === requestId && allowed(event)) finishClose(ok === true);
  });
  return {
    deferClose(retry) {
      if (retryClose) return true;
      if (contents.isDestroyed() || closing) return false;
      const approved = resuming;
      resuming = false;
      if (!saving && (approved || lastRead === undefined)) return false;
      retryClose = retry;
      const id = ++requestId;
      // 未收到回复时取消本次关闭，迟到的回复不能恢复下一次关闭。
      timer = setTimeout(() => finishClose(false), 5000);
      if (saving) saving.then(ok => {
        if (retryClose && requestId === id) finishClose(ok);
      });
      else contents.send("experiment:check-close", id);
      return true;
    },
    close() { closing = true; return pending; },
  };
}
