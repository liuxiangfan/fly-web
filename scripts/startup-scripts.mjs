import assert from "node:assert/strict";
import { parse } from "parse5";

function scriptTags(html) {
  const tags = [];
  function visit(node) {
    if (node.tagName === "script") tags.push(Object.fromEntries(node.attrs.map(({ name, value }) => [name, value])));
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content);
  }
  visit(parse(html));
  return tags;
}

export function assertDesktopScripts(html) {
  for (const { src } of scriptTags(html)) {
    assert.ok(src?.trim(), "desktop: inline scripts cannot run under the host policy");
  }
}

export function webModuleEntry(html, url) {
  const entries = scriptTags(html).filter(tag => tag.type?.toLowerCase() === "module");
  assert.equal(entries.length, 1, "应有唯一网页模块入口");
  assert.ok(entries[0].src?.trim(), "网页模块入口缺少 src");
  const entry = new URL(entries[0].src, url);
  assert.equal(entry.origin, new URL(url).origin);
  return entry.pathname.slice(1);
}

// 每轮独立收集，连没有响应的请求也必须参与核对。空闲预热取决于调度，不要求每轮都发生。
export async function captureStartupScripts(page, navigate) {
  const requests = [];
  const capture = request => {
    const url = new URL(request.url());
    if (request.resourceType() === "script" || /\.m?js$/i.test(url.pathname)) requests.push(request);
  };
  page.on("request", capture);
  try {
    await navigate();
    await page.waitForFunction(() => !!window.attitudeDemo?.build().buildId);
    await page.waitForNetworkIdle({ idleTime: 650 });
  } finally { page.off("request", capture); }
  return requests.map(request => {
    const url = new URL(request.url()), response = request.response();
    return { path: url.pathname.slice(1), origin: url.origin, status: response?.status(), cached: response?.fromCache(), sw: response?.fromServiceWorker() };
  });
}

export function checkStartupScripts(requests, url, graph, assets) {
  const expected = new Set(Object.keys(graph));
  const warmups = new Set(assets.filter(name => /^(?:doc-demos|diagnostics-ui|tools-ui|workspace-ui|teaching-ui)-[\w-]+\.js$/.test(name)).map(name => `assets/${name}`));
  const seen = new Set();
  for (const { path, origin, status, cached, sw } of requests) {
    assert.equal(origin, new URL(url).origin, `非同源 JS：${path}`);
    assert.ok(!seen.has(path), `重复 JS 请求：${path}`);
    seen.add(path);
    assert.ok(expected.has(path) || warmups.has(path), `非预期 JS 请求：${path}`);
    assert.ok(status === 200 && cached === false && sw === false, `JS 未直接从服务成功加载：${path}`);
  }
  assert.deepEqual([...expected].filter(path => !seen.has(path)), [], "本轮缺少静态 JS");
  return [...seen].filter(path => !expected.has(path));
}
