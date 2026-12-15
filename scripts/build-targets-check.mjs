import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { readProvenance, distHashOf } from "./build-provenance.mjs";
import { sourceDigest } from "./source-digest.mjs";
import { assertDesktopScripts } from "./startup-scripts.mjs";

const root = resolve(import.meta.dirname, "..");
const source = sourceDigest(root);
const reports = [];
for (const target of ["web", "desktop"]) {
  const dir = join(root, target === "web" ? "dist" : "dist-desktop");
  const provenance = readProvenance(dir);
  assert.equal(provenance?.target, target, `${target}: target`);
  assert.equal(provenance.sourceDigest, source.digest, `${target}: source identity`);
  assert.equal(provenance.distHash, distHashOf(dir), `${target}: artifact identity`);
  const html = readFileSync(join(dir, "index.html"), "utf8");
  if (target === "desktop") assertDesktopScripts(html);
  const assets = readdirSync(join(dir, "assets"));
  const scripts = assets.filter(name => name.endsWith(".js"));
  const js = scripts.map(name => readFileSync(join(dir, "assets", name), "utf8")).join("\n");
  const tuning = assets.filter(name => /^tuning[.-]/.test(name));
  assert.equal(/id=["']?btn-tuning-open[\s"'>]/.test(html), target === "desktop", `${target}: launcher`);
  assert.equal(/id=["']?tuning-workbench[\s"'>]/.test(html), target === "desktop", `${target}: workbench`);
  assert.equal(/id=["']?ai-profile[\s"'>]/.test(html), target === "desktop", `${target}: named service settings`);
  assert.equal(/\/api\/ai\//.test(js), target === "desktop", `${target}: AI client`);
  assert.equal(/serviceWorker\.register\(/.test(js), target === "web", `${target}: service worker registration`);
  if (target === "web") assert.deepEqual(tuning, [], "web must exclude dedicated tuning artifacts");
  else for (const prefix of ["tuning.worker-", "tuning-core-", "tuning-ui-"]) {
    assert.ok(tuning.some(name => name.startsWith(prefix)), `desktop missing ${prefix}`);
  }
  for (const prefix of ["batch.worker-", "comparison.worker-", "worker-core-"]) {
    assert.ok(scripts.some(name => name.startsWith(prefix)), `${target}: shared experiment ${prefix}`);
  }
  reports.push({ target, buildId: provenance.buildId, tuningArtifacts: tuning, jsFiles: scripts.length });
}
assert.notEqual(reports[0].buildId, reports[1].buildId, "target artifacts must have distinct identities");
console.log(JSON.stringify({ passed: true, sourceDigest: source.digest, targets: reports }, null, 2));
