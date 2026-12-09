import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { checkDistributables } from "./desktop-package-check.mjs";
import { testArtifactTempDir, cleanupArtifactDir } from "./test-artifacts.mjs";

const sevenZip = createRequire(import.meta.url).resolve("electron-winstaller/vendor/7z.exe");
const execFileSync = childProcess.execFileSync;
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const current = ["portable", "setup"].map(kind => `Quaternion-Attitude-${version}-win-x64-${kind}.exe`);
const stale = current.map(name => name.replace(`-${version}-`, "-0.2.0-"));
const namesError = /exact current-version x64 portable and setup required/;

test("分发名称必须恰好是当前版本的 x64 portable 与 setup", () => {
  const taskDir = testArtifactTempDir("contracts", "desktop-package-names-");
  try {
    const cases = [
      [], current.slice(0, 1),
      stale,
      [current[0], stale[0]],
      [current[0], current[1].replace("x64", "arm64")],
      [...current, stale[0]],
    ];
    for (const [index, names] of cases.entries()) {
      const release = join(taskDir, String(index));
      mkdirSync(release);
      for (const name of names) writeFileSync(join(release, name), "fixture");
      assert.throws(() => checkDistributables(release, version, join(taskDir, "unused.asar")), namesError);
    }
  } finally { cleanupArtifactDir(taskDir); }
});

test("嵌套载荷逐字节绑定：两包成功、任一篡改或缺件失败，所有现场均清理", t => {
  const taskDir = testArtifactTempDir("contracts", "desktop-package-payload-");
  const contractsRoot = join(taskDir, "temporary", "contracts");
  const originalRoot = process.env.QUAT_TEST_ARTIFACT_ROOT;
  process.env.QUAT_TEST_ARTIFACT_ROOT = join(taskDir, "temporary");
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (originalRoot === undefined) delete process.env.QUAT_TEST_ARTIFACT_ROOT;
    else process.env.QUAT_TEST_ARTIFACT_ROOT = originalRoot;
    cleanupArtifactDir(taskDir);
  });
  const reference = Buffer.from("current checked asar bytes");
  const archive = join(taskDir, "reference.asar");
  writeFileSync(archive, reference);
  const payloads = {};
  for (const state of ["good", "changed", "missing"]) {
    const source = join(taskDir, state);
    mkdirSync(join(source, "resources"), { recursive: true });
    writeFileSync(join(source, "resources", state === "missing" ? "other.asar" : "app.asar"),
      state === "changed" ? Buffer.from("outdated packaged asar bytes") : reference);
    payloads[state] = join(taskDir, `${state}.7z`);
    execFileSync(sevenZip, ["a", "-t7z", payloads[state], "resources"], { cwd: source, stdio: "pipe" });
  }
  const release = join(taskDir, "release");
  mkdirSync(release);
  const selected = new Map(current.map(name => [join(release, name), "good"]));
  for (const name of current) writeFileSync(join(release, name), "NSIS boundary fixture; never executable");
  writeFileSync(join(release, "unrelated.blockmap"), "ignored");
  // No product packages exist. Stub only the NSIS container boundary; the inner 7z
  // extraction uses the real offline tool, including exact member selection.
  t.mock.method(childProcess, "execFileSync", (tool, args, options) => {
    assert.equal(tool, sevenZip);
    assert.equal(args[0], "e");
    assert.ok(!options.cwd.startsWith(taskDir), "never execute tools from extracted directories");
    const output = args.find(arg => arg.startsWith("-o")).slice(2);
    assert.deepEqual(readdirSync(output), [], "each extraction gets a fresh directory");
    if (args[1] === "-tNsis") {
      assert.equal(args[3], "$PLUGINSDIR\\app-64.7z");
      const state = selected.get(args[2]);
      assert.ok(state, "both actual distribution paths must be inspected");
      if (state === "broken") throw new Error("corrupt NSIS fixture");
      copyFileSync(payloads[state], join(output, "app-64.7z"));
      return Buffer.alloc(0);
    }
    return execFileSync(tool, args, options);
  });
  syncBuiltinESMExports();
  const result = checkDistributables(release, version, archive);
  assert.deepEqual(result.map(item => item.path), current.map(name => join(release, name)));
  for (const item of result) {
    assert.equal(item.appAsarSha256, createHash("sha256").update(reference).digest("hex"));
    assert.equal(item.sha256, createHash("sha256").update(readFileSync(item.path)).digest("hex"));
  }
  assert.deepEqual(readdirSync(contractsRoot), []);
  for (const name of current) {
    const path = join(release, name);
    for (const state of ["changed", "missing", "broken"]) {
      selected.set(path, state);
      assert.throws(() => checkDistributables(release, version, archive),
        state === "changed" ? /distribution app.asar differs from win-unpacked/ : state === "broken" ? /corrupt NSIS fixture/ : /ENOENT/);
      assert.deepEqual(readdirSync(contractsRoot), [], `cleanup after ${name}: ${state}`);
    }
    selected.set(path, "good");
  }
});
