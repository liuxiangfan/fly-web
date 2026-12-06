import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "vite";
import { ShaderChunk } from "three";

const { config } = await loadConfigFromFile({ command: "build", mode: "production" });
const plugin = config.plugins.find(item => item.name === "compact-three-glsl");
const modulePath = fileURLToPath(new URL("../node_modules/three/build/three.module.js", import.meta.url));
const source = readFileSync(modulePath, "utf8");
const compiled = plugin.transform(source, modulePath.replaceAll("\\", "/"));
const literals = text => new Map([...text.matchAll(/^((?:var|const) ([\w$]+) = )(".*");$/gm)].map(match => [match[2], JSON.parse(match[3])]));
const before = literals(source), after = literals(compiled);
const chunks = new Set(Object.values(ShaderChunk));
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, match => match.replace(/[^\r\n]/g, " "));
const tokens = text => stripComments(text).match(/[A-Za-z_]\w*|0[xX][\da-fA-F]+[uU]?|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[uUfF]?|<<=|>>=|\+\+|--|&&|\|\||\^\^|<=|>=|==|!=|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|\S/g) ?? [];
const directives = text => stripComments(text).split("\n").map(line => line.trim()).filter(line => line.startsWith("#"));

test("生产 ShaderChunk 的运算 token、预处理指令与循环展开边界保持一致", () => {
  const checked = new Set();
  let changed = 0;
  const unroll = /#pragma unroll_loop_start\s+for\s*\(\s*int\s+i\s*=\s*(\d+)\s*;\s*i\s*<\s*(\d+)\s*;\s*i\s*\+\+\s*\)\s*{([\s\S]+?)}\s+#pragma unroll_loop_end/g;
  const resolveCounts = text => text.replace(/NUM_[A-Z_]+/g, "2");
  for (const [name, original] of before) {
    if (!chunks.has(original)) continue;
    const compact = after.get(name);
    assert.deepEqual(tokens(compact), tokens(original), `${name}: token`);
    assert.deepEqual(directives(compact), directives(original), `${name}: directive`);
    assert.equal([...resolveCounts(compact).matchAll(unroll)].length, [...resolveCounts(original).matchAll(unroll)].length, `${name}: unroll`);
    checked.add(original);
    if (compact !== original) changed++;
  }
  assert.deepEqual(checked, chunks);
  assert.ok(changed > 0);
});

test("只替换当前 Three 模块内已知的完整 shader 字面量", () => {
  for (const [name, original] of before) if (!chunks.has(original)) assert.equal(after.get(name), original, name);
  const code = 'const untouched = "float x = 1.0;";';
  assert.equal(plugin.transform(code, modulePath.replaceAll("\\", "/")), code);
  assert.equal(plugin.transform(source, "/application/custom-shader.js"), undefined);
});
