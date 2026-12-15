import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { defaultExperimentConfig } from "../src/core/experiment-config";
import type { TuningPanelApi } from "../src/ui/tuning-panel";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("../src/ui/tuning-panel.ts", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{ name: "worker-url", setup(context) {
    context.onResolve({ filter: /^virtual:worker-url\/tuning$/ }, () => ({ path: "tuning", namespace: "worker" }));
    context.onLoad({ filter: /.*/, namespace: "worker" }, () => ({ contents: 'export default "worker.js";' }));
  } }],
});
const { mountTuningPanel } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`) as {
  mountTuningPanel(options: unknown): TuningPanelApi;
};

class Element extends EventTarget {
  value = ""; textContent = ""; checked = false; hidden = false; disabled = false;
  files: Array<{ text(): Promise<string> }> = [];
  classList = { add() {}, remove() {}, toggle() {} };
  before() {} after() {}
  replaceChildren() {}
  querySelector(selector: string): Element | null { return selector === '[value="physical"]' ? new Element() : null; }
}
const csv = ["t_s,gx,gy,gz,ax,ay,az", ...Array.from({ length: 20 }, (_, i) => `${i * 0.02},0,0,0,0,0,9.80665`)].join("\n");

test("迟到日志导入不能覆盖换源后的新任务或已销毁面板", { timeout: 10000 }, async () => {
  for (const role of ["search", "holdout"]) for (const dispose of [false, true]) {
    const elements = new Map<string, Element>();
    const get = (id: string): Element => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id)!;
    };
    get("tuning-estimator").value = "mahony";
    get("tuning-source").value = "recorded-imu";
    get("tuning-evaluation").value = "diagnostic";
    let hashes = 0;
    const workers: Array<{ terminated: boolean }> = [];
    class Worker {
      terminated = false;
      constructor() { workers.push(this); }
      postMessage() {}
      terminate() { this.terminated = true; }
    }
    const storage = new Map<string, string>();
    const replacements = {
      document: { getElementById: get, createElement: () => new Element() }, window: new EventTarget(), Worker,
      navigator: { locks: { request: async (_key: string, _options: unknown, body: () => unknown) => body() } },
      localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
      crypto: { subtle: { digest: async (algorithm: string, bytes: Parameters<typeof webcrypto.subtle.digest>[1]) => {
        const result = await webcrypto.subtle.digest(algorithm, bytes); hashes++; return result;
      } } },
    };
    const before = Object.fromEntries(Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(replacements)) Object.defineProperty(globalThis, key, { value, configurable: true });
    let api: TuningPanelApi | undefined;
    try {
      const config = defaultExperimentConfig();
      config.durationSec = 1;
      api = mountTuningPanel({ baseConfig: () => structuredClone(config), buildId: () => "import-contract", stale: () => false,
        controls: () => ({ kp: { min: 0, max: 100, step: 0.05 }, ki: { min: 0, max: 100, step: 0.01 } }), apply: () => ({ ok: true }) });
      let finish!: (text: string) => void;
      const text = new Promise<string>(resolve => { finish = resolve; });
      get(`tuning-${role}-file`).files = [{ text: () => text }];
      get(`tuning-${role}-file`).dispatchEvent(new Event("change"));
      get("tuning-source").value = "simulation";
      get("tuning-source").dispatchEvent(new Event("change"));
      get("btn-tuning-run").dispatchEvent(new Event("click"));
      await setImmediate();
      assert.equal(api.state().running, true);
      assert.equal(workers.length, 1);
      if (dispose) api.dispose();
      const state = api.state();
      finish(csv);
      const deadline = Date.now() + 2000;
      while (hashes < 4 && Date.now() < deadline) await setImmediate();
      assert.equal(hashes, 4, "有效日志须计算文件、精确微秒、旧毫秒和全帧 CSV 四份摘要");
      await setImmediate();
      assert.deepEqual(api.state(), state, "旧导入不能重置当前任务或覆盖状态文字");
      assert.equal(workers[0].terminated, dispose, "换源后启动的Worker不能被旧导入终止");
      if (!dispose) {
        get("tuning-source").value = "recorded-imu";
        get("tuning-source").dispatchEvent(new Event("change"));
        get("tuning-search-file").files = [{ text: async () => csv }];
        get("tuning-search-file").dispatchEvent(new Event("change"));
        const completeBy = Date.now() + 2000;
        while (hashes < 8 && Date.now() < completeBy) await setImmediate();
        await setImmediate();
        assert.match(api.state().status, /选参日志已载入：20 帧/);
        assert.equal(get("btn-tuning-run").disabled, false, "当前来源的新导入仍可启动本地对照");
      }
    } finally {
      api?.dispose();
      for (const [key, descriptor] of Object.entries(before)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
