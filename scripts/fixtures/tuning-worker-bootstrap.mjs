// 实际 Node Worker 中加载调参生产 Worker；不替换数值内核或任务状态机。
import { parentPort } from "node:worker_threads";
import { register } from "tsx/esm/api";
register();
const port = parentPort;
if (!port) throw new Error("必须在 Node Worker 内运行");
const scope = { onmessage: null, postMessage: message => port.postMessage(message) };
globalThis.self = scope;
await import("../../src/workers/tuning.worker.ts");
port.on("message", data => {
  if (data?.type === "fixture-close") { port.close(); return; }
  scope.onmessage?.({ data });
});
port.postMessage({ type: "fixture-ready" });
