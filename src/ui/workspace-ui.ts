import type { UiView } from "./mode";
import type { TourStep } from "./tour";

/** 按需加载的工作模式与曲线时间窗控制；首次进入完整工作台时不执行。 */
export type Workspace = "learn" | "experiment" | "analyze";

export const WORKSPACE_PANELS: Record<Workspace, readonly string[]> = {
  learn: ["tour", "scenario", "metrics", "view", "challenge", "algo", "telemetry", "ins"],
  experiment: ["algo", "imu", "experiments", "compare", "scenario", "metrics", "challenge", "magcal", "telemetry"],
  analyze: ["diagnostics", "telemetry", "metrics", "ins", "scenario", "view"],
};

export interface WorkspaceToolsDeps {
  setSectionOpen(section: HTMLElement, open: boolean): void;
  courseStep(): TourStep | undefined;
  showView(view: UiView): void;
  ensureDiagnostics(): Promise<unknown>;
  charts: ReadonlyArray<{ setWindowSec(seconds: number): void }>;
  catalogsReady: Promise<unknown>;
  applyExperimentById(id: string): UiView | undefined | Promise<UiView | undefined>;
  setDocsOpen(open: boolean): void;
  showDocPage(page: string): void;
  docScroller(): HTMLElement;
  getDocPage(): string;
  docTrail: WorkspaceDocSource[];
  toast(message: string, color?: string): void;
}

export interface WorkspaceDocSource {
  page: string;
  link: HTMLElement;
  y: number;
  left: number;
}

export interface WorkspaceTools {
  setWorkspace(next: Workspace): void;
  toggleZoom(): void;
  openExperiment(id: string, link: HTMLElement, page: string): void;
}

export function mountWorkspaceTools(deps: WorkspaceToolsDeps): WorkspaceTools {
  const panelSections = [...document.querySelectorAll<HTMLElement>("#panel .panel-section")];
  let zoomed = false;
  let docExperimentReturn: WorkspaceDocSource | null = null;
  let readingTrail: WorkspaceDocSource[] = [];
  const restoreDocSource = (source: WorkspaceDocSource): void => {
    if (source.page !== deps.getDocPage()) deps.showDocPage(source.page);
    const table = source.link.closest(".tscroll");
    if (table) table.scrollLeft = source.left;
    deps.docScroller().scrollBy({ top: source.link.getBoundingClientRect().top - source.y, behavior: "instant" });
    source.link.focus({ preventScroll: true });
  };
  const returnButton = document.getElementById("btn-doc-return") as HTMLButtonElement | null;
  const docBack = document.getElementById("btn-docs-back") as HTMLButtonElement | null;
  docBack?.addEventListener("click", () => {
    const source = deps.docTrail.pop();
    if (!source) return;
    docBack.hidden = !deps.docTrail.length;
    restoreDocSource(source);
  });
  returnButton?.addEventListener("click", () => {
    const source = docExperimentReturn;
    if (!source) return;
    docExperimentReturn = null;
    returnButton.classList.add("hidden");
    deps.setDocsOpen(true);
    deps.docTrail.splice(0, deps.docTrail.length, ...readingTrail);
    readingTrail = [];
    if (docBack) docBack.hidden = !deps.docTrail.length;
    restoreDocSource(source);
  });
  const tabs = document.querySelectorAll<HTMLButtonElement>(".workspace-tab[data-workspace]");
  const note = document.getElementById("workspace-note") as HTMLButtonElement;
  const panel = document.getElementById("panel")!;
  note.addEventListener("click", () => {
    delete document.body.dataset.workspace;
    for (const section of panelSections) {
      section.hidden = false;
      section.style.removeProperty("order");
    }
    for (const tab of tabs) {
      if (tab.getAttribute("aria-pressed") === "true") tab.focus();
      tab.setAttribute("aria-pressed", "false");
    }
    note.disabled = true;
    note.textContent = "完整工作台";
    panel.scrollTop = 0;
  });
  const setWorkspace = (next: Workspace, view?: UiView): void => {
    const step = deps.courseStep();
    deps.showView(view ?? (next === "learn" && step?.view ? step.view : "attitude"));
    document.body.dataset.workspace = next;
    tabs.forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.workspace === next));
    });
    const shown = WORKSPACE_PANELS[next];
    for (const [index, id] of shown.entries()) {
      document.getElementById(`sec-${id}`)?.style.setProperty("order", String(index + 10));
    }
    // 万向节和四元数面板由当前 3D 视图决定，不能被工作模式永久隐藏。
    for (const section of panelSections) {
      const id = section.dataset.section!;
      section.hidden = id !== "gimbal" && id !== "quat" && !shown.includes(id) &&
        !(step && (id === "tour" || id === step.panel));
    }
    note.disabled = false;
    note.textContent = "返回完整工作台";
    const open = next === "learn" ? ["tour", "scenario", "metrics"]
      : next === "experiment" ? ["algo", "imu", "experiments", "compare"]
        : ["diagnostics", "telemetry", "metrics"];
    for (const id of open) {
      const section = document.getElementById(`sec-${id}`);
      if (section) deps.setSectionOpen(section, true);
    }
    document.getElementById(`sec-${open[0]}`)?.scrollIntoView({ block: "start" });
    // 只加载诊断 UI；回看与 ESKF 的采集开关保持用户原状。
    if (next === "analyze") void deps.ensureDiagnostics().catch(() => { /* 沿用现有加载失败提示 */ });
  };
  const toggleZoom = (): void => {
    zoomed = !zoomed;
    for (const chart of deps.charts) chart.setWindowSec(zoomed ? 10 : 30);
    const button = document.getElementById("btn-chart-zoom");
    if (button) {
      button.textContent = zoomed ? "恢复 30 s" : "放大曲线";
      button.setAttribute("aria-pressed", String(zoomed));
    }
  };
  const openExperiment = (id: string, link: HTMLElement, page: string): void => {
    const source = { page, link, y: link.getBoundingClientRect().top, left: link.closest(".tscroll")?.scrollLeft ?? 0 };
    void deps.catalogsReady.then(async () => {
      const view = await deps.applyExperimentById(id);
      readingTrail = deps.docTrail.slice();
      docExperimentReturn = source;
      deps.setDocsOpen(false);
      setWorkspace("experiment", view);
      returnButton?.classList.remove("hidden");
      returnButton?.focus({ preventScroll: true });
    }).catch(error => deps.toast(error.message, "#f85149"));
  };
  return { setWorkspace, toggleZoom, openExperiment };
}
