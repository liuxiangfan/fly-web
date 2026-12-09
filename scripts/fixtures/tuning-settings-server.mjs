import { createServer } from "node:http";
import { resolve } from "node:path";
import { createTuningAiServer } from "../tuning-ai-server.mjs";

// GUI 验收用回环假上游；不会连接外部服务或读取真实 Key。
const port = Number(process.env.TUNING_FIXTURE_PORT ?? 8787);
const upstreamPort = port + 1;
const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
const upstream = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw); } catch { res.writeHead(400).end(); return; }
  const model = body.model;
  const code = model === "fixture-auth" ? 401 : model === "fixture-missing" ? 404 : model === "fixture-limit" ? 429 : 200;
  if (model === "fixture-slow") await new Promise(resolveWait => setTimeout(resolveWait, 5000));
  if (res.destroyed) return;
  res.writeHead(code, { "content-type": "application/json" });
  if (code !== 200) { res.end(JSON.stringify({ error: "fixture failure" })); return; }
  const summary = body.messages?.find(message => message.role === "user")?.content ?? "";
  const advising = summary.includes("调参实验摘要");
  const content = advising ? {
    observations: ["受控测试建议，只验证操作流程，不代表真实 AI 收益。"], hypotheses: ["候选须本地复算。"],
    candidates: [{ kp: 0.4, ki: 0.02 }, { kp: 0.7, ki: 0.04 }], validation: ["仅使用独立留出验证锁定值。"], risks: ["假上游，无真实模型调用。"],
  } : { ok: true };
  res.end(JSON.stringify(model === "fixture-shape" ? { unexpected: true } : {
    choices: [{ message: { content: JSON.stringify(content) }, finish_reason: model === "fixture-truncated" ? "length" : "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
});
await new Promise((resolveListen, reject) => { upstream.once("error", reject); upstream.listen(upstreamPort, "127.0.0.1", resolveListen); });
const { server } = createTuningAiServer({
  dist: resolve("dist-desktop"), port, upstreamBase: "", model: "", timeoutMs: 3000,
  fetchImpl: (url, init) => {
    if (new URL(url).origin !== upstreamOrigin) throw new Error("fixture_upstream_only");
    return fetch(url, { ...init, redirect: "error" });
  },
});
server.listen(port, "127.0.0.1", () => console.log(JSON.stringify({ page: `http://127.0.0.1:${port}/`, baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, model: "fixture-ok", kind: "fixture-only" })));
const stop = () => { server.closeAllConnections(); upstream.closeAllConnections(); server.close(); upstream.close(); };
process.once("SIGINT", stop); process.once("SIGTERM", stop);
