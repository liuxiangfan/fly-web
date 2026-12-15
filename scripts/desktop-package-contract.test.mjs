import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { NtExecutable, NtExecutableResource, Resource } from "resedit";
import { checkElectronRuntime } from "./desktop-runtime-check.mjs";
import { checkDistributables } from "./desktop-package-check.mjs";
import { testArtifactTempDir, cleanupArtifactDir } from "./test-artifacts.mjs";

const sevenZip = createRequire(import.meta.url).resolve("electron-winstaller/vendor/7z.exe");
const execFileSync = childProcess.execFileSync;
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const current = ["portable", "setup"].map(kind => `Quaternion-Attitude-${version}-win-x64-${kind}.exe`);
const stale = current.map(name => name.replace(`-${version}-`, "-0.2.0-"));
const namesError = /exact current-version x64 portable and setup required/;
const appExe = "Quaternion Attitude.exe";

function exeFixture(machine = 0x8664, version = "45.6.1") {
  const exe = NtExecutable.createEmpty(false, false);
  exe.newHeader.fileHeader.machine = machine;
  const resources = NtExecutableResource.from(exe);
  const info = Resource.VersionInfo.createEmpty();
  info.setFileVersion(version);
  info.outputToResourceEntries(resources.entries);
  resources.outputResource(exe);
  return Buffer.from(exe.generate());
}

test("desktop:pack 先校验本地 Electron，拒绝缺件、错误版本及非 x64 运行时", t => {
  const project = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(project.scripts["desktop:pack"], /^node scripts\/desktop-runtime-check\.mjs && npm run build:desktop && electron-builder .*--win --x64 && npm run desktop:package-check$/);
  const root = testArtifactTempDir("contracts", "desktop-runtime-");
  t.after(() => cleanupArtifactDir(root));
  const pkg = join(root, "node_modules/electron"), dist = join(pkg, "dist"), exe = join(dist, "electron.exe");
  mkdirSync(dist, { recursive: true });
  mkdirSync(join(root, "desktop"));
  writeFileSync(join(root, "desktop/electron-builder.json"), JSON.stringify({ electronDist: "node_modules/electron/dist" }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { electron: "45.6.1" } }));
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "45.6.1" }));
  for (const file of ["resources.pak", "icudtl.dat"]) writeFileSync(join(dist, file), "fixture");
  const check = () => checkElectronRuntime(root);
  assert.throws(check, /缺少.*electron\.exe/);
  writeFileSync(exe, exeFixture());
  assert.throws(check, /缺少.*version/);
  writeFileSync(join(dist, "version"), "45.6.0");
  assert.throws(check, /dist\/version/);
  writeFileSync(join(dist, "version"), "45.6.1\n");
  assert.deepEqual(check(), { dir: dist, version: "45.6.1", arch: "x64" });
  for (const machine of [0xaa64, 0x14c]) {
    writeFileSync(exe, exeFixture(machine));
    assert.throws(check, /expected Windows x64/);
  }
  writeFileSync(exe, exeFixture(0x8664, "45.6.0"));
  assert.throws(check, /electron\.exe 文件版本/);
  writeFileSync(exe, "bad PE");
  assert.throws(check);
});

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
  const payloads = {}, x64 = exeFixture(), arm64 = exeFixture(0xaa64);
  for (const state of ["good", "changed", "missing", "arm64", "no-exe"]) {
    const source = join(taskDir, state);
    mkdirSync(join(source, "resources"), { recursive: true });
    writeFileSync(join(source, "resources", state === "missing" ? "other.asar" : "app.asar"),
      state === "changed" ? Buffer.from("outdated packaged asar bytes") : reference);
    if (state !== "no-exe") writeFileSync(join(source, appExe), state === "arm64" ? arm64 : x64);
    payloads[state] = join(taskDir, `${state}.7z`);
    execFileSync(sevenZip, ["a", "-t7z", payloads[state], ...readdirSync(source)], { cwd: source, stdio: "pipe" });
  }
  const release = join(taskDir, "release"), unpackedExe = join(release, "win-unpacked", appExe);
  mkdirSync(join(release, "win-unpacked"), { recursive: true });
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
  writeFileSync(unpackedExe, arm64);
  assert.throws(() => checkDistributables(release, version, archive), /expected Windows x64/);
  writeFileSync(unpackedExe, x64);
  const result = checkDistributables(release, version, archive);
  assert.deepEqual(result.map(item => item.path), current.map(name => join(release, name)));
  for (const item of result) {
    assert.equal(item.appExeSha256, createHash("sha256").update(x64).digest("hex"));
    assert.equal(item.appAsarSha256, createHash("sha256").update(reference).digest("hex"));
    assert.equal(item.sha256, createHash("sha256").update(readFileSync(item.path)).digest("hex"));
  }
  assert.deepEqual(readdirSync(contractsRoot), []);
  for (const name of current) {
    const path = join(release, name);
    for (const [state, reason] of Object.entries({ changed: /distribution app.asar differs from win-unpacked/,
      missing: /ENOENT/, broken: /corrupt NSIS fixture/, arm64: /distribution EXE differs from checked x64/, "no-exe": /ENOENT/ })) {
      selected.set(path, state);
      assert.throws(() => checkDistributables(release, version, archive), reason);
      assert.deepEqual(readdirSync(contractsRoot), [], `cleanup after ${name}: ${state}`);
    }
    selected.set(path, "good");
  }
});
