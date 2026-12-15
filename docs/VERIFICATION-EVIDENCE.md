# 验证证据与证明边界

> 文档定位（2026-11-18 整理）：本页是**证据使用规则 + 历史验证记录索引**。以下 v0.2.0 验收详情属于 2026-11-07 的旧构建，不表示当前源码已经通过同样验收。
> **证据的当前状态以机器索引的 current 条目为准**：[`generated/evidence-manifest.json`](generated/evidence-manifest.json)。下文“当前候选”指各记录当时的候选。项目现状见 [项目状态](PROJECT-STATE.md)，第五次教学评估见 [教学复核](TEACHING-REVIEW-FIFTH-2026-11-19.md)。
> 新代码／新构建必须重新采集并登记，不得将下列旧摘要、报告路径、像素或 CI 结果贴到新版本。历史细节继续保留，不能删除来伪造“当前通过”。

## v1.0.0 正式版发布

2026-12-15，v1.0.0 由 [PR #14](https://github.com/liuxiangfan/fly-web/pull/14) 合入 `master`，合并提交 `33d71c0d472db51ea697e0b1f1a5490a3ea8d03b`。正式 [v1.0.0 Release](https://github.com/liuxiangfan/fly-web/releases/tag/v1.0.0) 已创建并回下载核对附件。

| 范围 | 实测与证据 |
|---|---|
| PR CI | [CI 49543705846](https://github.com/liuxiangfan/fly-web/actions/runs/49543705846) 的 gate、应用 108/108、设备 21/21 全部通过，零失败、零跳过、零非计划重启；[完整验证 49543705936](https://github.com/liuxiangfan/fly-web/actions/runs/49543705936) 129/129 通过。下载的结构化报告确认两片均对应 `3eacf23ac371-7022993951349507`。 |
| 生产部署 | [部署 49547519657](https://github.com/liuxiangfan/fly-web/actions/runs/49547519657) 的 verify、deploy、自动部署后 smoke 与完整套件 129/129 全部通过。下载的 postdeploy 报告与线上 `/build-provenance.json` 确认提交 `33d71c0d472db51ea697e0b1f1a5490a3ea8d03b`、构建 `3eacf23ac371-a693b27aef2860a8`、源码摘要 `3eacf23ac371e4b4d35602f46fe96ea1`（161 文件）；本机独立 postdeploy smoke 同样通过（HTTP 200、时钟推进、五行评测、Canvas、控制台错误 0）。 |
| 合并提交干净重建 | 在独立 worktree 以合并提交干净检出（依赖复用锁文件一致的已安装目录），`tsc`、`npm run check`、`npm run build`、19 项预算、5 条教材复算、双端隔离、桌面宿主 32/32、`desktop:pack`（53 个应用文件）通过。网页构建与线上一致 `3eacf23ac371-a693b27aef2860a8`；桌面构建 `3eacf23ac371-52f4f09eaca98187`。重新采集体积报告（13 个 JS，raw 1013385 B，gzip 316765 B）与隔离性能报告（40 次输入 p95 3.16 ms，批量定时器 p95 39.7 ms，取消请求到停止 76 ms），`evidence:verify` 严格校验通过。 |
| 便携版与 Release | 从合并提交重建的未签名 `Quaternion-Attitude-1.0.0-win-x64-portable.exe` 为 111604082 B，Windows 版本资源 `1.0.0`，SHA-256 `3e00cf25ecbc9dd8548828129b000e29f04512c6fbf43e1e0ec8bcd792a643a1`；包内 `app.asar` SHA-256 `4204cbac94134fdfeaa1ae72d39ef485bd8add8411d2f511426299eaae3aca8b`。Release 附件仅含该便携 EXE 与 `SHA256SUMS.txt`，回下载复算哈希与上传值一致，标签指向合并提交。 |
| 便携版最终运行 | `screenshots/desktop-history-KZxetx/report.json`（8 图、61 次点击、3 次正常退出）、`desktop-four-jKr3tE/report.json`（四算法各 12 个候选，应用读回一致）、`desktop-use-J9hoNS/desktop-use-probe.json`（22 项、17 图、3 次退出）、`visual/desktop-smoke-3e1Zhy/summary.json`（9 组、11 图）均通过且对应最终 EXE SHA-256。 |
| 测试时序修正 | 合并提交上的 `browser-smoke` 在慢速 runner 上曾因固定睡眠等待回看帧出现用例失败；已改为在限定时间内等待回看帧/新帧后再断言。桌面历史探针也改为按实际暂停状态控制短日志回放、重试原生确认框焦点并放宽 PowerShell 查询超时；修正已随回填提交纳入仓库。本机并发运行性能与完整冒烟时曾出现一次复盘导航时序断言失败，隔离重跑应用 108/108、设备 21/21 通过；合并提交的 CI 完整套件 129/129 通过。 |

未执行首次使用者人工计时、独立干净 Windows 系统、安装卸载、真实硬件、人工读屏、600 s 长稳或真实 AI 增益实验。

## v1.0.0 本地候选

2026-12-15，`release/v1.0.0` 基于 `2c8a30ff8bcb` 的未提交工作树。项目和锁文件的根版本改为 `1.0.0`，161 个产品输入的摘要为 `3eacf23ac371e4b4d35602f46fe96ea1`。本节日志位于 `D:/test-artifacts/quaternion-attitude/_ops/v100-eq82kf/`，截图目录相对 `D:/test-artifacts/quaternion-attitude/screenshots/`。本机使用 Node 24.14.0、Chrome 159 和 Electron 45.6.1 x64。

| 范围 | 实测与证据 |
|---|---|
| 网页 | `3eacf23ac371-8bd31fa040a5724a`。类型、155 项基础检查、契约、构建、19 项预算、5 条教材逐字段复算通过。[体积报告](generated/size-report.json)记录 13 个 JS 文件共 1013385 B，逐文件 gzip 合计 316763 B。[性能报告](generated/perf-report.json)记录软件渲染下 40 次输入 p95 为 4.53 ms，批量定时器 p95 为 66.5 ms，取消请求到停止为 46.5 ms。`strict.log` 核验两份报告与源码和网页产物一致。 |
| 浏览器 | `smoke/summary-both.json` 记录独立预览端口 4175 上完整一轮应用 108 项和设备替身 21 项，零失败、警告和重启。`de-web-ycHne3/report.json` 记录 4173 上冷启、刷新、重启，保存、比较、重跑、恢复和暂存导出通过，26 个目标、12 张截图，控制台错误和页面异常均为 0。首屏静态依赖含 `teaching-ui` 与 `runner`，6 个 JS 共 903927 B，逐文件 gzip 合计 274273 B。首次 `de-web-EYMx2I` 未能启动浏览器，指定本机 Chrome 路径后重测通过。 |
| 桌面打包 | `3eacf23ac371-56538ee08b55b4fa`。双端隔离、32 项宿主测试和独立副本内的 `npm run desktop:pack` 通过。`pack.log` 核验 53 个应用文件。便携版与 NSIS 的 `app.asar` SHA-256 均为 `eef2f51f3e3346e8bbee10fdeef6fd16bf174d0e7a3f12c8ec8be12f97af16c0`。`pack/release-desktop/Quaternion-Attitude-1.0.0-win-x64-portable.exe` 未签名，111604036 B，Windows 版本资源为 `1.0.0`，PowerShell 复算 SHA-256 `96e4305353fa8730e75f2cbbc437ba0028057b6148c2581625d2ab2cf9715db3` 与同目录 `SHA256SUMS.txt` 一致。 |
| 便携版历史与调参 | `desktop-history-2sQVVC/report.json` 记录 3 次正常退出，读取 200003 行，保留 200000 帧，截断 3 帧并拒绝整段调参。取消重置保留 15 帧，核对导出 15 行。无参考和外部参考日志分别进入诊断和物理评价。`desktop-four-V8a2is/report.json` 中 ESKF、互补、Mahony、Madgwick 各 12 个候选，留出种子数分别为 8、2、2、2，四组应用读回均与所选参数一致。 |
| 数据用途与模拟 AI | `desktop-use-12DXHt/desktop-use-probe.json` 记录 22 项检查、76 次交互、3 次正常退出。过期结果保留历史数字并禁止应用，损坏的用途记录保留原件。`D:/test-artifacts/quaternion-attitude/visual/desktop-smoke-KPrEFE/summary.json` 记录模拟服务的 9 组检查，覆盖预期的 401 错误恢复、4 个候选本地复算、8 个独立留出种子、ESKF 参数应用读回和报告下载及只读导入。两组均为零警告、零非预期错误，使用的便携 EXE 与上表 SHA-256 一致。 |

本次未执行首次使用者人工计时、独立干净 Windows 系统测试、安装卸载、真实硬件、人工读屏、600 s 长稳或真实 AI 增益实验。正式发布须按合并提交重新打包和验收，另核对 CI、线上构建、下载件与校验值。

## 最终审查修复回归

### 交叉复核后的同源候选

2026-12-15，基于 `2c8a30ff8bcb` 的未提交工作树。161 个产品输入文件摘要 `7c9891cc4064d9cc0dde3e5b16d39415`。以下 `screenshots/` 和 `visual/` 相对 `D:/test-artifacts/quaternion-attitude/`，其余本机文件位于 `_ops/final-fix-V0mBwK/followup-whX88r/`。截图现场受项目保留期约束。

| 范围 | 实测与证据 |
|---|---|
| 基础验证 | `gate-5/` 和修订探针后的 `gate-6/` 均通过类型检查、`npm run check`、网页构建、19 项预算、5 条教材复算、桌面构建、双端隔离和 32 项宿主测试。两次构建的双端标识分别相同，`gate-6/strict.log` 对照最终源码和网页产物核验了更新后的体积与性能报告。 |
| 浏览器冒烟 | `smoke-nav/summary-both.json` 对应同一网页构建，应用 108/108、设备替身 21/21，零失败、零警告、零跳过、零重复。复盘导航采集 60 帧，最大误差在最后一个证据点，检查末尾提示后从序号 57 跳到 43，返回同一次运行的第 57 帧，时间戳一致。 |
| 网页 | `7c9891cc4064-8bd31fa040a5724a`。[体积报告](generated/size-report-7c9891cc.json)记录 13 个 JS 文件共 1013385 B，逐文件 gzip 合计 316763 B。主包和诊断分片的有效余量分别约 0.5、0.3 KiB，预算未变。[性能报告](generated/perf-report-7c9891cc.json)使用 Chrome 159、SwiftShader，40 次输入 p95 为 3.86 ms，批量期间定时器 p95 为 16 ms，取消请求到停止为 26.4 ms，控制台错误 0。 |
| 下载和恢复 | 4173 上独立 Chrome 配置禁用缓存、绕过 SW，1366×768。`chrome-lr9fqZ/trace.json` 记录下载被取消，拒绝重置后保留 915 帧。`boundary-bapmzZ/trace.json`、`cap.log` 记录逐行核对 30000 帧 CSV 后移除暂存段，原回放可再开启采集。两组共 25 张图，未记录控制台或页面异常。 |
| 网页历史和工作台 | `screenshots/de-web-xxdLV8/report.json` 三轮各记录 6、10、10 个请求，冷启、刷新、重启、重跑和恢复通过，12 张图、26 次目标检查。`cold-solo.log` 与 `visual/tuning-regression-FGbUw3/` 中桌面静态预览冷启动无调参请求，打开时加载 3 个调参资源。回放与 Worker 的 Mahony 终态最大分量差 0，只读导入保持配置。 |
| Windows x64 包 | `7c9891cc4064-56538ee08b55b4fa`。`pack.log` 核验 53 个文件，`pack/release-desktop/` 内未签名便携版与 NSIS 安装包的 `app.asar` SHA-256 均为 `53352d9ac0fa08343d33c785586a2f507c3e1f09c65e577f5abe58509bca3c90`。以下三组均核对同一便携文件 SHA-256 `23637d8e013d9189c25e451a6da94b1f52aa162ffc0096341ee71ddb18d65a99`。 |
| 便携版历史 | `screenshots/desktop-history-vVGj8w/report.json` 使用独立目录、合成 CSV 和测试接口准备两组固定模拟配置。界面保存、比较、隔离重跑、恢复、导出和重启通过。长日志读取 200003 行，保留 200000 帧，截断 3 帧。取消重置前后保留 13 帧，导出 13 行。无参考与外部参考日志分别进入诊断和物理评价。3 次启动均退出 0，进程与端口释放。8 张图、61 次控件点击均核对焦点、可视范围和五点命中。 |
| 调参与数据用途 | `screenshots/desktop-four-0TiQvn/report.json` 中 ESKF、互补、Mahony、Madgwick 各 12 个候选，分别使用 8、2、2、2 个留出种子，应用读回及只读报告通过，12 张图、45 次点击。`screenshots/desktop-use-8JP0pD/desktop-use-probe.json` 共 22 项、17 张图、76 次交互，3 次自然退出。第 11 张图核对过期正文明确不能应用，保留原结果。失败场景由探针模拟 Worker 报错，损坏账本为独立夹具。三组桌面记录均无非预期控制台或页面错误。 |

首轮 `smoke/summary-both.json` 为 128 通过、1 失败。最大误差处于末尾，点击下一证据后仍为第 19 帧，点击上一证据到了第 4 帧。旧测试误把这两次点击当作往返。修订后的测试先收集至少 60 帧并停止追加，保持仿真实时推进，检查末尾提示，要求实际移动并返回同一运行、序号和时间戳。完整复跑记录见 `smoke-nav/`。并行执行的工作台专项在第 17/39 次复算时超过 120 秒，保留 `cold.log`，按原时限单独复跑通过。

未执行安装卸载、独立干净系统、首次使用者人工计时、真实硬件、人工读屏、600 s 长稳或新一轮真实 AI 增益实验。此次未提交、推送、部署或发布。

### 首轮修复候选

2026-12-15，基于 `2c8a30ff8bcb` 的未提交工作树。161 个产品输入文件摘要 `e184277306f4c852fae6345ef359a8c8`。以下本地路径相对 `D:/test-artifacts/quaternion-attitude/`，本轮目录为 `_ops/final-fix-V0mBwK/`。上一轮体积和性能已按 `52ae5030` 归档。

| 范围 | 本轮结果与证据 |
|---|---|
| 基础验证 | `gate-3/` 中 `tsc → check → build → budget → doc → desktop → targets → host` 依次退出 0。基础 155 项、契约、教材 5 条逐字段复算、双端隔离、宿主 32 项均通过。`strict.log` 对应源码与网页构建严格绑定。 |
| 体积和性能 | 网页 `e184277306f4-13923d445cacaf95`。[体积报告](generated/size-report-e1842773.json)中 13 个 JS 共 1012995 B，逐文件 gzip 共 316598 B，19 项预算通过，未调整门槛。主包余量 675 B，诊断分片约 0.3 KiB。[性能报告](generated/perf-report-e1842773.json)实测 Chrome 159、SwiftShader，鼠标输入 40 次 p95 为 4.66 ms，批量期间定时器 p95 为 16.60 ms，取消请求到停止为 16.20 ms。 |
| 完整冒烟 | `smoke/summary-both.json` 与网页构建一致，独立预览 4175，应用 108 项、设备替身 21 项，失败、警告和重启均为 0。干净源禁用 HTTP 缓存、首次联网安装后断网刷新，以及 v6 升至 v7 后断网刷新，均可切换三种工作模式、打开诊断报告和导出。目录数量均为 19、3、13、6，确认更新仅刷新一次。 |
| 下载与回放 | 在 4173 的独立 Chrome 159 配置下禁用缓存、绕过 SW，1366×768。`chrome-XpuaEU/trace.json` 记录浏览器拒绝下载，339 帧触发未保存提示，取消重置后保留 339 帧。`boundary-INM3pM/trace.json` 和 `cap.log` 记录合成日志 30000 帧，下载完成后逐行计数，确认移除后原回放可再勾选采集。两组共 25 张截图，无控制台错误或页面异常。 |
| 网页记录与桌面工作台预览 | `screenshots/de-web-w2RUTC/report.json` 各轮单独核对 6、7、6 个脚本请求，保存、比较、重启、重跑、恢复与暂存导出通过，12 张截图、26 次目标检查，控制台和页面异常为 0。`cold.log` 和 `visual/tuning-regression-kSDmuc/` 对应桌面构建静态预览，冷启动调参请求 0 个，打开后 3 个，回放与 Worker 的 Mahony 终态最大分量差 0。报告只读导入未改配置。 |
| 桌面打包 | `e184277306f4-d6be002e7cae6afa`，Electron 45.6.1 x64。`pack-3.log` 核对 53 项文件，`pack-3/release-desktop/` 内未签名便携版和 NSIS 安装包的 `app.asar` SHA-256 均为 `73fe948b1bd031acb4ae37240ed8a6b7b0e1b93b97fe2c88bcc3f53c385db1e0`。便携版有同名 `.sha256`。 |

首轮便携版 `screenshots/desktop-four-0GiPh1/`、`screenshots/desktop-use-MqXEcC/` 的自动检查通过。逐图复核发现第 11 张用途登记截图中，顶部已提示过期，正文仍写可应用。后续候选修正正文并增加断言。历史探针 `desktop-history-JTb0Ru`、`desktop-history-rIIjfl`、`desktop-history-KwjMUy`、`desktop-history-KnvsQS` 分别在焦点、重启仿真或确认框后续操作处失败。`followup-whX88r/child.log` 记录协议返回后原生确认框仍打开，主窗口不可用。探针改为核对本轮进程、弹窗正文和按钮焦点，通过原生按钮操作。`desktop-history-jhSHm9` 仅用于旧快照诊断，正式验收见上方新候选。

修复前两条 Chrome 反例保留在 `screenshots/final-review-nB7Al0/`。中途的工作模式接口类型错误、首次专项截取未执行断言、两次打包准备在复制目录时退出 127，均未计为通过。重新运行完整检查和两种断网用例，并在独立目录逐文件复制、匹配源码摘要后打包。未在本轮补测人工计时、独立干净 Windows、安装卸载、真实设备、读屏、600 s 长稳或真实 AI 增益。

## 阶段 DE 同源候选

2026-12-15，工作树基于 `2c8a30ff8bcb`，161 个产品输入文件的摘要为 `52ae50305abe26060232afeb28ddc985`。逐项实测值与完成依据见[阶段 D 回执](SELF-STUDY-ROADMAP.md#阶段-d-回执)和[阶段 E 回执](SELF-STUDY-ROADMAP.md#阶段-e-回执)。E1、E3 按项目所有者决定标记完成，未新增人工计时或独立系统测试证据。以下本机路径均相对 `D:/test-artifacts/quaternion-attitude/`。临时截图会按项目清理规则到期，表中记录不作为新的 CI、长期稳定性或发布证据。

### 网页与性能

- 网页 `52ae50305abe-a8d2c9c6b4252196`。`_ops/de-verify-BSdSPR/` 内的 `tsc.log`、`check.log`、`build.log`、`budget.log`、`doc.log`、`strict.log` 对应类型、检查、构建、19 项预算、复算与严格校验，均退出 0。主包有效余量约 0.1 KiB，未调整上限。[体积报告](generated/size-report-52ae5030.json)的 13 个 JS 文件共 1007266 B，逐文件 gzip 合计 314013 B。已保留前一份[体积](generated/size-report-a96a23bb.json)和[性能](generated/perf-report-a96a23bb.json)报告。
- `smoke/summary-both.json` 由 `node scripts/ci-run-smoke.mjs --shard=both --runs=1` 产生。Chrome 159，应用 108、设备替身 21，清单完整，失败、警告、未计划重启均为 0。`teaching-gui/report.json` 另测零偏引导，学习模式到关闭课程 12.674 s，5 次目标检查，不能替代 B1 人工计时。
- `screenshots/de-web-6KwwxT/report.json` 由 `node scripts/history-web-probe.mjs` 采集。Edge 159 禁用缓存并绕过 Service Worker，静态图与 6 次 JS 请求相符，全部 HTTP 200。`teaching-ui`、`runner` 均在首屏加载。复开记录、隔离重跑和暂存导出 74 帧通过，12 张图、26 次目标检查、130 个命中点，控制台和页面异常均为 0。
- 入口脚本补测时 4173 端口一度不可用。恢复预览并核对构建后强刷，Chrome 在 1366 → 960 → 961 → 1366 px 下依次显示双栏、单栏、双栏、双栏，整页横向溢出均为 0。暂停按钮 20 个采样点全部命中，控制台和页面异常为 0。见 `viewport-retest.json` 和 `viewport-comparison.png`。
- [性能报告](generated/perf-report-52ae5030.json)使用 Chrome 159、1440×900、SwiftShader。40 次真实鼠标输入 p95 为 4.19 ms，批量期间定时器 p95 为 26.5 ms，取消请求到计算停止为 30 ms。`teaching.json` 是通用 `soak.mjs` 运行的 90 s 常规负载。另用 `node scripts/soak-teaching.mjs --teaching --seconds=90 --interval=3000` 采集 `teaching-90.json`，核对 `teaching-load/v2`、31 次采样、2 次换源、停采后静止，判定通过。未重跑 600 s 长稳。

### 桌面与故障反例

- 桌面 `52ae50305abe-8e6c21977e07f0e8`。同一 `_ops/de-verify-BSdSPR/` 下的 `desktop.log`、`targets.log`、`host.log`、`pack.log` 均退出 0。`pack/release-desktop/` 含未签名的 `Quaternion-Attitude-0.6.0-win-x64-portable.exe` 和 `.exe.sha256`。两包内 `app.asar` 的 SHA-256 均为 `2cd626f2382850627602e32ab38e2c0e86ed5bc118c3403d24ebcbaebcff914a`。只验证便携版运行，未验安装卸载、独立系统、真实硬件或人工读屏。
- `node scripts/desktop-history-probe.mjs --exe=<便携包>` 对应 `screenshots/desktop-history-6BckCm/report.json`，模拟配置与精确步数由测试接口准备，保存、比较、恢复、带入日志和导出通过页面控件完成。三次启动均正常退出，进程与端口释放。另加 `--four` 对应 `screenshots/desktop-four-IWO9eG/report.json`。两组分别有 5、12 张图和 61、45 次点击，均检查控件矩形、焦点和五点命中。
- `node scripts/desktop-use-probe.mjs --exe=<便携包>` 对应 `screenshots/desktop-use-bbyQju/desktop-use-probe.json`。22 项、17 张图、76 次交互，三次启动均正常退出。两种失败由测试模拟 Worker 报错，坏文件用独立目录构造。成功、取消与重启走正常程序路径。验证后把种子改到 24305，面板提示重新对照且不能应用。
- `node scripts/desktop-smoke.mjs --exe=<便携包>` 对应 `visual/desktop-smoke-zAw1uw/summary.json`。本机模拟上游 9 项、11 张图，预设一次 401 后恢复，4 个候选复算后保留卡片，独立 8 种子验证、应用和报告导入通过。未测真实模型增益。上述桌面通过组均无非预期控制台或页面错误。各组截图以联系图复核，并对照目标几何与读回值。
- 首轮 `a96a23bb7ec8` 打包下载超时，离线重试后桌面版拦截内联窗口脚本。旧现场 `screenshots/desktop-history-urNDrx`、`desktop-history-yJS4zm` 保留重绘计数干扰与窗口失焦。将同步逻辑移入入口模块，新增检查在旧产物失败、重建后通过。打包复用项目已安装且与锁文件相符的 Electron 45.6.1 x64，未测首次下载。新构建初测 `desktop-history-IBbuaQ`、`desktop-four-A8xszI`、`desktop-four-U2tCe8` 分别遇到面板帧号刷新滞后、ESKF 仍在复算、报告标题与应用记录分属不同元素。修正探针后重新运行，失败原件未计作通过。

## 三阶段质量复核

2026-12-14，基于 `2c8a30ff8bcb` 的未提交工作树。源码摘要 `2d795b4be877d19db534b1f8977277ee`，网页构建 `2d795b4be877-7100c8d4b9636a61`。本机现场位于 `D:/test-artifacts/quaternion-attitude/screenshots/ABC-finish-2IGh8S/`。

- `tsc → check → build → budget → doccheck --recompute` 通过，19 项预算均通过，未调线。独立重建的[三阶段体积报告](generated/size-report-2d795b4b.json) 包含 13 个 JS 文件，原始 `999107 B`、gzip `310577 B`、`driftProblems=[]`。已归档[阶段 C 报告](generated/size-report-9f665e0d.json)。`evidence:verify` 已通过源码、构建和索引绑定。浏览器现场为本地回归记录，不计作索引中新的视觉或长稳报告。
- 合并冒烟执行 126 项后浏览器会话关闭，缺少 3 个串口场景，`smoke.json` 保留该次失败。两个独立分片 `smoke-app.json` 和 `smoke-devices.json` 分别 **108/108、21/21**，逐项匹配清单，构建身份一致，失败、跳过、重复、未计划重启及控制台错误均为 0。硬件测试使用软件替身。
- Chrome 158 使用独立配置、绕过缓存和 Service Worker，复用 4173 预览。三档各 9 组，加 14 组专项，共 41 组通过。`summary.json` 仅统计各份报告中的通过场景，含 79 张截图、189 次目标检查、945/945 个中心和内角采样点。目标全矩形在视口内，控制台和页面异常为 0。按联系图核对截图并查看关键状态原图。操作与读数详见[工程计划](SELF-STUDY-ROADMAP.md#三阶段质量复核)。
- 修复前 8 组反例在 `before/`。内置浏览器点击学习超时、临时脚本的截图函数名和选择器转换错误、滚动未结束、等价表未展开及早于刷新读数均未计入通过。复验使用 `final-1280/`、`final-1366/`、`final-1920/`、`after/`、`repeat/`、`legends/` 各自的 `report.json`。B1 首次使用者人工计时、读屏、真实系统字体、真实设备、600 s 长稳与便携包未验。

## 阶段 C 教材与练习候选（2026-12-14，本地工作树）

- 源码摘要 `9f665e0d2f51fe71a89d28faf1d9291e`，网页构建 `9f665e0d2f51-01afb06950c14f1e`，158 个产品输入文件，基于提交 `2c8a30ff8bcb` 的未提交工作树。最终 `tsc → check → build → budget → doccheck --recompute` 通过，19 项预算未调线；独立体积报告 `raw=996584 B`、`gzip=309318 B`、13 个 JS 文件、无漂移，登记为 `size-current`，`evidence:verify` 通过。上一构建（`6fc1e6fc`）的旧报告按归档规则另存为 [size-report-6fc1e6fc.json](generated/size-report-6fc1e6fc.json)。
- 浏览器 **15 组 + 手动题 4 组全部通过，console error/pageerror 0**：229 张截图、153 个目标、765 个采样点（全矩形在视口内 + 中心/四角 `elementFromPoint` 命中）全部有效，4173 预览与本地构建逐字节一致。覆盖九个主题导航、6 道预测题（含取消→重来、笔记保存与恢复）、第 2 题门控对照（RMSE 22.54°→19.44°、峰值 47.48°）、第 4 题 β 表格、Mahony 单帧手算、存储写满草稿保留，以及手动题 6/8/9/10 的同种子单轮读数。实测见 `D:/test-artifacts/quaternion-attitude/screenshots/stage-C-close-4I4HTA/` 的 `summary.json`、各组 `results.json` 与 PNG，关键截图已逐张查看。
- 首轮旧构建复测发现的可复现问题（第 3 题泄题、第 4 题证据摘要、任务条状态、单边范围、学习模式对照台、投影/索引泄题、README 直给答案）已修复并重建重验；两次测试脚本问题（URL 比对误伤 `#s=`、恢复窗只认单窗口）保留原始日志（`proof-*`、`web3-9/`），未计入通过。
- **边界**：手动题 6/8/9/10 为同种子单轮读数，非多种子统计；600 s 长稳、完整 129 项冒烟、真实硬件、读屏、真实系统字体与便携包未在本候选重跑；存储失败为独立配置注入模拟。阶段 C 通过项与未验边界见[工程计划回执](SELF-STUDY-ROADMAP.md#阶段-c-回执)。

## 阶段 B 界面与操作候选（2026-12-13，本地工作树）

- 源码摘要 `7260003377e185fc2491c446dbe48268`，网页构建 `7260003377e1-cfcb0e154bee9057`，156 个产品输入文件。最终 `tsc → check → build → budget → doccheck --recompute` 通过，19 项预算未调线；独立报告 `raw=989879 B`、`gzip=305921 B`、12 个 JS 文件、无漂移，`evidence:verify` 通过。
- 定向浏览器 **9 组 + 补充 4 组全部通过，console error/pageerror 0**。覆盖三档桌面、三模式、参数编辑、分析最大误差、公式往返、曲线时间窗与隐藏、课程 10 秒、文字档、文档焦点、运行中切模式、局部滚动和 200% 页面缩放。实测见 `D:/test-artifacts/quaternion-attitude/screenshots/stage-B-final-VDO8TO/ui-final-04/report.json` 与 `extra/report.json`，关键截图已逐张查看。
- 200% 缩放初次发现顶部控件和右栏超出可视区域，已用 `visualViewport` 窄布局修正并复测；根节点无溢出不再作为唯一判据。文档表格 `350→560 px` 的横向滚动实测 `scrollLeft 0→210`。Kp/β 读回 `2.50/0.40`，公式返回纵坐标误差 `0 px`，运行中切模式时间 `1.222→2.552 s` 且 `playing=true`。
- **边界**：B1 只有自动路径 `11.285 s` 和数值结果，首次使用者人工计时未测；读屏、真实系统字体设置、真实硬件、600 s 长稳、便携包和完整 129 项冒烟未在本候选重跑。页面缩放为 Chromium page scale，不冒充人工系统缩放或读屏通过。2026-12-15，项目所有者根据自动回归结果确认 B1 完成，见[阶段 B 回执](SELF-STUDY-ROADMAP.md#阶段-b-回执)。

## 阶段 A 数值与复现候选（2026-12-13，本地工作树）

- 源码摘要 `40349a2863857ac943964b6cd77166a0`，网页构建 `40349a286385-a383d609fdd115b1`，基于提交 `2c8a30ff8bcb8ae68bceb78a65f92d1223066a0b` 加未提交修改。逐项输入、数值和未验边界见[工程计划回执](SELF-STUDY-ROADMAP.md#阶段-a-回执)。
- `npx tsc --noEmit → npm run check → npm run build → npm run budget → npx tsx scripts/doccheck.ts --recompute` 依次通过；预算 19/19，未调整上限。体积独立重建报告全部 JS `raw=986402 B`、`gzip=304297 B`、11 个文件，`driftProblems=[]`。
- 首轮应用分片 107/108：惯导理想输入夹具继承了前序校准。修正夹具并补齐缺磁、全帧参考、记录节拍和惯导中途开启反例后，第二轮应用分片 **108/108、0 FAIL、0 warning**，页面与本地构建标识一致。设备分片和 600 秒长稳未在本轮重跑。
- 首轮 `size-current` 与当前源码、构建不匹配的旧报告保留为 [`generated/size-report-6ca7e7bb.json`](generated/size-report-6ca7e7bb.json)，新报告按生成器独立采集、登记；`npm run evidence:verify` 通过源码、产物与索引交叉校验。首轮及复测日志、截图、下载档案均位于 `D:/test-artifacts/quaternion-attitude/screenshots/stage-A-e9s8Ek/`。
- 独立 Chrome 158 的 `1280×720` 前台检查完成全帧导出、挑战拒绝、回看锁定、惯导开关、文档焦点返回和真实配置档案下载。7 个记录目标全矩形及五点命中 35/35，8 张最终截图已逐张查看，控制台错误 0；下载档案 `elapsedSec=durationSec=1.562 s`。内置浏览器两次超时未计为通过，测试脚本的接口误用和漏开记录保留在原始日志中。详见 `front-end/final/` 的 `report.json`、`archive-report.json` 与 PNG。

## 后续优化阶段1/2/3/5 最终候选证据（2026-11-20）

- 最终身份：`sourceDigest=ed0f78fb0e2f756be234f370b1954f11`、`buildId=ed0f78fb0e2f-fd379a47f3f6d9f4`、135 个输入文件（工作树 dirty，提交 `7d5cf97`）。预算 **19/19**：新增 CSV 导出 tools-ui 分类；全部 JS 名义经所有者授权 325→328 KiB（有效 292.5→295.2，实测 295.1、余 0.1 KiB）；产物总量 2029.5/2029.5 KB 贴线。贴线事实不粉饰。
- 门禁：`npx tsc --noEmit` PASS；`npm run check` 全绿（含 statuscheck 与 evidencecheck）；`npm run build` PASS。五轮稳定性 `generated/stability-local-windows-ed0f78fb-final.json`：**129×5 全绿**（app 108 + devices 21，零 warning、零未计划重启）。过程记录：第一次尝试第 1 轮渲染进程被系统回收（工作集峰值 4.6 GB），第二次第 4 轮导航超时（均环境类，非产品断言），第三次完整通过；未把失败轮次丢弃成「一直稳定」。
- 三份 600 s 长稳全 PASS、未豁免：教学 `soak-teaching-600-ed0f78fb-final.json`（119 样本、9 真实换源、11 取消落定、runId→20、水位 −0.984 MB／趋势 2.515 MB）；批量 `soak-batch-600-ed0f78fb-final.json`（水位 +2.410 MB／趋势 7.334 MB）；重连 `soak-reconnect-600-ed0f78fb-final.json`（66/66 恢复、水位 +8.348 MB／趋势 18.135 MB）。末段与采样覆盖均 PASS，控制台/动作错误 0。
- [性能报告](generated/perf-report-ed0f78fb.json)记录 30.3 fps、真实输入 p95 5.220 ms、可交互 2424 ms、控制台错误 0。前次文字记录为 5.910 ms，本次按归档的 `inputLatency.p95` 更正。与早期 2.86 ms 为不同机器负载下的不同采集，不归因性能回退。
- 视觉 11 张（`generated/visual-evidence-ed0f78fb0e2f756be234f370b1954f11-ed0f78fb0e2f-fd379a47f3f6d9f4-1cf5519b-86b8-4802-8212-e4db0f795fa5.json`）已实际逐张查看：桌面/320/390/768、200% 缩放、三视图、文档与两种打印，无意外重叠、横向溢出或空白画布，控制台 0。复盘导航、实验报告（面板+打印态）、三档与更新横幅另有 `D:/test-artifacts/quaternion-attitude/visual/` 下专项截图。模型视觉检查，不扩大为所有者逐图验收或读屏通过。
- 7 条新 current 已登记，`evidence:verify` 三层绑定通过（索引 98 条、current 8 条）。真实硬件仍为软件替身、GPU IBL 未实测、远端 CI/发布未授权；第4点新增预测题按所有者要求未做。主包静态引用 teaching-ui（共享 chart.ts）的边界已在 PROJECT-STATE 登记，留给后续结构专项。

## F-05/F-07 当前候选证据（2026-11-19）

- 当前候选：`sourceDigest=b4894a076955df40cc3eea063d299f44`、`buildId=b4894a076955-a26ac90a3b9dce09`、125 个输入文件。全部 JS gzip **296640 / 299520 B，余 2880 B**，12 个 JS、raw 987380 B；预算 18/18 通过，但 4 KiB 演进余量因新增功能回退，未通过删功能或抬线掩盖。
- **120×5** 稳定性：每轮 app 99 + devices 21，零 FAIL／warning／未计划重启。事件新增用例覆盖真实饱和、串口断流/重连/恢复、参数/视图/装载动作；完整 P 矩阵开关与 6×6 展开在浏览器验证。
- 教学 600 s：119 样本、118 动作、9 真实换源、停载静默；水位 +2.143 MB／峰值 28.092 MB／趋势 6.619 MB。批量 600 s：114 样本、水位 +3.612 MB／峰值 28.696 MB／趋势 7.660 MB。重连 600 s：122 样本、66/66、水位 +6.145 MB／峰值 27.572 MB／趋势 16.958 MB。均末段/覆盖 PASS、未豁免。
- 性能 `generated/perf-report-b4894a07-f05.json`：31.1 fps、真实输入 p95 2.860 ms、取消 52.4 ms、可交互 2117 ms、堆峰值 19.8 MB、控制台 0。
- 视觉 11 张已逐张查看，无异常；7 条 current 完成三层绑定（索引 93 条、current 8 条）。高 GPU IBL、读屏、真实硬件与远端 CI 仍不覆盖。

## 第五次结构减重证据（e90，历史候选）

- 当前候选：`sourceDigest=e90fe931c33d53fad2455d2650adcd92`、`buildId=e90fe931c33d-f56a3da77a48a479`、125 个输入文件。全部 JS gzip **295424 / 299520 B，余 4096 B**，raw 983509 B、12 个 JS，尺寸报告 `generated/size-report-e90fe931-fifth.json` 无漂移；未抬预算、未删教学能力或测试。
- 五轮稳定性 `generated/stability-local-windows-e90fe931-fifth.json`：每轮 **117/117**，零失败／warning／未计划重启。教学 600 s：119 样本、118 动作、9 真实换源、停载静默、堆水位 +2.681 MB／趋势 −0.778 MB；批量 600 s：117 样本、水位 +4.278 MB／趋势 6.755 MB；重连 600 s：122 样本、66/66 恢复、水位 +7.841 MB／趋势 17.309 MB，均末段／覆盖 PASS、未豁免。
- 性能 `generated/perf-report-e90fe931-fifth.json`：30.4 fps、真实输入 p95 2.887 ms、取消 request→runner 20.8 ms、可交互 3049 ms、堆峰值 22.9 MB、Worker 完成、控制台 0。与第四次 33.3 fps／2339 ms 是不同采集，不直接归因性能差异。
- 新视觉报告 `generated/visual-evidence-e90fe931c33d53fad2455d2650adcd92-e90fe931c33d-f56a3da77a48a479-5d6e09c6-d57a-42c4-ae33-fcfa31b933d0.json`：11 张已实际逐图查看，未见意外重叠、横向溢出或空白画布；高质量 GPU 的 IBL 反射差异未实测。
- 7 条新 current 已登记，`evidence:verify` 通过源码／产物／被服务 buildId 三层绑定；索引 **86 条、current 8 条**，历史不可复核原件仍只记 note。真实拖拽和暂停后滚轮相机位置变化另由 `D:/test-artifacts/quaternion-attitude/_ops/fifth-orbit-wheel-browser.log` 记录。

## 第四次整改证据状态（2026-11-19，历史）

- 冻结产品：`sourceDigest=2d93cd3d5131d3eb6eeb9f594c4346c6`、`buildId=2d93cd3d5131-15c789e0829d1fe9`、121 个输入文件。当前冻结构建证据已全部采集且 `evidence:verify` 通过 7 条新证据三层绑定（索引 79 条、current 8 条）；旧 `027b2d0c` 不代表本构建验收。批量 600 s 116 样本、水位 +2.747 MB／峰值 27.218 MB／趋势 6.910 MB；重连 600 s 122 样本、66/66 恢复、水位 +9.316 MB／峰值 26.331 MB／趋势 18.476 MB。
- 教学换源只认 `teaching-load/v2` 保存的三阶段：`replay.active=false→true→false`、实际来源 `simulation→replay→simulation`、回放帧消费 `idx>0`、导入/退出两次真实诊断 runId 推进、旧回看覆盖解除。旧量具的动作名或 `sourceSwitches=11` 不证明换源；旧教学报告正文/hash 保留，索引降为历史 `invalid-source-switch`，仅适用于容量和内存观测。28 s 预检不是 600 s 证据。
- 视觉报告及 PNG 每次采集按完整 sourceDigest/buildId/UUID 独立存放，拒绝同路径覆盖；`localOnly:true` 不免除本机有图时的像素哈希检查，clone 无图明确不可复核。历史报告丢失只能记 `OBSERVED/unrecoverable`，未知物理覆盖关系为成对 null，不用空 hash 或目录冒充 PASS。
- 五轮稳定性：每轮 **117/117**，零失败／warning／未计划重启，见 `generated/stability-local-windows-2d93cd3d-fourth.json`。性能 `generated/perf-report-2d93cd3d-fourth.json`：墙钟 33.3 fps、真实输入 p95 4.97 ms、主线程取消 request→runner 18.1 ms、Worker 完成、控制台 0。
- 新视觉采集为 `generated/visual-evidence-2d93cd3d5131d3eb6eeb9f594c4346c6-2d93cd3d5131-15c789e0829d1fe9-2c61c8f4-26c8-451b-a90b-9084b96838eb.json`，11 张 PNG 均位于对应完整 digest/buildId/UUID 目录。早期同会话的图像不支持错误如实保留；后续图像输入成功，已实际逐张查看全部桌面／窄屏／缩放／三视图／文档／打印，未发现意外重叠、横向溢出或空白画布，控制台 0。这是模型视觉检查，不扩大为所有者逐图验收，不代替读屏或 clone 缺图复核。未向外部服务发送截图。
- 一轮 CSV 结构拆分实测全部 JS gzip 299474→299442 B，净省 32 B，距有效门槛 299520 B 只余 78 B；至少 4 KiB 演进余量目标未达（差 4018 B），已停止机械拆分。预算合规不等于减重目标完成，未自行抬线或删教学能力。

## v0.2.0 验收要点（2026-11-07）

- **Windows CI**：`CI`（gate、app 87/87、devices 20/20）与 `Deploy`（verify、smoke-suite 107 PASS / 0 FAIL / 0 warn）在合并提交上全部通过；SW-10 事件→handler 0.3 ms、事件→runner 14.7 ms、timer p95 39.6 ms（修复前 302.5／314.4／326.2 ms）。
- **本机证据**（源码摘要 `2bb7ea30`）：连续 5 轮 ×107 项全绿；两份 600 s 长稳（批量常驻 0.9 MB／趋势 6.0 MB；重连 4.6 MB／16.7 MB）；视觉 11 张零控制台错误；性能墙钟 58.9 fps、真实输入 p95 1.3 ms、运行期 timer p95 13.4 ms、取消 11.9 ms、堆峰值 20.9 MB；`evidence:verify` 三层绑定通过。
- **量具自身的修正**（都已成为常驻行为）：取消停止时刻改按「有取消在等且批量已不在运行」判定；外部真值回放改为有界状态等待；诊断续行不再复用 `[FAIL]` 前缀；浏览器回收时记录最后用例、JS 堆与 Chrome 工作集趋势。
- **CI 侧五轮稳定性**（run 42384961739，head `bc95b96`）：Windows 上连续 5 轮 ×107 项全过、零 warning、零未计划重启（每轮各 2 次计划内浏览器重建，记录在 `plannedRecycles`）；已用 `register-ci-run.mjs` 从 artifacts 核对并登记为 current。
- **单浏览器标签页数量上限**：CI（2 vCPU + SwiftShader）实测同一浏览器开到第 10~11 个标签页时渲染进程会被系统回收（两次都落在同一位置，JS 堆仅 12 MB、工作集 812–863 MB，不是内存耗尽）。现在达到 10 个标签页时**主动重建**浏览器并记入 `plannedRecycles`；未计划的回收仍然判本轮失败。

## v0.2.0 本地验证

- 全门禁顺序：tsc → check → build；基础检查 155 项及独立契约无失败，预算 14 项保持原门槛，文档全量复算一致。
- 复制契约 17 项；runner 契约包含实际墙钟预算与同步／异步数值等价；校准深拷贝额外覆盖未知键和嵌套隔离。
- 真实 Windows 完整套件五轮：每轮 107 项、零失败／warning／重启；首次测试曾读到 Ctrl+K 设置焦点前的状态，保留失败日志，改为有界目标等待后重跑完整五轮。
- 两份 600 秒长稳：批量 3/3 批与软件替身重连 66/66 恢复均通过，常驻水位增量约 4.4 MB；报告分别为 `generated/soak-batch-600-63cd97bf.json`、`generated/soak-reconnect-600-63cd97bf.json`。
- 性能报告固定 200 ms 目标，timer 40 样本与真实鼠标输入分开；输入→handler→runner停止→post-await 原始时序、长任务、渲染/UI分项与slice耗时保留在报告 diagnostics。
- 公式真实鼠标点击验证得到正文选区回退，选区不含按钮反馈；不将手动回退宣称为自动写入系统剪贴板成功。截图采集与控制台检查通过；当前模型接口未提供图像内容，人工视觉判定不声称已完成。
- `evidence:verify` 已核对六类本地 current 报告的源码摘要、产物摘要及 buildId 一致；旧性能、视觉、体积原件归档为 `*-before-v0.2.0.json`，未重贴摘要。
- **Windows CI／线上发布待远端操作确认**，本地通过不代替 GitHub smoke-suite 通过。
> 机器索引：[`generated/evidence-manifest.json`](generated/evidence-manifest.json)；旧软件评分见 [`QUALITY-AUDIT-HISTORY.md`](QUALITY-AUDIT-HISTORY.md)，当前未完成项见 [`ROADMAP.md`](ROADMAP.md)。
> 每一条 current 证据都要能同时回答四件事：**报告正文结论是什么**、**对应哪份源码**、**对应哪份产物**、**被测服务跑的是不是这份产物**。

## 1. 证据使用原则

- **PASS 只能证明该证据实际覆盖的范围**。mock 不能替代真机，单轮不能替代稳定性，旧提交截图不能替代当前源码。
- 被忽略的 `.audit-*`、`screenshots/`、`dist-size/` 是本地证据，不随 clone 分发；manifest 中必须标 `localOnly:true`，
  且**凡随仓库走的记录**（报告 JSON）必须能被哈希与源码摘要定位。
- 没有 commit / dist / browser 的报告仍可作为历史观测，但必须标 `provenanceComplete:false`。
- `supersedes` 只能引用索引内 id，或用 `git:<path>@<sha>` 指向历史提交里的文件——后者会被真去核对（`git cat-file -e`）。
- 「每类最多一条 current」按**运行环境**细分：`kind@runnerOs`。同一类证据在不同平台上各留一条 current
  （"CI 上 5× 全绿"与"本机 Windows 上 5× 全绿"互不替代），没有 `runnerOs` 的类型仍按 kind 唯一。
- **最近一次 FAIL 允许是 current**（它就是最新观测），但文档与结论里不得把它渲染成"当前验收通过"；
  校验器会对这类条目给出 `[note]` 提示。
- `PROJECT-STATE`、CHANGELOG 和 README 的文字声明不是独立证据；机器数字由 `npm run statuscheck` 与
  `npm run evidence:check` 核对。

## 2. 证据的源码／产物绑定（本轮加强）

commit SHA 只能指向"某个提交"：**改了没提交时它会指向上一版代码**，拿它当溯源等于让证据撒谎。
本轮把绑定做成三层，缺一层就不算当前证据：

| 层 | 字段／机制 | 作用 |
|---|---|---|
| 源码 | `sourceDigest`（`scripts/source-digest.mjs`） | 只覆盖**参与构建的产品输入**：`src/`、`public/`、`index.html`、`package.json`/lock、`tsconfig.json`、`vite.config.ts`、`wrangler.jsonc`。文档与量具（`scripts/`）不在内——补一句说明、修一个用例不该让 600 s 结论失效 |
| 产物 | `distHash` + `buildId`（`scripts/build-provenance.mjs`） | 构建结束时写 `dist/build-provenance.json`：源码摘要 + 产物摘要 + 工具版本；`distHash` 只有一个算法（相对路径 + 内容，排除溯源文件自身）。**构建是可复现的**：注入页面的 `builtAt` 取 git 提交时间（可用 `BUILD_TIME` 重放），同一份源码两次构建 `distHash` 相同——否则"重建一次"就会把 600 s 长稳的结论误判成失效 |
| 被测服务 | 页面自报 `buildId` + 采集前后核对（`scripts/served-build.mjs`） | 采集前取回被测服务自报的 `build-provenance.json` 并与本地比对（页面页脚也显示 `buildId`）；采集结束后重算源码与产物摘要，变了就**整次作废**，不给旧结果贴新摘要 |

验收模式：

```bash
node scripts/evidencecheck.mjs --require-source --require-build   # npm run evidence:verify
```

`--require-source` 要求每条 current 的长稳／稳定性／视觉／性能／体积证据的 `sourceDigest` 等于当前工作树；
`--require-build` 要求 `dist/build-provenance.json` 存在、`distHash` 与实测一致，且每条 current 证据的 `buildId` 等于当前产物。

## 3. 当前门禁（同一份源码复跑）

| 门禁 | 结果 | 备注 |
|---|---|---|
| `npx tsc --noEmit` | PASS | |
| `npm run check` | **155 项 0 FAIL** + contracts/status/evidence 全绿 | selftest 126 / scene 10 / HTML 15 / doc 4；contracts：time 17、schema 102、doc-search 6、archive-ui 10、lifecycle 18、worker 14、trace，以及 node:test 的 soak 11、evidence 9、smoke-verdict 8、status、budget 6 |
| `npm run build` | PASS | 冻结产物（之后未再重建） |
| `npm run budget` | 14/14 PASS | 每项占用率 ≤90%；报告含名义上限／有效门槛／剩余字节／冻结基线增量；最紧的是「主包 JS」282.4 KB（有效门槛 283.5 KB，剩 1.1 KB） |
| `doccheck --recompute` | 4/4 PASS | 文档定量结论与生成器实现逐字段复算 |
| `npm run smoke` | **107 项**（app 87 + devices 20）0 FAIL / 0 warning | 结构化结果 + 完整集合比对（清单 `scripts/smoke-manifest.json`） |
| 本机 Windows `--shard=both --runs=5` | 见 §5 | 每轮 106 项完整集合 |
| `npm run evidence:verify` | PASS | 见 §2 的三层绑定 |

## 4. 软件长稳（当前源码，各 600 s）

| 文件 | 结果 | 能证明 | 不能证明 |
|---|---|---|---|
| `generated/soak-batch-600-d97bbbaf.json` | PASS：600 s、3/3 批、常驻水位 +3.6 MB、峰值增量 23.7 MB、趋势 9.8 MB、末段判据 PASS、采样覆盖 PASS（仿真时钟 292.6 s / 墙钟 600 s） | 当前源码在连续多批批量评测下**容器封顶、无持续泄漏、无末段翘尾** | 不能证明真机，也不能替代跨平台稳定性 |
| `generated/soak-reconnect-600-d97bbbaf.json` | PASS：600 s、66 次断线 66 次恢复（每个丢弃段都有独立 open 且真的消费过首帧）、水位 +7.4 MB、峰值 25.7 MB、趋势 15.5 MB、末段与采样覆盖 PASS | mock 传输层长时间断连／恢复不残留资源 | **不是真机**：真实驱动／蓝牙栈行为需真机报告（硬件不在本轮范围） |
| `generated/soak-batch-600-7f0b5966.json`、`generated/soak-reconnect-600-7f0b5966.json` | 历史观测（更早两版源码） | 早期某次 600 s 通过 | 不是当前源码；按新口径不能充当当前证据（索引里已标为历史） |
| `generated/soak-batch-600.json`、`soak-reconnect-600.json`、`soak.json` | 历史观测 | 更早轮次 | 无 commit/dist/browser，`provenanceComplete:false` |

### 4.1 本轮判据自身的两次修正（如实记录）

长稳判据新增"采样覆盖"与"末段翘尾"后，**第一次采集把它自己的长稳判成了失败**：

1. **仿真时钟覆盖率阈值取错**：最初要求仿真时钟推进 ≥ 请求时长的 80%（600 s → 480 s）。
   本机软件渲染下，仿真时钟只能推进到墙钟的 30%~50%（实测 batch 283.3 s、reconnect 343.6 s），
   因为每帧的仿真步长受真实帧率限制。**判据已按实测校准**：墙钟跨度必须 ≥95%（这才是"真的跑了 600 s"），
   仿真时钟只需 ≥30%（用于抓"主循环被卡死／标签页被冻结"），并在报告里同时给出两者。
   失败报告保留在 `.audit-current/soak-final-a958b348/`（本地），版本化目录里只放修正后重跑通过的报告。
2. **SW-10 冒烟用例的重启额度偏紧**：主线程降级路径每片都要等一次 macrotask，而软件渲染下页面自己一帧要 ~50 ms，
   "10 个种子 × 10 s" 实测可以超过 30 s（第 4 轮即因此判红）。该用例判的是"取消后能重启跑完且旧世代不回写"、
   不是延迟，**额度已按实测放大到 90 s 并在报告里记录耗时**。
3. 另有一条**既存**用例在重跑中出现一次时序型失败：「真实串口模式：时钟按帧推进 + 控件停用」在数据流启动稍慢时
   读到"等待数据帧…"。该用例已改为**等待目标状态**（状态里出现帧率读数，15 s 上限）再断言，
   属于 SW-07 第 6 条（等待目标状态而不是盲目按时断言）。

这三次修正都发生在 `scripts/`（量具）——不修改产品源码，因此不影响上述源码摘要与产物摘要；
但**"改判据后必须重跑"**这条也一并遵守：长稳与稳定轮都在修正后重跑，版本化目录里只有重跑通过的报告。

## 5. 稳定性（本机 Windows）

| 类别 | 结果 | 证据 |
|---|---|---|
| 本机 Windows `--shard=both --runs=5`（当前源码） | **5/5 全绿（每轮 107 项，零 warning、零重启）** —— `generated/stability-local-windows-d97bbbaf.json` | 版本化摘要（`verdict.kind` + 每轮完整集合与耗时）+ `.audit-current/stability-final3/`（各轮日志与结构化结果，本地） |
| CI（Ubuntu / Windows）5× | **未跑** | 需要一次 push 或 workflow_dispatch（本轮未获授权）；`scripts/register-ci-run.mjs` 已强化为"workflow/job/attempt + 冒烟步骤真的执行 + 产物五轮完整集合 + 摘要绑定 head_sha"后才会登记 |
| 历史：Windows CI 5×（`830e4e3`） | **FAIL** | GitHub run `41555321631`：gate 与单轮分片通过，5× 稳定性作业死于**基础设施超时**，无一条产品断言失败 |
| 历史：Ubuntu CI 5×（`e8e6a8e`） | PASS | GitHub run `41530523646`（祖先提交，不证明当前 SHA） |

驱动器的判定口径（本轮落地）：每轮必须给出**结构化结果**（逐项状态、跳过、重复、`completed` 标记），
验收比对**完整集合**（app 87 + devices 20 = 107），并把失败分成四类——断言失败／执行未完成／环境失败／根因未知；
"容量"只在拿到容量证据时才写。**任一断言失败即判 `assert`，不带"机器慢"的解释余地。**

## 6. 视觉证据（当前源码）

`generated/visual-evidence.json` 随仓库版本化；PNG 落在被 gitignore 的 `screenshots/visual-<sha>/`（`localOnly`），
每张的**视口、字节数、sha256、横向溢出判据与源码摘要**都在 JSON 里，可核对；像素哈希由 `evidencecheck` 逐张复核。

| 场景 | 文件 | 说明 |
|---|---|---|
| 桌面 | `desktop-1440x900.png` | 姿态 3D + 曲线 + 评测表 |
| 平板 | `tablet-768x1024.png` | 面板折行后无横向溢出 |
| 手机 | `narrow-390x844.png` | 面板与画布等宽 |
| 最窄 | `tiny-320x568.png` | iPhone SE 级宽度仍无横向滚动 |
| 页面缩放 | `zoom200-1440x900.png` | CSS 视口 720×450 @DPR2 = 200% 页面缩放 |
| 三视图 | `view-attitude/gimbal/quat` | 三种 3D 视图 |
| 文档与打印 | `docs-math`、`print-docs-794x1123`、`print-desktop-1440x900` | 数学排版与打印媒体（只输出当前文档页） |

**采集成功 ≠ 视觉判定通过**：截图是自动化采集的产物；人工视觉判定与读屏抽查记在
[`ACCESSIBILITY-ACCEPTANCE.md`](ACCESSIBILITY-ACCEPTANCE.md)，未做就写未做。

## 7. 性能与体积（历史实测）

下表固定到 `17a3683` 收录的 `d97bbbafb374-4ace2bc8a8795108`。旧文主包数字为 281.8 / 105.0，未找到完全匹配的原件，下表改列可复核的同次构建数据。

| 报告 | 内容 | 结论 |
|---|---|---|
| [性能](https://github.com/liuxiangfan/fly-web/blob/17a3683407ac39dba2cc4427073087474304f1f7/docs/generated/perf-report.json) | 真实墙钟指标、输入延迟、批量耗时、主线程降级取消延迟与堆峰值 | 控制台零错误、输入延迟 p95 6.1 ms、取消延迟 10.0 ms、首次可交互 3.0 s |
| [体积](https://github.com/liuxiangfan/fly-web/blob/17a3683407ac39dba2cc4427073087474304f1f7/docs/generated/size-report.json) | sourcemap 独立构建的分片原始大小与 gzip 大小，单位 KiB | three 513.1 / 128.8、主包 282.5 / 105.3、Worker 43.0 / 15.4、文档演示 22.3 / 9.1、引导课程 11.7 / 6.4 |

**性能口径（不许混用）**：`perf-report` 的 fps 来自真实 rAF 墙钟间隔；界面读数里的 fps 用被夹到 50 ms 的仿真 dt 计算，
**不能**当性能指标。headless + swiftshader 是软件渲染，数值是下限参照；同环境前后对比才有意义。

## 7.1 CI 实测（部署闸门口径）

**关于 `smoke-suite` 的两次红（如实记录）**：

- 第一轮：app 分片 47/87 时判 `assert`，两条 SW-10 用例超阈值——取消时延 **219 ms**、运行期交互 p95 **285.8 ms**
  （阈值写死 200 ms）。同一台 runner 上，页面空闲时单次 `setTimeout(0)` 往返就要几十到上百毫秒，
  这个绝对值描述的是"这台机器的软件渲染有多慢"，不是协作取消的优劣；随后一个长 `evaluate`
  又撞到 CDP 的 `protocolTimeout`（`Runtime.callFunctionOn timed out` / `Network.enable timed out`）。
- 修法（本轮）：① 判据改为**三层**——取消 ≤ max(200 ms, 3×空闲 p95) **且** ≤ 0.8×整枚种子的实测耗时，
  运行期 p95 ≤ max(200 ms, 4×空闲 p95)；绝对值与「是否参考环境（空闲 p95 ≤ 50 ms）」照常打印。
  参考环境的绝对目标仍是 200 ms（本机 11~17 ms / 5 ms）。第二层直接编码"种子跑完之前就停下"，与机器快慢无关。
  ② 长等待从"单个 evaluate 里循环"改成 **Node 侧轮询**，`protocolTimeout` 随容量倍率放大（默认 300 s，慢环境 900 s）。
  ③ 另一条被误判的产品级失败是**引导课程**："点完立刻读"在慢 runner 上取到的是上一帧的设置——
  改为"等计数器变化 + 两帧"再取快照（等待有明确判别依据，不是盲等）。

本轮把 CI 改成 Windows-only 后，真实的 windows-latest 运行说明了三件事：

1. **静态门禁在 Windows runner 上全绿**（tsc / check 155 / docbench / build / budget）——所以部署的"代码质量闸门"是可靠的。
2. **完整 107 项浏览器套件在 2 vCPU 上跑不动**：同一个浏览器进程开第二个 WebGL 页面可超过 180 s；
   结构化结果 `completed=false`、**没有一条用例级失败**——按 `scripts/smoke-verdict.mjs` 判为 `env`（容量），
   不是产品缺陷。把容量红灯当部署闸门会让每次部署都红，红灯也就失去意义（方案里明确反对这一点）。
3. 因此部署闸门定为：**静态门禁 + 部署后对线上产物的 post-deploy smoke**（验"这份提交真的上去了、核心功能活着"）；
   完整套件作为部署后的 `smoke-suite` 作业照跑并上传结构化结果（`continue-on-error`），红/绿都如实记录。
   本机 Windows 上的 **5×107 全绿**仍是这项验收的实际证据。

## 7.2 线上部署（本轮实际完成）

| 项 | 结果 |
|---|---|
| 部署 | GitHub Actions run `42040828875` 的 `deploy` 作业 **success**（Cloudflare Workers，windows-latest） |
| 部署后 smoke | **PASS（第 1 次即通过）**：HTTP 200、页脚构建标识 `95a804131d78` = 本次提交、产物 `a7077ce19adc-9cc94cd591b719b1`、时钟推进、评测表 5 行、canvas、控制台零错误 |
| 证据 | [`generated/postdeploy-2026-11-05-95a8041-live.json`](generated/postdeploy-2026-11-05-95a8041-live.json)（索引 id `postdeploy-95a8041`） |

这次还修掉了"部署看起来一直失败"的真正原因：`postdeploy-smoke.mjs` 用
`commit.startsWith(expect)` 比较**页脚 12 位**与 **workflow 传入的 40 位 SHA**——
12 位永远不可能以 40 位开头，所以线上明明是对的也一直判红。现在改成双向前缀比较的纯函数
`sameCommit()`，并有契约测试覆盖 12/40 位互比、前 12 位不同、7 位与 6 位等边界。

## 8. 本轮仍未完成的事（不许被上面的表格掩盖）

1. **CI 上的五轮完整集合**：本机已 5/5 全绿；CI 端受 2 vCPU 容量限制（见 §7.1），
   要「CI 也五轮全绿」需要更大 runner 或把套件再拆片——这是环境/预算决策，未做。
2. **实质减重**：聚合预算目标 244.8 KiB gzip 未达成（实测 267.1 KiB；Worker 重复 15.9 KiB 是唯一结构性重复，去重后约 253 KiB，仍差约 8 KiB，需删功能或重写 three 用法）；
   主包名义上限内仅剩 1.1 KB。下一步是把校准栈与其余装配层流程改成按需加载（SW-12 范围），
   并按 SW-09 第 6 条做 before/after 对照。
3. **纯文字放大 200%**：实测本装置版式为 px 计量，浏览器"字体大小"设置不改变排版；
   覆盖的放大路径是**页面缩放**（已验收）。要真正支持字体放大需要把正文排版迁到相对单位并重新验收遮挡。
4. **读屏与人工视觉判定**：本机没有可自动化的读屏环境；人工视觉判定未做（见 `ACCESSIBILITY-ACCEPTANCE.md`）。
