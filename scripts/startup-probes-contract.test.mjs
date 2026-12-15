import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { writeProvenance } from "./build-provenance.mjs";
import { desktopBuild, verifyDesktopRun } from "./desktop-probe-identity.mjs";
import { assertDesktopScripts, webModuleEntry, captureStartupScripts, checkStartupScripts } from "./startup-scripts.mjs";
import { cleanupArtifactDir, testArtifactTempDir } from "./test-artifacts.mjs";

const url = "http://127.0.0.1:4173/";
test("只认可真实非空 src，忽略注释和其它属性中的伪标签", () => {
  const html = `<!-- <script> --> <SCRIPT data-src='bad' SRC = /assets/index.js type=module></SCRIPT>`;
  assertDesktopScripts(html);
  assert.equal(webModuleEntry(html, url), "assets/index.js");
  for (const attrs of ["", "data-src=x.js", "title='src=foo'", "src", "src=' '", "src='' src=foo"]) {
    const inline = `<script type=module ${attrs}>start()</script>`;
    assert.throws(() => assertDesktopScripts(html + inline), /inline scripts/);
    assert.throws(() => webModuleEntry(inline, url), /src/);
  }
});

test("冷启与重启单独判定，静态依赖不得靠上一轮补齐，动态预热可选", async () => {
  const page = Object.assign(new EventEmitter(), { waitForFunction() {}, waitForNetworkIdle() {} });
  const graph = { "assets/index.js": {}, "assets/teaching-ui-abc.js": {}, "assets/runner-abc.js": {} };
  const assets = ["workspace-ui", "doc-demos", "tools-ui", "diagnostics-ui"].map(name => `${name}-abc.js`);
  const warmups = assets.map(name => `assets/${name}`);
  const capture = paths => captureStartupScripts(page, () => {
    for (const path of paths) page.emit("request", {
      url: () => url + path, resourceType: () => "script",
      response: () => ({ status: () => 200, fromCache: () => false, fromServiceWorker: () => false }),
    });
  });
  const check = rows => checkStartupScripts(rows, url, graph, assets);
  const first = await capture(Object.keys(graph));
  assert.deepEqual(check(first), []);
  const incomplete = await capture(["assets/index.js", ...warmups]);
  assert.throws(() => check(incomplete), /缺少静态 JS/);
  const next = await capture([...Object.keys(graph), ...warmups]);
  assert.deepEqual(check(next), warmups);
  assert.equal(page.listenerCount("request"), 0);
  assert.deepEqual(check(first), []);
  assert.throws(() => check([...next, first[0]]), /重复 JS/);
  for (const path of ["assets/workspace-ui-stale.js", "assets/batch.worker-abc.js", "assets/unknown.js"]) {
    assert.throws(() => check([...first, { ...first[0], path }]), /非预期 JS/);
  }
  for (const change of [{ status: 404 }, { status: undefined }, { cached: true }, { sw: true }, { origin: "https://other.invalid" }]) {
    assert.throws(() => check([{ ...first[0], ...change }, ...first.slice(1)]));
  }
});

test("桌面探针拒绝旧源码、产物漂移、EXE 完整溯源或页面身份不符", async t => {
  const root = testArtifactTempDir("contracts", "desktop-identity-");
  t.after(() => cleanupArtifactDir(root));
  execFileSync("git", ["init", "--quiet", root]);
  const dir = join(root, "dist-desktop"), src = join(root, "index.html"), asset = join(dir, "index.html");
  mkdirSync(dir);
  writeFileSync(src, "source"); writeFileSync(asset, "dist");
  const build = writeProvenance(root, dir, { target: "desktop" });
  assert.deepEqual(desktopBuild(root), build);
  let served = build;
  t.mock.method(globalThis, "fetch", async href => {
    assert.equal(href, `${url}build-provenance.json`);
    return Response.json(served);
  });
  const check = (renderer = build) => verifyDesktopRun(root, build, new URL(url).origin, renderer);
  await check();
  for (const key of ["buildId", "distHash", "sourceDigest"]) await assert.rejects(check({ ...build, [key]: "old" }), new RegExp(key));
  served = { ...build, builtAt: "other" };
  await assert.rejects(check(), /运行 EXE/);
  writeFileSync(asset, "other");
  assert.throws(() => desktopBuild(root), /dist-desktop/);
  writeFileSync(asset, "dist"); writeFileSync(src, "other");
  assert.throws(() => desktopBuild(root), /工作树/);
});
