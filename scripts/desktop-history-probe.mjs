// node scripts/desktop-history-probe.mjs --exe="D:/.../Quaternion-Attitude-...-portable.exe"
// D1/D2（默认）、D4（--four）与 E3 运行时子集。现有 Windows 主机，Node 仅驱动探针，不模拟新 VM 或系统断网。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";
import { testArtifactTempDir } from "./test-artifacts.mjs";
import { desktopBuild, hashExecutable, verifyDesktopRun } from "./desktop-probe-identity.mjs";

const root = resolve(import.meta.dirname, "..");
assert.equal(process.platform, "win32");
assert.ok((process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === "--four")) && /^--exe=.+\.exe$/i.test(process.argv[2]), "请用 --exe=便携版路径");
const exe = resolve(process.argv[2].slice(6)), win = process.env.SystemRoot, system = join(win, "System32");
assert.ok(existsSync(exe) && !/-setup\.exe$/i.test(exe), "需要已打包的便携 EXE");
process.env.QUAT_TEST_ARTIFACT_MAX_AGE_MS = "0"; // 不清理其他任务。
const four = process.argv.includes("--four");
const dir = testArtifactTempDir("screenshots", four ? "desktop-four-" : "desktop-history-");
const [home, profile, temp, cwd, downloads] = ["home", "userData", "temp", "cwd", "downloads"].map(name => join(dir, name));
const env = { SystemRoot: win, WINDIR: win, SystemDrive: win.slice(0, 2), ComSpec: join(system, "cmd.exe"), PATH: `${system};${win}`,
  USERPROFILE: home, HOME: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), TEMP: temp, TMP: temp,
  APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local") };
for (const path of [profile, temp, cwd, downloads, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(path, { recursive: true });
const report = { startedAt: new Date(), exe, dir, env, cwd, profile, os: `${process.platform} ${release()} ${process.arch}`,
  scope: "本机隔离目录、子进程 PATH 无 Node、限制渲染页外连；未验新 VM、系统断网、构建或网页拆包。PNG 待人工复核。",
  runs: [], clicks: [], dialogs: [], screenshots: [], errors: [], D1: { saved: [] }, D2: { logs: [] } };
const { D1, D2 } = report;
let page, browser, child, run, expected, phase = "启动", interrupted = false;
const fail = (kind, e) => report.errors.push({ phase, kind, message: String(e?.stack ?? e) });
async function until(test, label, timeout = 30000) {
  const end = Date.now() + timeout;
  do { if (interrupted && !run?.closing) throw Error("中断"); const v = await test(); if (v) return v; await delay(100); } while (Date.now() < end);
  assert.fail(`${phase} 等待超时：${label}`);
}
const text = s => page.$eval(s, el => el.textContent);
const waitText = (s, re, timeout) => until(async () => { const t = await text(s); return re.test(t) && t; }, `${s} ${re}`, timeout);
// 暂停期间重绘尝试和提示会自行变化。保留曲线样本、摘要及全部解算数据。
const site = () => page.evaluate(() => {
  const { chartSizes, toasts, ...state } = window.attitudeDemo.experiment.site();
  return { ...state, chartSizes: chartSizes.map(({ count, cap }) => ({ count, cap })) };
});
const snapshot = async () => ({ site: await site(), ...await page.evaluate(() => {
  const e = window.attitudeDemo.experiment;
  return { config: e.config(), metrics: e.archive().run.metrics };
}) });
const ready = () => until(() => page.evaluate(() => document.readyState === "complete" && !!window.attitudeDemo?.build().buildId), "桌面构建就绪");
async function start(label) {
  phase = label; const socket = createServer().listen(0, "127.0.0.1"); await once(socket, "listening");
  const debug = socket.address().port; await new Promise(done => socket.close(done));
  const own = run = { label, debug }; report.runs.push(own);
  child = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${debug}`, "--remote-debugging-address=127.0.0.1",
    "--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"], { cwd, env, stdio: "ignore" });
  own.pid = child.pid; child.once("error", e => { own.error = e.message; });
  child.once("exit", (code, signal) => { own.exit = { code, signal }; }); child.once("close", () => { own.closed = true; });
  const endpoint = await until(async () => {
    assert.ok(!own.error && !own.exit, JSON.stringify(own));
    try { return (await (await fetch(`http://127.0.0.1:${debug}/json/version`, { signal: AbortSignal.timeout(1000) })).json()).webSocketDebuggerUrl; } catch { return false; }
  }, "便携版启动", 90000);
  assert.equal(new URL(endpoint).host, `127.0.0.1:${debug}`);
  browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null, protocolTimeout: 30000 });
  const session = await browser.target().createCDPSession();
  own.pids = (await session.send("SystemInfo.getProcessInfo")).processInfo; await session.detach();
  own.electron = own.pids.find(p => p.type === "browser")?.id; assert.ok(Number.isSafeInteger(own.electron) && own.electron > 0);
  const parent = execFileSync(join(system, "WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
    `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${own.electron}'; if ($p.CommandLine.Contains($env:PROBE_PROFILE)) { $p.ParentProcessId }`],
    { env: { ...process.env, PROBE_PROFILE: profile }, encoding: "utf8", windowsHide: true, timeout: 60000 });
  assert.equal(Number(parent.trim()), child.pid, "仅操作本次便携启动器的独立 Electron 子进程");
  page = await (await browser.waitForTarget(t => t.type() === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url()))).page();
  const origin = new URL(page.url()).origin; own.app = Number(new URL(origin).port);
  page.on("console", m => { if (m.type() === "error") fail("console.error", m.text()); });
  for (const event of ["pageerror", "error"]) page.on(event, e => fail(event, e));
  page.on("dialog", d => {
    const ok = d.type() === "confirm" && expected?.pattern.test(d.message()) && !expected.handled;
    const accept = ok ? expected.accept : own.closing && d.type() === "beforeunload";
    if (!ok && !accept) fail("意外对话框", d.message());
    report.dialogs.push({ phase, type: d.type(), message: d.message(), accept: !!accept });
    const handled = ok ? handleNative(own.electron, d.message(), accept) : accept ? d.accept() : d.dismiss();
    if (ok) expected.handled = handled;
    void handled.catch(e => fail("dialog", e));
  });
  await ready(); await page.setRequestInterception(true);
  page.on("request", r => {
    const u = new URL(r.url()), allowed = u.protocol === "data:" || (u.origin === origin && !/^\/api\/ai\/(test|advise)/.test(u.pathname));
    if (!allowed) fail("阻止非离线请求", u.origin + u.pathname);
    void (allowed ? r.continue() : r.abort()).catch(e => { if (!own.closing) fail("request", e); });
  });
  await (await page.createCDPSession()).send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await page.reload({ waitUntil: "load" }); await ready(); await page.bringToFront();
  own.build = await page.evaluate(() => window.attitudeDemo.build());
  await verifyDesktopRun(root, report.build, origin, own.build);
  assert.deepEqual(own.build, report.runs[0].build); await page.evaluate(() => window.attitudeDemo.catalogReady());
  await focusWindow();
  own.initial = await page.evaluate(() => ({ focused: document.hasFocus(), visible: !document.hidden, simTime: window.attitudeDemo.experiment.site().simTime }));
  await until(async () => (await site()).simTime > 0.2, "首屏仿真推进"); await click("#btn-pause"); assert.ok((await site()).paused);
  await click('[data-workspace="experiment"]'); await page.waitForSelector("#sec-experiments #btn-history", { visible: true });
}
const gone = pid => { try { process.kill(pid, 0); return false; } catch (e) { if (e.code !== "ESRCH") throw e; return true; } };
const released = port => new Promise((done, reject) => {
  const s = connect(port, "127.0.0.1", () => { s.destroy(); done(false); });
  s.on("error", e => e.code === "ECONNREFUSED" ? done(true) : reject(e)); s.setTimeout(1500, () => s.destroy(Error("端口检测超时")));
});
async function stop() {
  run.closing = true; await page.close({ runBeforeUnload: true });
  await until(() => run.exit && run.closed, "便携进程退出"); assert.deepEqual(run.exit, { code: 0, signal: null });
  await browser.disconnect(); page = browser = null;
  run.processesReleased = await until(() => run.pids.every(p => gone(p.id)), "Electron 进程释放");
  for (const port of [run.debug, run.app]) await until(() => released(port), `端口 ${port} 释放`);
  run.portsReleased = true; child = null;
}
// Electron 的 CDP 应答不能证明 Windows 原生弹窗已关闭。只操作本次进程中正文一致的可见按钮。
async function handleNative(pid, message, accept) {
  execFileSync(join(system, "WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName UIAutomationClient
    $root = [Windows.Automation.AutomationElement]::RootElement
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$env:PROBE_PID)
    $children = [Windows.Automation.TreeScope]::Children
    foreach ($w in $root.FindAll($children, $filter)) {
      foreach ($d in $w.FindAll($children, $filter)) {
        if ($d.Current.ClassName -ne '#32770' -or $d.Current.IsOffscreen) { continue }
        $items = $d.FindAll([Windows.Automation.TreeScope]::Descendants, $filter)
        $text = $items | Where-Object { $_.Current.AutomationId -eq 'ContentText' }
        if ($text.Current.Name -cne $env:PROBE_MESSAGE) { continue }
        $button = $items | Where-Object { $_.Current.AutomationId -eq 'CommandButton_${accept ? 1 : 2}' }
        if ($button.Current.IsEnabled -and !$button.Current.IsOffscreen -and $button.Current.Name -in ${accept ? "'确定','OK'" : "'取消','Cancel'"}) {
          $focusedOk = $false
          for ($i = 0; $i -lt 40; $i++) {
            $button.SetFocus()
            Start-Sleep -Milliseconds 50
            $focused = [Windows.Automation.AutomationElement]::FocusedElement
            if ($focused.Current.ProcessId -eq [int]$env:PROBE_PID -and $focused.Current.NativeWindowHandle -eq $button.Current.NativeWindowHandle) { $focusedOk = $true; break }
          }
          if (-not $focusedOk) { throw 'Confirmation lost focus' }
          (New-Object -ComObject WScript.Shell).SendKeys(' ')
          exit 0
        }
      }
    }
    throw 'Expected native confirmation button not found'
  `], { windowsHide: true, timeout: 8000, env: { ...process.env, PROBE_PID: String(pid), PROBE_MESSAGE: message } });
}
async function focusWindow() {
  const focused = () => page.evaluate(() => !document.hidden && document.hasFocus());
  if (await focused()) return;
  await page.bringToFront();
  execFileSync(join(system, "WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-Command", "(New-Object -ComObject WScript.Shell).AppActivate(" + run.electron + ")"], {windowsHide:true});
  await until(focused, "窗口获得焦点", 5000);
}
async function click(selector, pattern, accept = true) {
  await page.waitForSelector(`${selector}:not(:disabled)`, { visible: true, timeout: 15000 });
  await focusWindow();
  const g = await page.$eval(selector, async el => {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); await new Promise(requestAnimationFrame);
    const r = el.getBoundingClientRect(), clip = [0, 0, innerWidth, innerHeight];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p), b = p.getBoundingClientRect(), x = b.x + p.clientLeft, y = b.y + p.clientTop;
      if (s.overflowX !== "visible") { clip[0] = Math.max(clip[0], x); clip[2] = Math.min(clip[2], x + p.clientWidth); }
      if (s.overflowY !== "visible") { clip[1] = Math.max(clip[1], y); clip[3] = Math.min(clip[3], y + p.clientHeight); }
    }
    const full = r.width > 0 && r.height > 0 && r.left >= clip[0] - .5 && r.top >= clip[1] - .5 && r.right <= clip[2] + .5 && r.bottom <= clip[3] + .5;
    const points = [[r.x + r.width / 2, r.y + r.height / 2], ...[r.left + 3, r.right - 3].flatMap(x => [r.top + 3, r.bottom - 3].map(y => [x, y]))];
    return { full, clip, rect: r.toJSON(), viewport: [innerWidth, innerHeight], visible: !document.hidden, focus: document.hasFocus(),
      points: points.map(([x, y]) => ({ x, y, hit: el.contains(document.elementFromPoint(x, y)) })) };
  });
  report.clicks.push({ phase, selector, ...g }); assert.ok(g.visible && g.focus && g.full && g.points.every(p => p.hit), `${selector} ${JSON.stringify(g)}`);
  expected = pattern && { pattern, accept }; await page.mouse.click(g.points[0].x, g.points[0].y);
  if (pattern) {
    await until(() => !!expected.handled, `${selector} 确认框`, 5000);
    await expected.handled; expected = null;
    // Electron 的原生确认框关闭后，窗口焦点可能比协议应答晚一步恢复。
    await focusWindow();
  }
}
async function shot(name, selector) {
  await page.$eval(selector, el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  assert.ok(await page.evaluate(() => document.hasFocus() && !document.hidden));
  const path = join(dir, `${name}.png`); await page.screenshot({ path }); report.screenshots.push(path);
}
const rows = () => page.$$eval("#history-table tr", trs => trs.map(tr => [...tr.cells].map(c => c.textContent)));
async function history(note) {
  await click("#sec-experiments #btn-history"); await page.waitForSelector("#history-dialog[open] #history-save:enabled", { visible: true });
  if (note) {
    await click("#history-note"); await page.keyboard.sendCharacter(note); await click("#history-save");
    await until(async () => (await rows())[1]?.[1] === note, `保存 ${note}`);
  }
  return rows();
}
async function upload(name, count, ref = false) {
  const path = join(dir, name), q = ref ? ",external_ref_qw,external_ref_qx,external_ref_qy,external_ref_qz" : "";
  writeFileSync(path, `# imu=calibrated\nt_us,gyro_x_rad,gyro_y_rad,gyro_z_rad,accel_x_g,accel_y_g,accel_z_g,mx,my,mz${q}\n` +
    Array.from({ length: count }, (_, i) => `${i * 20000},0.1,0,0,0,0,-1,30,0,40${ref ? ",1,0,0,0" : ""}`).join("\n"));
  const [chooser] = await Promise.all([page.waitForFileChooser(), click("#btn-replay-import")]); await chooser.accept([path]);
  await until(async () => (await text("#replay-status")).includes(name), name);
  const info = await page.evaluate(() => window.attitudeDemo.replay.info);
  assert.ok(info.active && info.imuCalibrated && !info.applyCalibration); assert.equal(info.frames, Math.min(count, 200000));
  assert.equal(info.durationSec.toFixed(3), ((info.frames - 1) / 50).toFixed(3)); return info;
}
async function download(button, pattern) {
  await click(button); const file = await until(() => readdirSync(downloads).find(f => pattern.test(f)), `下载 ${pattern}`);
  return readFileSync(join(downloads, file), "utf8");
}
async function verifyAlgorithms() {
  const config = () => page.evaluate(() => window.attitudeDemo.experiment.config(10));
  const state = () => page.evaluate(() => window.attitudeDemo.tuning.state());
  const controls = { alpha: "comp-alpha", beta: "madg-beta", kp: "mahony-kp", ki: "mahony-ki", gyroNoiseDps: "kalman-proc", obsNoise: "kalman-obs" };
  report.D4 = [];
  const held = new Set();
  for (const [algorithm, seed] of [["kalman", 24301], ["comp", 24302], ["mahony", 24303], ["madg", 24304]]) {
    phase = `D4 ${algorithm}`;
    if (await page.$("#sec-algo.collapsed")) await click("#sec-algo .panel-toggle");
    if ((await config()).seed !== seed) {
      await click("#experiment-seed");
      await page.keyboard.down("Control"); await page.keyboard.press("KeyA"); await page.keyboard.up("Control");
      await page.keyboard.type(String(seed)); await page.keyboard.press("Enter");
      await until(async () => (await config()).seed === seed, "新一组独立种子");
    }
    const before = await config();
    await click("#btn-tuning-open");
    const field = "#tuning-estimator";
    const choices = await page.$eval(field, el => [...el.options].filter(o => !o.disabled).map(o => o.value));
    assert.ok(choices.includes(algorithm)); await click(field); await page.keyboard.press("Home");
    for (let i = 0; i < choices.indexOf(algorithm); i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter"); assert.equal(await page.$eval(field, el => el.value), algorithm);
    await click("#btn-tuning-run"); await waitText("#tuning-status", /^对照完成/, 180000);
    const grid = await state(), { search, baseline, locked } = grid.result;
    assert.equal(baseline.length, 3); assert.ok(locked && search.length && !grid.accepted);
    assert.ok(search.every(c => c.candidate.origin === "grid" && c.runs.length === 3 && c.runs.every(r => r.run.termination.reason === "completed")));
    const details = "#tuning-result .tuning-sensitivity";
    await click(`${details} summary`);
    const sensitivity = await text(`${details} summary`);
    const pairs = await page.$$eval(`${details}[open] tr`, rows => rows.slice(1).map(r => r.lastElementChild.textContent));
    assert.ok(pairs.length > 0); assert.equal(sensitivity, `参数敏感度 · 改善 ${pairs.filter(t => t.startsWith("改善")).length} 对，退化 ${pairs.filter(t => t.startsWith("退化")).length} 对`);
    await shot(`${algorithm}-grid`, `${details} summary`); assert.deepEqual(await config(), before);
    await click("#btn-tuning-verify"); await waitText("#tuning-status", /^验证完成/, 180000);
    const verified = await state(), { holdout, acceptance } = verified.result;
    const seeds = [...new Set(holdout.map(r => r.seed))];
    const evidence = { algorithm, seed, sensitivity, grid: search.length, locked, acceptance, seeds };
    report.D4.push(evidence); await shot(`${algorithm}-verified`, "#tuning-verdict");
    assert.equal(seeds.length, algorithm === "kalman" ? 8 : 2);
    for (const id of seeds) {
      assert.ok(!held.has(id) && !baseline.some(r => r.seed === id)); held.add(id);
      assert.deepEqual(holdout.filter(r => r.seed === id).map(r => r.values), [baseline[0].values, locked]);
    }
    assert.deepEqual(verified.result.search, search); assert.deepEqual(verified.result.locked, locked);
    assert.deepEqual(await config(), before); assert.ok(verified.accepted, acceptance?.reason);
    await click("#btn-tuning-apply"); await waitText("#tuning-status", /参数已应用.*已核对读回/);
    const after = structuredClone(before); Object.assign(after.estimators[algorithm].params, locked);
    assert.deepEqual(await config(), after); evidence.readback = {};
    for (const [key, value] of Object.entries(locked)) {
      const pair = await page.evaluate(id => [document.getElementById(id).valueAsNumber, document.querySelector(`[data-num="${id}"]`).valueAsNumber], controls[key]);
      assert.deepEqual(pair, [value, value]); evidence.readback[key] = pair;
    }
    const old = new Set(readdirSync(downloads)); await click("#btn-tuning-export");
    const file = await until(() => readdirSync(downloads).find(f => !old.has(f) && /^tuning-report-\d+\.json$/.test(f)), "只读报告下载");
    const path = join(downloads, file), saved = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.restore, "read-only"); assert.equal(saved.task.estimator, algorithm); assert.equal(saved.buildId, run.build.buildId);
    assert.deepEqual(saved.locked, locked); assert.ok(Number.isFinite(Date.parse(saved.review.appliedAtIso)));
    const { status, ...prior } = await state();
    const [chooser] = await Promise.all([page.waitForFileChooser(), click("#btn-tuning-import")]); await chooser.accept([path]);
    await waitText("#tuning-status", /只读报告已载入/); assert.deepEqual(await config(), after);
    const { status: loaded, ...current } = await state(); assert.deepEqual(current, prior);
    assert.match(await text("#tuning-report-view"), /只读调参报告.*不决定当前应用资格/);
    assert.match(await text("#tuning-history-application"), /已应用锁定参数，读回一致/);
    evidence.file = file; await shot(`${algorithm}-report`, "#tuning-history-close");
    await click("#tuning-history-close"); await click("#btn-tuning-close");
  }
}
const interrupt = () => { interrupted = true; fail("signal", "探针中断"); void browser?.disconnect(); };
process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
try {
  assert.ok([cwd, ...env.PATH.split(";")].every(p => !existsSync(join(p, "node.exe"))), "子进程仍可找到 Node");
  report.build = desktopBuild(root);
  report.sha256 = await hashExecutable(exe);
  if (four) {
    await start("D4 本地调参");
    await verifyAlgorithms();
    await stop();
  } else {
  await start("D1 保存");
  for (const kp of [0.5, 3.25]) {
    const archive = await page.evaluate(kp => {
      const e = window.attitudeDemo.experiment, a = e.archive(); delete a.run;
      Object.assign(a.config, { seed: 77123, scenario: "composite", initialAttitude: { kind: "random" }, solveRateHz: 125, autoCoarseAlign: false, closedLoop: false, durationSec: 4.006 });
      a.config.estimators.mahony.params.kp = kp; const result = e.importArchive(a);
      if (!result.ok || e.site().playing || e.site().simTime !== 0) throw Error(result.error ?? "未从暂停的种子起点开始");
      e.stepSimBy(2003); return e.archive();
    }, kp);
    assert.equal(archive.config.estimators.mahony.params.kp, kp); assert.equal(archive.run.metrics[0].n, 100);
    D1.saved.push(archive); D1.before = await history(`复合机动 Kp=${kp}`); await click("#history-close");
  }
  await stop(); await start("D1 重启比较"); D1.live = await snapshot(); const table = D1.after = await history();
  assert.deepEqual(table, D1.before); assert.deepEqual(table[0].slice(1), ["A", "B"]);
  assert.deepEqual(table[1].slice(1), ["复合机动 Kp=3.25", "复合机动 Kp=0.5"]);
  for (const value of [run.build.buildId, "composite / 77123", "种子随机偏差 / 125 Hz", "模拟 / 模拟真值", "0–4.006 s / 100"]) assert.ok(table.some(r => r[1] === value && r[2] === value), value);
  assert.deepEqual(await page.$$eval("#history-table .diff td", cells => cells.map(c => c.textContent)), ["estimators.mahony.params.kp", "3.25", "0.5"]);
  const metric = table.find(r => /Mahony.*RMSE.*°/.test(r[0])); assert.notEqual(metric[1], metric[2]);
  assert.deepEqual(metric.slice(1), D1.saved.map(a => { const m = a.run.metrics.find(m => m.id === "mahony"); return [m.mean, m.rmse, m.max].map(x => x.toFixed(2)).join(" / "); }).reverse());
  await shot("compare", "#history-table .diff"); await click("#history-run"); D1.rerun = await waitText("#history-status", /重跑与 A 一致/);
  D1.rerunTable = await rows(); assert.deepEqual(await snapshot(), D1.live); D1.unchanged = true; await shot("rerun", "#history-status");
  await click("#history-close"); await click("#btn-pause"); assert.ok((await site()).playing); await history();
  await click("#history-restore", /恢复 A.*暂停/); await page.waitForSelector("#history-dialog[open]", { hidden: true });
  D1.restored = await site(); assert.ok(D1.restored.paused && !D1.restored.playing && !D1.restored.simTime && !D1.restored.logRows);
  assert.deepEqual(await page.evaluate(t => window.attitudeDemo.experiment.config(t), D1.saved[1].config.durationSec), D1.saved[1].config);

  phase = "D2 长日志与未保存数据"; await click("#raw-record-toggle");
  if (await page.$("#sec-scenario.collapsed")) await click("#sec-scenario .panel-toggle");
  D2.long = await upload("long.csv", 200003); D2.counts = await text("#replay-counts");
  assert.match(D2.counts, /读取\s*200003\b.*保留\s*200000\b.*丢弃\s*3\b.*有效.*0–3999\.980 s/); await shot("long", "#replay-counts");
  await click("#btn-tuning-open"); await click("#btn-tuning-use-replay"); D2.truncated = await waitText("#tuning-status", /截断.*分段/); await click("#btn-tuning-close");
  const record = async n => {
    await click("#btn-pause"); await until(async () => (await site()).rawRows >= n, "全帧采集"); await click("#btn-pause");
    // 此夹具从第一帧启用全帧记录，等面板的节流刷新追上播放器再拍暂停快照。
    return until(async () => { const s = await site(); return s.paused && s.replayIdx === s.rawRows && s; }, "面板与记录帧数一致");
  };
  const recorded = D2.recorded = await record(10); assert.ok(recorded.paused && recorded.replayRunning);
  await shot("before-reset", "#btn-reset");
  await click("#btn-reset", /全帧.*尚未导出/, false); D2.cancelled = await site(); assert.deepEqual(D2.cancelled, recorded);
  await shot("cancel-reset", "#btn-export");
  await click("#btn-export"); await click('input[name="export-scope"][value="raw"]');
  await shot("raw-export", "#export-count");
  const csv = await download("#export-confirm", /raw-imu.*\.csv$/); assert.match(csv, /# imu=calibrated/);
  const samples = csv.split(/\r?\n/).filter(s => /^\d/.test(s)); assert.equal(D2.exported = samples.length, recorded.rawRows);
  assert.deepEqual(samples[0].split(",").slice(1).map(Number), [5.729578, 0, 0, 0, 0, -9.80665, 30, 0, 40]);
  await record(recorded.rawRows + 5); await click("#btn-replay-stop", /全帧.*尚未导出/); D2.cleared = await site();
  assert.ok(!D2.cleared.replayRunning && D2.cleared.rawRows === 0); if (await page.$("#raw-record-toggle:checked")) await click("#raw-record-toggle");
  await click("#btn-export"); await page.waitForSelector("#export-pending button");
  const pending = await download("#export-pending button", /previous-imu.*\.csv$/);
  assert.match(pending, /# imu=calibrated/); assert.ok(pending.split(/\r?\n/).filter(s => /^\d/.test(s)).length > D2.exported);
  await click("#export-pending button"); await click("#export-cancel");
  for (const ref of [false, true]) {
    const name = ref ? "external.csv" : "no-ref.csv"; phase = `D2 ${name}`;
    const log = { name, info: await upload(name, 101, ref) }; D2.logs.push(log);
    if ((await site()).paused) await click("#btn-pause");
    await until(async () => (await site()).replayIdx === 101, "短日志播完");
    if (!(await site()).paused) await click("#btn-pause");
    await click("#btn-tuning-open"); await click("#btn-tuning-use-replay", ref ? /替换选参数据/ : undefined);
    log.status = await waitText("#tuning-log-status", ref ? /external\.csv.*含参考列/ : /no-ref\.csv.*无姿态参考/);
    assert.match(log.status, /101 帧.*ms.*°\/s.*m\/s².*μT.*已校准.*不再校准/);
    assert.ok(await page.$('#tuning-source option[value="recorded-imu"]:checked')); assert.ok(await page.$('#tuning-evaluation option[value="diagnostic"]:checked'));
    assert.ok(await page.$('#tuning-evaluation option[value="physical"]:disabled')); assert.equal(await page.$eval("#tuning-truth-confirm", e => e.checkVisibility()), ref);
    if (ref) await click("#tuning-truth-confirm"); // 仅合成且逐帧对齐的外部参考正例。
    await click("#btn-tuning-run"); await waitText("#tuning-status", /对照完成/);
    const { result, accepted } = await page.evaluate(() => window.attitudeDemo.tuning.state());
    assert.equal(log.evaluation = result.evaluation, ref ? "physical" : "diagnostic"); assert.ok(!accepted && result.baseline.length && result.search.length);
    for (const { run: r } of [...result.baseline, ...result.search.flatMap(c => c.runs)]) {
      assert.equal(r.recordedStats.reference, ref ? "external" : "none"); assert.equal(r.recordedStats.consumedFrames, 101);
      if (ref) assert.ok(r.metrics.some(m => m.n && Number.isFinite(m.steadyRmse))); else assert.deepEqual(r.metrics, []);
    }
    log.baseline = result.baseline[0].run.recordedStats; log.verdict = await text("#tuning-result");
    if (!ref) { assert.match(log.verdict, /没有物理真值/); assert.doesNotMatch(log.verdict, /RMSE/); await shot("diagnostic", "#tuning-verdict"); }
    await click("#btn-tuning-close");
  }
  D2.before = await history("外部参考日志"); await click("#history-close"); await stop(); await start("D1/D2 重启查看日志报告");
  const live = await snapshot(); D2.after = await history(); assert.deepEqual(D2.after, D2.before);
  assert.equal(D2.after[1][1], "外部参考日志"); assert.ok(D2.after.some(r => /缺少.*external\.csv/.test(r[1])) && D2.after.some(r => /离线回放.*外部参考/.test(r[1])));
  assert.ok(await page.$("#history-run:disabled")); await shot("missing-log", "#history-status");
  const saved = JSON.parse(await download("#history-export", /history.*\.json$/)); assert.equal(saved.restore, "read-only");
  assert.equal(saved.archive.run.reference, "external"); assert.ok(saved.archive.run.metrics.some(m => m.n > 0)); assert.match(saved.notes.join(" "), /原日志未内嵌.*external\.csv/);
  assert.deepEqual(await snapshot(), live); await click("#history-close"); await stop();
  }
  assert.deepEqual(desktopBuild(root), report.build, "验收结束时桌面构建发生变化");
  assert.equal(await hashExecutable(exe), report.sha256, "验收期间便携版 EXE 发生变化");
} catch (e) { fail("probe", e); console.error(phase, e); if (page && !page.isClosed()) await page.screenshot({path:join(dir,"failure.png")}).catch(()=>{}); }
finally {
  if (child?.pid && !run.exit) {
    try { await stop(); } catch (e) { fail("close", e); }
    if (!run.exit) try { run.forced = true; execFileSync(join(system, "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { timeout: 15000 }); } catch (e) { fail("cleanup", e); }
  }
  await browser?.disconnect().catch(e => fail("disconnect", e));
  report.finishedAt = new Date(); report.outcome = report.errors.length ? "fail" : "pass";
  writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n"); console.log(report.outcome, dir);
  if (report.errors.length) process.exitCode = 1;
}
