if (process.isMainFrame && process.argv.includes(`--study-origin=${location.origin}`)) {
  const { contextBridge, ipcRenderer } = require("electron");
  // 关闭请求可能先于 append 抵达主进程。在发出 IPC 前登记，整批成功才放行。
  let pending = 0, failed = false, closeId;
  ipcRenderer.on("experiment:check-close", (_, id) => {
    if (pending) closeId = id;
    else ipcRenderer.send("experiment:close-result", id, true);
  });
  contextBridge.exposeInMainWorld("experimentStore", {
    read: async () => {
      const json = await ipcRenderer.invoke("experiment:read");
      if (json !== null && typeof json !== "string") throw new Error("无法读取实验记录。");
      return json;
    },
    append: async record => {
      if (!pending++) failed = false;
      try {
        const json = await ipcRenderer.invoke("experiment:append", record);
        if (typeof json !== "string") throw new Error("无法保存实验记录，请重新打开记录并检查文件权限与 4 MiB 容量限制。");
        return json;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (!--pending && closeId !== undefined) {
          ipcRenderer.send("experiment:close-result", closeId, !failed);
          closeId = undefined;
        }
      }
    },
  });
  contextBridge.exposeInMainWorld("tuningDataStore", {
    // 现有面板同步查询按钮状态。是否可用仍以开跑前的原子登记为准。
    available: () => ipcRenderer.sendSync("tuning-data:unseen") === true,
    unseen: ids => Array.isArray(ids) && ipcRenderer.sendSync("tuning-data:unseen", ids) === true,
    record: (ids, requireUnseen) => ipcRenderer.invoke("tuning-data:record", ids, requireUnseen),
  });
}

// about:blank 等同步导航不会触发 Electron 的 will-frame-navigate。
navigation.addEventListener("navigate", event => {
  const url = new URL(event.destination.url);
  const localDownload = typeof event.downloadRequest === "string" && url.protocol === "blob:" && url.origin === location.origin;
  if (!localDownload && (!["http:", "https:"].includes(url.protocol) || url.username || url.password)) event.preventDefault();
});
