import { app, BrowserWindow, dialog, safeStorage, session, shell } from "electron";
import { join } from "node:path";
import { startDesktopHost, restrictDesktopApi, restrictPermissions, restrictWindow, confirmDiscardOnUnload } from "./host.mjs";
import { createProfileStore } from "./profile-store.mjs";
import { installStudyStore } from "./study-store.mjs";

// 单实例锁先于回环服务；第二次启动只唤回已有窗口。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let host, window, studyStore, quitting = false, exitCode = 0;
  app.setAppUserModelId("org.quaternion.attitude");
  app.on("second-instance", () => {
    if (!window || window.isDestroyed() || quitting) return;
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
  });

  const startup = app.whenReady().then(async () => {
    if (quitting) return;
    host = await startDesktopHost(join(app.getAppPath(), "dist-desktop"), {
      store: createProfileStore({ filePath: join(app.getPath("userData"), "ai-profiles.enc"), safeStorage }),
    });
    if (quitting) return;
    // 无 persist: 前缀：缓存、表单与 localStorage 均只属于本次进程。
    const pageSession = session.fromPartition("quaternion-desktop", { cache: false });
    restrictPermissions(pageSession, host.origin);
    window = new BrowserWindow({
      title: "四元数姿态解算", width: 1440, height: 960, minWidth: 760, minHeight: 600,
      show: false, backgroundColor: "#10151f",
      webPreferences: {
        preload: join(app.getAppPath(), "desktop/preload.cjs"),
        additionalArguments: [`--study-origin=${host.origin}`],
        session: pageSession, sandbox: true, contextIsolation: true,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      },
    });
    restrictDesktopApi(pageSession, host, window.webContents.id);
    window.setMenu(null);
    restrictWindow(window.webContents, host.origin, async url => {
      try { await shell.openExternal(url); }
      catch { dialog.showErrorBox("无法打开链接", "请检查系统默认浏览器后重试。"); }
    });
    studyStore = installStudyStore(window.webContents, host.origin, app.getPath("userData"));
    window.on("close", event => {
      if (studyStore.deferClose(() => { if (!window.isDestroyed()) window.close(); })) event.preventDefault();
    });
    confirmDiscardOnUnload(window, dialog);
    window.webContents.on("render-process-gone", () => {
      if (quitting) return;
      exitCode = 1;
      dialog.showErrorBox("页面已停止", "请重新打开桌面程序；已成功保存的 AI 配置会保留。");
      app.quit();
    });
    host.server.on("error", () => { exitCode = 1; app.quit(); });
    await window.loadURL(`${host.origin}/`);
    if (!quitting && !window.isDestroyed()) window.show();
  }).catch(() => {
    exitCode = 1;
    if (!quitting) dialog.showErrorBox("无法启动桌面版", "无法加载随包桌面页面。请重新构建或安装完整程序后重试。");
    app.quit();
  });

  // 启动期间退出也等待取得 host，再 abort 上游及关闭自己创建的监听端口。
  app.on("before-quit", event => {
    event.preventDefault();
    if (quitting) return;
    // 正常退出也走窗口关闭，让保存检查及未导出 CSV 的 beforeunload 都能取消退出。
    if (!exitCode && window && !window.isDestroyed()) {
      window.close();
      return;
    }
    quitting = true;
    void Promise.all([host?.close(), studyStore?.close()]).then(() => startup).then(() => host?.close())
      .catch(() => { exitCode = 1; }).finally(() => app.exit(exitCode));
  });
  app.on("window-all-closed", () => app.quit());
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => app.quit());
}
