import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { readProvenance } from "./build-provenance.mjs";
import { captureIdentity } from "./served-build.mjs";

export function desktopBuild(root) {
  const dir = join(root, "dist-desktop"), build = readProvenance(dir);
  assert.equal(build?.target, "desktop", "须备有对应便携版的桌面构建溯源");
  const { sourceDigest, distHash } = captureIdentity(root, dir);
  assert.equal(build.sourceDigest, sourceDigest, "桌面构建与当前工作树源码不一致");
  assert.equal(build.distHash, distHash, "桌面构建与 dist-desktop 实际内容不一致");
  assert.equal(build.buildId, `${sourceDigest.slice(0, 12)}-${distHash}`, "桌面 buildId 与摘要不一致");
  return build;
}

export async function hashExecutable(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyDesktopRun(root, expected, origin, renderer) {
  assert.deepEqual(desktopBuild(root), expected, "探针运行期间桌面构建发生变化");
  const response = await fetch(`${origin}/build-provenance.json`, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, "便携版构建溯源 HTTP 状态");
  assert.deepEqual(await response.json(), expected, "运行 EXE 的构建溯源与 dist-desktop 不一致");
  for (const key of ["buildId", "sourceDigest", "distHash"]) assert.equal(renderer[key], expected[key], `便携版页面 ${key}`);
}
