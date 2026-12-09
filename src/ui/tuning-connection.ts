import { errorText } from "../core/html-escape";

export interface AiProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  hasKey: boolean;
}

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
  capabilities?: { settings: boolean; test: boolean; profiles?: boolean };
  // 旧代理和测试夹具仍可使用单配置合同。
  profiles?: AiProfile[];
  activeProfileId?: string | null;
  persistence?: "encrypted" | "session" | "unavailable";
  storageError?: string;
}

const STATIC = "AI 服务不可用，请关闭后重新打开桌面程序。开发预览请使用 npm run tuning:serve。";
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
  const profileControls = get("ai-profile-controls"), modelControls = get("ai-model-controls"), storage = get("ai-storage-status");
  const profile = get<HTMLSelectElement>("ai-profile"), name = get<HTMLInputElement>("ai-profile-name");
  const models = get<HTMLTextAreaElement>("ai-models"), modelSelect = get<HTMLSelectElement>("ai-model-select");
  const create = get<HTMLButtonElement>("btn-ai-profile-new"), remove = get<HTMLButtonElement>("btn-ai-profile-delete");
  const discard = get<HTMLButtonElement>("btn-ai-config-cancel");
  let session: AiSession | null = null, edited = false, proxy = false, pending = false;
  let draftId: string | null = null;
  let controller: AbortController | null = null;
  const on = (target: EventTarget, type: string, listener: EventListener) => target.addEventListener(type, listener, { signal: options.signal });
  const message = (text: string) => { if (!options.signal.aborted) status.textContent = text; };
  const multiple = () => Array.isArray(session?.profiles);
  const blocked = () => options.signal.aborted || Boolean(controller) || pending || options.locked() || !proxy || !session;
  const modelList = () => [...new Set(models.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))];
  const draftError = () => !multiple() ? "" : !name.value.trim() || name.value.trim().length > 80
    ? "服务名称须为 1–80 字符。" : modelList().length > 20 || modelList().some(value => value.length > 200)
      ? "常用模型最多 20 个，每个不超过 200 字符。" : draftId === null && session!.profiles!.length >= 20
        ? "最多保存 20 组服务，请先取消编辑并删除不再使用的服务。" : "";
  const canSave = () => Boolean(base.value.trim() && model.value.trim() && model.value.trim().length <= 200 && !draftError());
  const choice = (value: string, text: string) => {
    const item = document.createElement("option"); item.value = value; item.textContent = text; return item;
  };
  const modelChoices = () => {
    if (!multiple()) return;
    const values = modelList();
    modelSelect.replaceChildren(choice("", "手填模型名称"), ...values.map(value => choice(value, value)));
    modelSelect.value = values.includes(model.value.trim()) ? model.value.trim() : "";
  };
  const refresh = () => {
    if (options.signal.aborted) return;
    if (pending && !controller && !options.locked() && settings.open) { void perform("read"); return; }
    const locked = blocked(), multi = multiple();
    for (const field of [base, key, model, clear]) field.disabled = locked;
    for (const field of [name, models, modelSelect]) field.disabled = locked || !multi;
    profileControls.hidden = modelControls.hidden = !multi;
    profile.disabled = locked || !multi || edited || !session?.profiles?.length;
    create.disabled = locked || !multi || edited || session!.profiles!.length >= 20;
    remove.disabled = locked || !multi || edited || !draftId;
    discard.hidden = !edited;
    discard.disabled = locked || !edited;
    key.disabled ||= clear.checked;
    save.disabled = locked || !canSave();
    test.disabled = locked || edited || !session?.configured;
    cancel.disabled = options.locked() || pending || !controller || cancel.hidden;
  };
  const editedMessage = () => {
    message(`已修改，请保存后测试；本地对照保留。${multiple() ? "切换服务前请保存或取消编辑。" : ""}${draftError()}`);
  };
  const show = (value: AiSession) => {
    session = value;
    const active = value.profiles?.find(item => item.id === value.activeProfileId);
    if (!edited) {
      draftId = active?.id ?? null;
      base.value = multiple() ? active?.baseUrl ?? "" : value.baseUrl;
      model.value = multiple() ? active?.model ?? "" : value.model ?? "";
      name.value = active?.name ?? ""; models.value = active?.models.join("\n") ?? "";
    }
    if (multiple()) {
      profile.replaceChildren(...(draftId === null ? [choice("", edited ? "新服务（未保存）" : "请选择服务或填写新服务")] : []),
        ...value.profiles!.map(item => choice(item.id, item.name)));
      profile.value = draftId ?? "";
      modelChoices();
    }
    const hasKey = multiple() ? value.profiles!.find(item => item.id === draftId)?.hasKey : value.hasKey;
    key.placeholder = hasKey ? "留空保留已存 Key；输入则替换" : "未设置；无需鉴权可留空";
    storage.hidden = !value.persistence;
    storage.textContent = value.persistence === "encrypted" ? "配置与 Key 在本机加密保存，重启后保留。"
      : value.persistence === "session" ? "配置与 Key 仅本次运行有效。"
        : value.persistence === "unavailable" ? `本机加密保存不可用：${value.storageError || "无法保存配置，请检查本机存储。"}` : "";
    if (edited) editedMessage();
    else message(value.configured
      ? `${value.tested ? "测试通过" : "已配置，未测试"} · ${value.model} @ ${value.upstreamHost}`
      : multiple() ? "尚未配置，请填写服务名称、地址与模型后保存。" : "尚未配置，请填写地址与模型。");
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
    if (!value.token || typeof value.baseUrl !== "string") throw new Error("请重新打开更新后的桌面程序。");
    if (signal.aborted || options.signal.aborted) throw new DOMException("已取消", "AbortError");
    if (session && (session.token !== value.token || session.revision !== value.revision)) options.changed();
    show(value);
    return value;
  }
  async function perform(action: "read" | "config" | "test" | "select" | "delete", id?: string) {
    if (options.signal.aborted || controller) return;
    if (options.locked()) { pending ||= action === "read"; refresh(); return; }
    if (action !== "read" && blocked()) return;
    if (action === "config" && !canSave() || action === "test" && (edited || !session?.configured)) return;
    if ((action === "select" || action === "delete") && (edited || !id || !session?.profiles?.some(item => item.id === id))) return;
    pending = false;
    const current = new AbortController(); controller = current;
    cancel.hidden = action !== "test";
    refresh(); options.refresh();
    message(action === "test" ? "正在测试生成能力…可取消；上游可能产生用量。" : "正在读取或保存配置…");
    try {
      if (action === "read") { await readSession(current.signal); return; }
      if (!session) throw new Error("请先展开 AI 设置读取配置。");
      const profileAction = action === "select" || action === "delete";
      const payload = action === "config" ? { baseUrl: base.value.trim(), model: model.value.trim(),
        ...(multiple() ? { profileId: draftId, name: name.value.trim(), models: modelList() } : {}),
        ...(clear.checked ? { apiKey: "" } : key.value ? { apiKey: key.value } : {}) }
        : profileAction ? { action, id } : {};
      const response = await fetch(`/api/ai/${profileAction ? "profiles" : action}`, { method: "POST", signal: current.signal,
        headers: { "content-type": "application/json", "x-tuning-session": session.token }, body: JSON.stringify(payload) });
      const value = await response.json();
      if (current.signal.aborted || options.signal.aborted) return;
      if (!response.ok) {
        if (action === "test") session.tested = false;
        if (value.error === "session") await readSession(current.signal);
        throw new Error(value.message ?? "本机请求失败，请重试。");
      }
      if (action === "config" || profileAction) {
        edited = false; key.value = ""; clear.checked = false;
        show({ ...value, tested: false }); options.changed();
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
  on(settings, "toggle", () => { if (settings.open) void perform("read"); else { pending = false; key.value = ""; refresh(); } });
  const markEdited = () => {
    edited = true; modelChoices(); editedMessage();
    options.changed(); refresh(); options.refresh();
  };
  for (const field of [base, key, model, clear, name, models]) on(field, "input", () => {
    if (blocked() || field.disabled || ((field === name || field === models) && !multiple())) return;
    markEdited();
  });
  on(modelSelect, "change", () => {
    if (blocked() || !multiple() || modelSelect.disabled) return;
    if (modelSelect.value && modelList().includes(modelSelect.value)) { model.value = modelSelect.value; markEdited(); }
  });
  on(profile, "change", () => {
    const id = profile.value; profile.value = draftId ?? "";
    if (blocked() || edited || !multiple() || profile.disabled || !id || id === draftId) return;
    void perform("select", id);
  });
  on(create, "click", () => {
    if (blocked() || !multiple() || edited || create.disabled) return;
    draftId = null; name.value = base.value = key.value = model.value = models.value = ""; clear.checked = false;
    edited = true; show(session!); options.changed(); options.refresh(); name.focus();
  });
  on(remove, "click", () => {
    if (blocked() || !multiple() || edited || remove.disabled || !draftId) return;
    const target = session!.profiles!.find(item => item.id === draftId);
    if (target && window.confirm(`删除服务“${target.name}”及其已存 Key？此操作无法撤销。`)) void perform("delete", target.id);
  });
  on(discard, "click", () => {
    if (blocked() || !edited || discard.disabled) return;
    edited = false; key.value = ""; clear.checked = false; show(session!); options.refresh();
  });
  on(save, "click", () => { if (!blocked() && !save.disabled) void perform("config"); });
  on(test, "click", () => { if (!blocked() && !test.disabled) void perform("test"); });
  on(cancel, "click", () => {
    if (options.signal.aborted || options.locked() || pending || cancel.hidden || cancel.disabled || !controller) return;
    controller.abort();
    if (session) session.tested = false;
    message(CANCELED);
  });
  options.signal.addEventListener("abort", () => { pending = false; controller?.abort(); key.value = ""; }, { once: true });
  refresh();
  return { readSession, refresh, busy: () => Boolean(controller), dirty: () => edited };
}
