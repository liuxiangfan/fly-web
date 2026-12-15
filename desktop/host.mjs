import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createTuningAiServer, PROFILE_STORAGE_ERROR, validateProfileState } from "../scripts/tuning-ai-server.mjs";

/** 启动随包页面；不读取环境中的模型配置或密钥。 */
export async function startDesktopHost(dist, { store } = {}) {
  if (!statSync(join(dist, "index.html")).isFile() ||
      JSON.parse(readFileSync(join(dist, "build-provenance.json"), "utf8")).target !== "desktop") {
    throw new Error("缺少桌面构建，请先构建 dist-desktop。");
  }
  const contentSecurityPolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; " +
    "object-src 'none'; base-uri 'self'; frame-src 'none'";
  let profileState;
  if (store) try {
    profileState = await store.load();
    if (!validateProfileState(profileState) || !["encrypted", "unavailable"].includes(store.persistence)) throw new Error("invalid store");
  } catch {
    // 存储故障不能阻止本地教学；也不能把损坏配置当作空文件覆盖。
    profileState = { profiles: [], activeProfileId: null };
    store = { persistence: "unavailable", storageError: PROFILE_STORAGE_ERROR };
  }
  const desktopApiToken = randomBytes(32).toString("hex");
  const proxy = createTuningAiServer({ dist, port: 0, contentSecurityPolicy, store, profileState, desktopApiToken });
  try {
    await new Promise((resolve, reject) => {
      proxy.server.once("error", reject);
      proxy.server.listen(0, "127.0.0.1", () => {
        proxy.server.off("error", reject);
        resolve();
      });
    });
    return { server: proxy.server, close: proxy.close, origin: `http://127.0.0.1:${proxy.server.address().port}`, desktopApiToken };
  } catch (error) {
    await proxy.close();
    throw error;
  }
}

/** 认证头仅由主进程为自建窗口到本宿主 AI API 的请求写入。 */
export function restrictDesktopApi(session, { origin, desktopApiToken }, webContentsId) {
  const localUrl = `${origin}/`; // 保留末尾斜线，精确匹配协议、主机和实际端口。
  const header = "x-quat-desktop-auth";
  session.webRequest.onBeforeSendHeaders({ urls: ["http://127.0.0.1/*"] }, (details, callback) => {
    if (details.webContentsId !== webContentsId || !details.url.startsWith(localUrl) ||
        !new URL(details.url).pathname.startsWith("/api/ai/")) return callback({});
    const requestHeaders = { ...details.requestHeaders };
    for (const name of Object.keys(requestHeaders)) if (name.toLowerCase() === header) delete requestHeaders[name];
    requestHeaders[header] = desktopApiToken;
    callback({ requestHeaders });
  });
}

export function navigationTarget(raw, origin) {
  let url;
  try { url = new URL(raw); } catch { return "deny"; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "deny";
  return url.origin === origin ? "app" : "external";
}

/** 不创建新 renderer；同源新窗口链接转到当前窗口，外链只交给系统浏览器。 */
export function restrictWindow(contents, origin, openExternal) {
  contents.on("will-frame-navigate", event => {
    const target = navigationTarget(event.url, origin);
    if (target === "app") return;
    event.preventDefault();
    if (event.isMainFrame && target === "external") void openExternal(event.url);
  });
  contents.on("will-redirect", event => {
    if (navigationTarget(event.url, origin) !== "app") event.preventDefault();
  });
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    const target = navigationTarget(url, origin);
    if (target === "app") void contents.loadURL(url).catch(() => {});
    else if (target === "external") void openExternal(url);
    return { action: "deny" };
  });
}

/** 仅渲染页因未导出的全帧记录阻止离开时触发。Electron 的 preventDefault 在这里表示放行。 */
export function confirmDiscardOnUnload(window, dialog) {
  window.webContents.on("will-prevent-unload", event => {
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning", message: "还有未导出的全帧 IMU 数据，离开后将丢失。",
      buttons: ["取消，返回页面", "放弃数据并离开"], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (choice === 1) event.preventDefault();
  });
}

export function restrictPermissions(session, origin) {
  const allowed = (contents, permission, requestingOrigin) => permission === "clipboard-sanitized-write" &&
    navigationTarget(contents?.getURL(), origin) === "app" && navigationTarget(requestingOrigin, origin) === "app";
  session.setPermissionCheckHandler((contents, permission, requestingOrigin) => allowed(contents, permission, requestingOrigin));
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowed(contents, permission, details.requestingUrl));
  });
  session.setDevicePermissionHandler(() => false);
}
