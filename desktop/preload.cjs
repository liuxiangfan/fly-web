// about:blank 等同步导航不会触发 Electron 的 will-frame-navigate。
navigation.addEventListener("navigate", event => {
  const url = new URL(event.destination.url);
  const localDownload = typeof event.downloadRequest === "string" && url.protocol === "blob:" && url.origin === location.origin;
  if (!localDownload && (!["http:", "https:"].includes(url.protocol) || url.username || url.password)) event.preventDefault();
});
