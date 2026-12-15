// electron-builder 会原样复制 electronDist。只读取 PE 和版本资源，不执行本地运行时。
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NtExecutable, NtExecutableResource, Resource } from "resedit";

export function checkX64(bytes, name) {
  const pe = NtExecutable.from(bytes, { ignoreCert: true });
  assert.equal(pe.newHeader.fileHeader.machine, 0x8664, `${name}: expected Windows x64 (AMD64)`);
  assert.equal(pe.newHeader.optionalHeader.magic, 0x20b, `${name}: expected PE32+`);
  return pe;
}

export function checkElectronRuntime(root) {
  const json = path => JSON.parse(readFileSync(join(root, path), "utf8"));
  const { electronDist } = json("desktop/electron-builder.json");
  const version = json("package.json").devDependencies.electron;
  assert.equal(json("node_modules/electron/package.json").version, version, "Electron 安装版本与项目锁定版本不符");
  const dir = resolve(root, electronDist);
  for (const file of ["electron.exe", "version", "resources.pak", "icudtl.dat"]) {
    const path = join(dir, file);
    assert.ok(statSync(path, { throwIfNoEntry: false })?.isFile(), `缺少 Windows x64 Electron 运行时文件 ${path}，请检查安装脚本和 ELECTRON_SKIP_BINARY_DOWNLOAD`);
  }
  // 同名 zip 的优先级高于已检查的解压目录。
  assert.ok(!existsSync(join(dir, `electron-v${version}-win32-x64.zip`)), "electronDist 含覆盖本地运行时的 zip");
  assert.equal(readFileSync(join(dir, "version"), "utf8").trim().replace(/^v/, ""), version, "Electron dist/version 不匹配");
  const pe = checkX64(readFileSync(join(dir, "electron.exe")), "electron.exe");
  const [info] = Resource.VersionInfo.fromEntries(NtExecutableResource.from(pe).entries);
  assert.ok(info, "electron.exe 缺少文件版本");
  const { fileVersionMS: ms, fileVersionLS: ls } = info.fixedInfo;
  assert.equal([ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff].join("."), `${version}.0`, "electron.exe 文件版本不匹配");
  return { dir, version, arch: "x64" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(checkElectronRuntime(resolve(import.meta.dirname, "..")));
}
