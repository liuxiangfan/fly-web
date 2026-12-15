import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { extractFile, listPackage } from "@electron/asar";
import { sourceDigest } from "./source-digest.mjs";
import { distHashOf, readProvenance } from "./build-provenance.mjs";
import { testArtifactTempDir, cleanupArtifactDir } from "./test-artifacts.mjs";
import { checkX64 } from "./desktop-runtime-check.mjs";

const root = resolve(import.meta.dirname, "..");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function checkDistributables(releaseDir, version, archive) {
  const packages = readdirSync(releaseDir).filter(name => /^Quaternion-Attitude-.*-(portable|setup)\.exe$/.test(name)).sort();
  const expected = ["portable", "setup"].map(kind => `Quaternion-Attitude-${version}-win-x64-${kind}.exe`);
  assert.deepEqual(packages, expected, "exact current-version x64 portable and setup required");
  const reference = readFileSync(archive);
  // NSIS 启动器可为 32 位，平台取决于真正运行应用的内部 EXE。
  const { productName } = JSON.parse(readFileSync(join(root, "desktop/electron-builder.json"), "utf8"));
  const exe = `${productName}.exe`;
  const unpacked = readFileSync(join(releaseDir, "win-unpacked", exe));
  checkX64(unpacked, exe);
  const appExeSha256 = sha256(unpacked);
  // electron-winstaller is already supplied by electron-builder. Its full 7-Zip supports NSIS;
  // builder's 7za toolset does not, and resolving that toolset may download it.
  const sevenZip = createRequire(import.meta.url).resolve("electron-winstaller/vendor/7z.exe");
  return packages.map(name => {
    const path = join(releaseDir, name);
    assert.ok(statSync(path).isFile(), `distribution is not a file: ${name}`);
    const taskDir = testArtifactTempDir("contracts", "desktop-package-");
    try {
      const outer = join(taskDir, "nsis"), inner = join(taskDir, "payload");
      mkdirSync(outer);
      mkdirSync(inner);
      // Current x64 portable.nsi and extractAppPackage.nsh both embed this nested payload.
      // Extract only exact members, flattening paths; never launch the EXE or extracted code.
      const extract = (input, type, members, output) => execFileSync(sevenZip,
        ["e", `-t${type}`, input, ...members, `-o${output}`, "-spd", "-y", "-bd"],
        { cwd: root, stdio: "pipe", windowsHide: true, timeout: 120000 });
      extract(path, "Nsis", ["$PLUGINSDIR\\app-64.7z"], outer);
      extract(join(outer, "app-64.7z"), "7z", ["resources\\app.asar", exe], inner);
      const packaged = readFileSync(join(inner, "app.asar"));
      assert.ok(packaged.equals(reference), `distribution app.asar differs from win-unpacked: ${name}`);
      assert.equal(sha256(readFileSync(join(inner, exe))), appExeSha256, `distribution EXE differs from checked x64 win-unpacked: ${name}`);
      return { path, bytes: statSync(path).size, sha256: sha256(readFileSync(path)), appAsarSha256: sha256(packaged), appExeSha256 };
    } finally {
      cleanupArtifactDir(taskDir);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const archive = join(root, "release-desktop/win-unpacked/resources/app.asar");
  const files = listPackage(archive).map(name => name.replaceAll("\\", "/").replace(/^\//, ""));
  const expected = ["desktop/main.mjs", "desktop/host.mjs", "desktop/profile-store.mjs", "desktop/study-store.mjs", "desktop/preload.cjs", "scripts/tuning-ai-server.mjs", "package.json"];
  const walk = dir => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);
  expected.push(...walk("dist-desktop"));
  const directories = new Set(expected.flatMap(file => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  assert.deepEqual(files.filter(name => !directories.has(name)).sort(), [...expected].sort(), "package file allowlist");
  for (const file of expected.filter(name => name !== "package.json")) {
    assert.ok(extractFile(archive, join(file)).equals(readFileSync(join(root, file))), `packaged bytes differ: ${file}`);
  }
  const metadata = JSON.parse(extractFile(archive, "package.json").toString());
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(metadata.main, "desktop/main.mjs");
  assert.equal(metadata.version, version, "packaged version differs from package.json");
  const provenance = readProvenance(join(root, "dist-desktop"));
  assert.equal(provenance.target, "desktop");
  assert.equal(provenance.sourceDigest, sourceDigest(root).digest);
  assert.equal(provenance.distHash, distHashOf(join(root, "dist-desktop")));
  const packages = checkDistributables(join(root, "release-desktop"), version, archive);
  console.log(JSON.stringify({ passed: true, buildId: provenance.buildId, sourceDigest: provenance.sourceDigest,
    packagedFiles: expected.length, packages,
  }, null, 2));
}
