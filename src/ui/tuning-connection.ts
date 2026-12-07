import { errorText } from "../core/html-escape";

export interface AiSession {
  configured: boolean;
  token: string;
  model: string;
  upstreamHost: string;
  baseUrl: string;
  hasKey: boolean;
  revision: number;
  tested: boolean;
  estimators: string[];
}

const STATIC = "当前是静态预览。请运行 npm run tuning:serve，并从 http://127.0.0.1:8787/ 打开。";
const CANCELED = "测试已取消；上游可能已产生用量，可重新测试。";

export function mountTuningConnection(options: {
  signal: AbortSignal;
  locked(): boolean;
  changed(): void;
  refresh(): void;
}) {
  const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const settings = get<HTMLDetailsElement>("tuning-ai-settings");
  const status = get("ai-connection-status");
  const base = get<HTMLInputElement>("ai-base-url"), key = get<HTMLInputElement>("ai-api-key");
  const model = get<HTMLInputElement>("ai-model"), clear = get<HTMLInputElement>("ai-clear-key");
  const save = get<HTMLButtonElement>("btn-ai-config-save"), test = get<HTMLButtonElement>("btn-ai-test");
  const cancel = get<HTMLButtonElement>("btn-ai-test-cancel");
  let session: AiSession | null = null, edited = false, proxy = false, pending = false;
  let controller: AbortController | null = null;
  const on = (target: EventTarget, type: string, listener: EventListener) => target.addEventListener(type, listener, { signal: options.signal });
  const message = (text: string) => { if (!options.signal.aborted) status.textContent = text; };
  const refresh = () => {
    if (options.signal.aborted) return;
    const locked = Boolean(controller) || options.locked();
    for (const field of [base, key, model, clear]) field.disabled = locked || !proxy;
    key.disabled ||= clear.checked;
    save.disabled = locked || !proxy || !base.value.trim() || !model.value.trim();
    test.disabled = locked || edited || !session?.configured;
    if (pending && !locked && settings.open) void perform("read");
  };
  const show = (value: AiSession) => {
    session = value;
    if (!edited) { base.value = value.baseUrl; model.value = value.model ?? ""; }
    key.placeholder = value.hasKey ? "留空保留已存 Key；输入则替换" : "未设置；无需鉴权可留空";
    message(edited ? "已修改，请保存后测试；本地对照保留。" : value.configured
      ? `${value.tested ? "测试通过" : "已配置，未测试"} · ${value.model} @ ${value.upstreamHost}` : "尚未配置，请填写地址与模型。");
    refresh();
  };
  async function readSession(signal: AbortSignal): Promise<AiSession> {
    if (!proxy) {
      const page = await fetch(location.pathname, { method: "HEAD", cache: "no-store", signal });
      if (signal.aborted || options.signal.aborted) throw new DOMException("已取消", "AbortError");
      proxy = page.headers.get("x-tuning-ai") === "1";
      if (!proxy) throw new Error(STATIC);
    }
    const response = await fetch("/api/ai/session", { cache: "no-store", signal });
    if (!response.ok) throw new Error("无法读取配置，请确认本机代理仍在运行。");
    const value: AiSession = await response.json();
    if (!value.token || typeof value.baseUrl !== "string") throw new Error("请重启更新后的 npm run tuning:serve。");
    if (signal.aborted || options.signal.aborted) throw new DOMException("已取消", "AbortError");
    if (session && (session.token !== value.token || session.revision !== value.revision)) options.changed();
    show(value);
    return value;
  }
  async function perform(action: "read" | "config" | "test") {
    if (controller) return;
    if (options.locked()) { pending ||= action === "read"; return; }
    pending = false;
    const current = new AbortController(); controller = current;
    cancel.hidden = action !== "test";
    refresh(); options.refresh();
    message(action === "test" ? "正在测试生成能力…可取消；上游可能产生用量。" : "正在读取或保存配置…");
    try {
      if (action === "read") { await readSession(current.signal); return; }
      if (!session) throw new Error("请先展开 AI 设置读取配置。");
      const payload = action === "config" ? { baseUrl: base.value.trim(), model: model.value.trim(),
        ...(clear.checked ? { apiKey: "" } : key.value ? { apiKey: key.value } : {}) } : {};
      const response = await fetch(`/api/ai/${action}`, { method: "POST", signal: current.signal,
        headers: { "content-type": "application/json", "x-tuning-session": session.token }, body: JSON.stringify(payload) });
      const value = await response.json();
      if (current.signal.aborted || options.signal.aborted) return;
      if (!response.ok) {
        if (action === "test") session.tested = false;
        if (value.error === "session") await readSession(current.signal);
        throw new Error(value.message ?? "本机请求失败，请重试。");
      }
      if (action === "config") {
        edited = false; key.value = ""; clear.checked = false;
        show(value); options.changed();
        return;
      }
      const updated = { ...session, tested: true, revision: value.revision ?? session.revision };
      session = updated; show(updated);
      message(`测试通过 · ${value.model} @ ${value.upstreamHost}；建议仍须本地复算。`);
    } catch (error) {
      if (!options.signal.aborted) message(current.signal.aborted ? CANCELED : errorText(error));
    } finally {
      if (controller === current) controller = null;
      if (!options.signal.aborted) { cancel.hidden = true; refresh(); options.refresh(); }
    }
  }
  on(settings, "toggle", () => { if (settings.open) void perform("read"); else { pending = false; key.value = ""; } });
  for (const field of [base, key, model, clear]) on(field, "input", () => {
    edited = true; message("已修改，请保存后测试；本地对照保留。");
    options.changed(); refresh(); options.refresh();
  });
  on(save, "click", () => { void perform("config"); });
  on(test, "click", () => { if (!edited && session?.configured) void perform("test"); });
  on(cancel, "click", () => {
    controller?.abort();
    if (session) session.tested = false;
    message(CANCELED);
  });
  options.signal.addEventListener("abort", () => { pending = false; controller?.abort(); key.value = ""; }, { once: true });
  refresh();
  return { readSession, refresh, busy: () => Boolean(controller), dirty: () => edited };
}
