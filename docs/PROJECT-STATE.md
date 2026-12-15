# 项目状态 · 四元数姿态解算学习演示装置

<!-- current:begin -->

> **v1.0.0 正式版发布（2026-12-15）**：由 [PR #14](https://github.com/liuxiangfan/fly-web/pull/14) 合入 `master`，合并提交 `33d71c0d472db51ea697e0b1f1a5490a3ea8d03b`。PR 的 [CI](https://github.com/liuxiangfan/fly-web/actions/runs/49543705846) gate、应用 108/108、设备 21/21 与[完整验证](https://github.com/liuxiangfan/fly-web/actions/runs/49543705936) 129/129 通过；[生产部署](https://github.com/liuxiangfan/fly-web/actions/runs/49547519657) verify、deploy、部署后 smoke 与完整套件 129/129 通过，线上构建 `3eacf23ac371-a693b27aef2860a8`、源码摘要 `3eacf23ac371e4b4d35602f46fe96ea1`（161 个文件）。[v1.0.0 Release](https://github.com/liuxiangfan/fly-web/releases/tag/v1.0.0) 已发布，Windows x64 便携 EXE 111,604,082 B，SHA-256 `3e00cf25ecbc9dd8548828129b000e29f04512c6fbf43e1e0ec8bcd792a643a1`；从合并提交干净重建的桌面构建 `3eacf23ac371-52f4f09eaca98187` 通过重启、长日志、四算法、22 项数据用途和 9 组模拟 AI 测试。详见 [v1.0.0 正式版发布](VERIFICATION-EVIDENCE.md#v100-正式版发布)。首次使用者人工计时、独立干净 Windows、安装卸载、真实硬件、人工读屏、600 s 长稳与真实 AI 增益未验证。
>
> **版本统一前的验收（2026-12-15）** 已完成桌面自学计划 A～E 共 25 项（8 + 5 + 4 + 4 + 4），以及最终审查 35 项修复和交叉复核。网页 `7c9891cc4064-8bd31fa040a5724a` 与桌面 `7c9891cc4064-56538ee08b55b4fa` 来自同一份源码。基础检查 155 项、网页冒烟 129/129、19 项预算、5 条教材复算、严格证据校验及桌面宿主 32 项通过。取消下载后保留全帧记录，暂存满 30000 帧后可恢复采集。Windows x64 便携版通过历史重启、长日志、四算法应用读回与 22 项用途登记验证。B1、E1、E3 按项目所有者决定完成。首次使用者人工计时、独立干净 Windows 和安装卸载未执行。未重跑 600 s 长稳、真实硬件或读屏，未提交、推送、部署或发布。详见[最终审查修复回归](VERIFICATION-EVIDENCE.md#最终审查修复回归)与[阶段 D、E 原始回执](SELF-STUDY-ROADMAP.md#阶段-d-回执)。

## 一句话

用于桌面自学的四元数姿态解算软件：在同一套工具中阅读推导，对照五种算法的数值与 3D 姿态，并用仿真或离线数据复算。

- 网页演示：<https://fly_web.070616.xyz>。
- 坐标：世界 NED、机体 FRD，四元数 `q` 为机体系→世界系；显示 X=北、Y=上、Z=东。
- 技术栈：Vite + TypeScript（无框架）+ Three.js；KaTeX 字体；手写 Canvas 图表。
- **平台范围**：网页保留仿真、教材、手动调参和原有对照／批量实验；包含 AI 的调参工作台仅在 Windows x64 桌面版提供。真机不在桌面版验收范围内。

## 当前机器口径

<!-- baseline: bc95b96db048ef13e5952ee76200e911331368c8 -->
<!-- 基线口径：上一行是本轮 CI 证据（run 42384961739 的 head）的提交；本机长稳/视觉/性能报告采集于 e9b1edd，两者产品源码摘要同为 2bb7ea30（其间只有 scripts 与文档改动），所以证据仍然有效。 -->
<!-- counts: experiments=19 demos=8 selftest=126 smoke=129 docpages=15 -->
<!-- verify: check=155 contracts=yes status=yes smoke=129 budget=19 evidence=yes -->
数值自检 126 + 场景几何 10 + HTML 契约 15 + 文档基准 4

- `npm run check` = selftest（126）+ scenecheck（10）+ htmlcheck（15）+ doccheck（4），共 **155 项**；随后执行 contracts、statuscheck 与 evidencecheck。
- `contracts` 链（每个文件都是独立反例集）：time / schema / doc-search / formula-copy / archive-ui / lifecycle / worker / comparison（配置、报告、Worker、UI）/ 参数任务 / 学习活动 / 事件与可观性 / 回看与 ESKF / 估计器诊断 / trace / catalog，以及 node:test 的 soak / evidence（含测试现场归属）/ smoke-verdict / status / budget 契约。
- `npm run budget` = **19 项**产物预算；判定在 `scripts/budget-core.mjs`，报告名义上限／有效门槛／剩余／基线增量。
- 浏览器冒烟声明 **129 项**（app 108 + devices 21）；驱动器比对的是**完整集合**（清单 `scripts/smoke-manifest.json`，由契约测试守着不漂移），不是 PASS 行数。

## 验证流程

代码修改后的验证顺序：

```bash
npx tsc --noEmit
npm run check
npm run build
npm run budget
npx tsx scripts/doccheck.ts --recompute
node scripts/evidencecheck.mjs --require-source --require-build   # 严格验收：源码 + 产物 + 被服务产物身份
```

需要浏览器验证时，源码或入口 HTML 改变后必须重建并强刷；预览统一 4173 端口。

### 测试现场与磁盘归属（2026-11-19）

- 本项目管理得住的浏览器 profile、临时构建与下载产物，默认全部落在 `D:/test-artifacts/quaternion-attitude`，
  按用途分目录：`smoke/`、`soak/`、`evidence-contract/`、`build-probes/`、`perf/`、`visual/`、
  `postdeploy/`、`screenshots/`、`ci-downloads/`、`hw-soak/`。
- 唯一入口是 `scripts/test-artifacts.mjs`：`testArtifactRoot(kind)` 建根、`testArtifactTempDir(kind, prefix)`
  每任务 `mkdtemp` 独立目录、`cleanupArtifactDir(dir)` 尽力清理（Windows 文件占用时只告警，不改变结论）。
  不修改全局 `TEMP`，不共享浏览器 profile。
- 覆盖范围：浏览器冒烟（`SMOKE_PROFILE` 可显式覆盖）、batch/reconnect/teaching 长稳、证据契约夹具、
  体积归因重建、CI 产物下载、性能/视觉/探针/截图/部署后 smoke。`hw-soak` 的 profile 为保留原生设备
  授权而**故意不自动删除**，但位置同样在 D 盘。
- 进程生命周期：冒烟达到 10 个标签页会主动重建浏览器，重建时**旧 profile 也删除**；失败候选浏览器的
  profile 在候选尝试结束后延迟补删；Chrome 优先于 Edge（本机 Edge 启动失败会晚一步 relaunch 并重建
  profile，清理后仍可能留下目录）。2026-11-19 实测：app 97/97、devices 20/20 后 D 盘 `smoke/` 为空、
  无残留浏览器进程；20 s 长稳与教学负载后 `soak/` 为空；`size:report` 重建后 `build-probes/` 为空。
- `QUAT_TEST_ARTIFACT_ROOT` 只改变根位置，不改变「每任务独立目录 + 收尾清理」；D 盘不可写时脚本直接失败，
  不会静默回退到 C 盘。清理前先确认没有运行中的浏览器或长稳进程。
- **异常残留自动清理**：`testArtifactRoot()` 每进程最多触发一次 `pruneTestArtifacts()`，默认只删白名单 kind 下
  超过 24 h 且未被浏览器占用的单任务目录；`QUAT_TEST_ARTIFACT_MAX_AGE_MS<=0` 可关闭。新目录、活跃目录或
  占用查询失败的目录全部跳过；`_migrated-c-temp/`、`_ops/`、`hw-soak/` 永不在自动清理范围。
  模型对这些临时任务目录的自主删除授权与完整保留清单见根目录 `AGENTS.md`。
- **迁移归档已删除**：C 盘旧测试现场共成功迁出 766 个目录；24 个 smoke profile 与 2 个 Puppeteer 默认
  profile 因仍被旧浏览器占用而跳过。`_migrated-c-temp/` 中约 **19.3 GiB** 的可再生测试现场经所有者授权后
  已于 2026-11-19 删除，D 盘可用空间由 **61 GB 增至 81 GB**；`_ops/` 仅保留几十 KiB 的迁移/盘点报告。
  完整实施回执见 [`TEACHING-REVIEW-FOURTH-2026-11-18.md`](TEACHING-REVIEW-FOURTH-2026-11-18.md) 第 7 节。
- 边界：浏览器安装目录、npm/Node 全局缓存、其他工具的私有临时目录不归本项目控制，因此不承诺迁到 D 盘；
  全局 `TEMP` 环境变量也没有改。项目内的 `dist/`、`docs/generated/`、`screenshots/` 本来就在 D 盘工作区。

```bash
# 驱动器自行启动／停止预览；不要同时占用同一个端口
node scripts/ci-run-smoke.mjs --shard=both --runs=1
# 或先在独立终端运行 npm run preview，再执行 npm run smoke
```

UI 变化还需截图与控制台检查。页面缩放、纯文字放大与读屏是**三套不同的验收项**（见 [`ACCESSIBILITY-ACCEPTANCE.md`](ACCESSIBILITY-ACCEPTANCE.md)），不能用 DPR 变化互相替代。

## 架构速览

| 文件 | 职责 |
|---|---|
| `src/core/quat.ts` | Hamilton 四元数、指数积分、Euler／轴角／Slerp、旋转与矩阵 |
| `src/core/world.ts` / `imu.ts` / `scenarios.ts` | 真值世界、IMU 误差模型与机动剧本 |
| `src/estimators/index.ts` | 五算法统一接口与遥测（修正项遥测见 SW-02） |
| `src/core/solve-loop.ts` | UI／runner／Worker 共享解算抽帧、FIFO 分拍、粗对准与校准链 |
| `src/core/runner.ts` | 无 DOM 单种子、trace、**异步出口（片预算 + shouldCancel）**、批量统计与取消内核 |
| `src/core/runner-ui.ts` / `ui/learning-panel-ui.ts` | 生产动态入口的具名适配层；测试 helper 保留原模块，Worker 不反向引用 UI |
| `src/scene/orbit-controls.ts` | 教学视图轻量轨道控制器：旋转、平移、滚轮、捏合、阻尼、边界与 dispose；独立 6 项契约 |
| `src/core/replay*.ts` / `truth-track.ts` | CSV 解析（显式时间单位）、有效时间轴、背压播放与真值插值 |
| `src/core/experiment-config.ts` / `experiment-archive.ts` | 配置 schema、迁移、规范化与档案解析（同一份白名单） |
| `src/core/archive-ui.ts` | 档案控件写入计划、量化（网格内夹取）与预测读回 |
| `src/core/csv-export.ts` | 不读 DOM／活状态的记录快照纯序列化；全帧源 IMU 保留缺磁标记，有完整参考时附四元数，导出列序与六位小数格式固定；装配与下载仍在 main |
| `src/core/transport-session.ts` / `reconnect.ts` | API 会话所有权、隔离队列、释放与重试策略 |
| `src/ui/doc-search.ts` | **文档全文搜索纯函数**（索引/打分/片段/转义/键盘移动） |
| `src/ui/learning-panel.ts` / `learning-store.ts` | 预测、复算和反馈。网页按活动保存完成标记与笔记，记录上次所选题目。桌面端限本次会话 |
| `src/ui/mahony-frame-worked.ts` | 在回看帧上对照消费输入、门控、P/I、积分结果与同帧参考 |
| `src/ui/telemetry-diagnostics.ts` | **C/D 诊断服务**：按需挂载可观性/事件/回看/ESKF 面板，管理回看帧与单步采集开关 |
| `src/core/event-recorder.ts` / `event-timeline.ts` | 观测边沿归并、有界事件时间轴与 runId 隔离 |
| `src/core/observability.ts` | 分轴误差与观测状态解释（只读遥测，不下系统级结论） |
| `src/core/review-buffer.ts` | 有界回看帧缓冲、真值/消费输入/遥测快照与容量隔离 |
| `src/main.ts` | DOM／Three.js 装配层；仍承担批量、校准、档案、导出等流程，待继续拆分 |
| `src/workers/batch.worker.ts` | 批量评测 Worker、心跳与协作取消 |
| `src/core/tuning-worker.ts` / `src/workers/tuning.worker.ts` | 按需调参执行器与薄入口；显式安装时创建独立任务/留出/AI 轮次状态，导入无副作用 |
| `scripts/build-provenance.mjs` / `served-build.mjs` | 构建溯源与"被服务产物身份 + 采集漂移"核对 |
| `scripts/smoke-manifest.mjs` / `smoke-verdict.mjs` / `ci-registration.mjs` | 冒烟完整集合清单、统一判定与 CI 登记判定（纯函数） |
| `scripts/budget-core.mjs` / `distbudget.mjs` | 预算纯函数判定（有效门槛/剩余/基线增量）与测量报告 |
| `scripts/evidence-report.mjs` / `evidencecheck.mjs` | 按类型解析报告正文、索引与正文/构建/被服务产物交叉校验 |
| `scripts/size-report.mjs` / `perf-report.mjs` | 体积归因（sourcemap）与真实页面性能实测 |
| `scripts/*contract*` | 时间、schema、文档搜索、生命周期、worker、trace、soak、evidence、smoke 判定、status、budget 反例 |
| `scripts/browser-smoke.mjs` | 浏览器端到端检查（app/devices 分片，结构化结果 + 完整集合比对） |

## 关键约定

- `SolveLoop` 是调度语义的唯一来源，禁止再写第二套抽帧／粗对准。
- 回放必须背压、不得丢源帧；实时入口拒绝／丢弃要可观测。
- CSV 是源 IMU 行日志，不是 solve trace；逐子步对齐用 trace 契约。
- `ExperimentArchive.restore = "config-only"` 不恢复曲线、当前时刻和运行快照。
- parser 接受的对象必须安全渲染、应用、深拷贝和再导出；失败返回值与异常边界必须清楚。
- 任何旧 session、通知或批量任务均不得污染／关闭新会话，不能用计数归零替代真实释放。
- **证据不许"贴摘要"**：报告正文、索引、源码摘要、产物摘要与被服务产物身份五者必须能互相核对；
  源码或产物一变，旧证据就整次作废（`evidencecheck --require-source --require-build`）。
- 基准数字来自 `docs/generated/benchmarks.json`；正文数字块由生成器渲染，禁止手改。
- `.zcodeignore` 是本地工具文件：禁止修改、提交或删除。

## 文档入口

- [桌面自学与姿态解算实验平台工程计划](SELF-STUDY-ROADMAP.md)列出五个建议阶段及逐项回执。五个阶段已完成。B1、E1、E3 的完成依据和未测范围见[阶段 B 回执](SELF-STUDY-ROADMAP.md#阶段-b-回执)和[阶段 E 回执](SELF-STUDY-ROADMAP.md#阶段-e-回执)。

### 使用与验证

- [Windows 桌面调参与交付](DESKTOP-TUNING.md)：架构、可运行包与各候选的验收边界。
- [AI 调参数值约束](AI-TUNING-PLAN.md)：四算法、数据用途与留出规则；阶段 4 真机未实施。
- [AI 改进与验收记录](AI-TUNING-IMPROVEMENT-PLAN.md)：v0.5.x 行为整改与实测。
- [验证证据](VERIFICATION-EVIDENCE.md)与[可访问性验收](ACCESSIBILITY-ACCEPTANCE.md)：验证范围、证据索引与未测项。

### 规格与历史

- [变更日志](CHANGELOG.md)与[质量复核历史](QUALITY-AUDIT-HISTORY.md)：发布、决策、历次复核与原文索引。
- [软件路线图](ROADMAP.md)、[软件改进方案](SOFTWARE-IMPROVEMENT-PLAN.md)与[性能优化方案](WINDOWS-PERFORMANCE-OPTIMIZATION-PLAN.md)：早期工单、实施方法与实测。
- [教学交互规格](TEACHING-INTERACTION-EXPANSION-PLAN.md)、[C/D 接线决策](CHANGELOG.md#2026-11-16--cd-接线-p2一次性有归因调线并接线完成)与[教学缺陷整改](TEACHING-FIX-PLAN.md)：教学产品行为、体积取舍与反例。
- 教学复核：[第二次](TEACHING-REVIEW-2026-11-17.md) · [第三次](TEACHING-REVIEW-2026-11-18.md) · [第四次](TEACHING-REVIEW-FOURTH-2026-11-18.md) · [第五次](TEACHING-REVIEW-FIFTH-2026-11-19.md)。
- [研究笔记](RESEARCH-NOTES.md)：外部资料与公式摘录。

<!-- current:end -->

<!-- history:begin 历史细节由 QUALITY-AUDIT-HISTORY 与 CHANGELOG 承载 -->

## 历史说明

旧轮次报告、满分自评与路线图结论是历史记录，不再视为当前承诺。后续复核已经发现新的内部反例，软件结论以本页、质量复核历史索引与软件实施方案为准。

以下阶段快照保留当时的构建身份、门禁数字和未验范围，不作为当前合并提交的验收。同一阶段的详细实验与发布记录见[变更日志](CHANGELOG.md)。

## 桌面工作台合并前快照

> **v0.6.0 便携首发准备（2026-12-09）**：公开分发仅 Windows x64 便携 EXE 和 SHA-256；安装包不发布。发布前补强两处边界：回环 AI API 校验应用窗口授权，换服务地址时不默认沿用旧 Key。修复源码 `356518183a2767be80a0f1fd534b29cf`（155文件），网页 `356518183a27-1fb2c70ab131ac45`，桌面 `356518183a27-d3a94a22884dc14b`。基础门禁、双构建、预算19/19、教材复算和严格证据绑定通过；本地新便携包9/9、同ASAR解包版26/26，16张截图逐张复核、145/145命中点通过。末尾空白清理后的待提交源码 `6ca7e7bb3cdc6d7a7ab95e2986d89d87`，82个功能前端文件逐字节一致，基础门禁及严格绑定重验通过。未上传任何包；最终便携包须从精确发布提交重建、复验并回核下载。旧候选、原件及限制见[桌面工作台§5.7](DESKTOP-TUNING.md#57-便携首发与凭据复核2026-12-09)。

> **v0.6.0 本地候选（2026-12-09，已打包、未发布）**：只统一项目／锁文件版本，不改依赖和产品功能。源码 `ee588b2112dd87c605e5685e8df19bcb`（155文件），网页 `ee588b2112dd-1fb2c70ab131ac45`，桌面 `ee588b2112dd-d3a94a22884dc14b`。基础门禁、双构建、预算19/19、独立体积报告及严格证据绑定均通过。Windows x64 便携包和 NSIS 安装包已生成；包内及 Windows 版本资源一致，50项包清单、SHA-256 独立复算及 `latest.yml` 一致性检查通过。旧前端功能文件及48项归档内容逐字节不变；旧包完整归档，上一轮9/9便携运行验收保留原身份，不算本轮新 EXE 的运行验收。当前包路径、哈希与结果见[桌面工作台§5.6](DESKTOP-TUNING.md#56-v060-本地候选打包2026-12-09)。仅完成第1项；未启动新包或执行安装／卸载，未提交、推送、部署或发布。

> **命名服务扩展与便携版复验（2026-12-09，本地通过、未发布）**：桌面端已支持命名服务的新增／改名／删除／切换、每组常用模型及手填。配置和 Key 用系统加密保存在 `userData/ai-profiles.enc`；Key 不回传、不写浏览器存储或报告，成功落盘后才更新内存，切换撤销旧确认，重启不恢复测试通过状态。密文读写同限512 KiB；存储失败不降级明文、不覆盖损坏原件。未加入自动模型查询或 JSON 批量导入。源码 `8c15a41fdf79237895d8db3a7ef0554e`（155文件），网页 `8c15a41fdf79-1fb2c70ab131ac45`，桌面 `8c15a41fdf79-d3a94a22884dc14b`。本轮只修探针：以宿主侧读真实状态取代依赖渲染帧的等待。基础门禁、双构建、预算19/19及严格证据绑定通过；两份新包的 ASAR 与上轮逐字节一致、50 项归档清单校验通过。新便携版完整流程9/9（ESKF 12网格、模拟401恢复、4个AI候选本地复算、8种子留出、应用读回、报告下载／只读导入），10张截图逐张复核、50/50命中点，无非预期控制台错误或页面异常，正常退出及3个端口释放。上轮网页app108/108、同ASAR解包版加密生命周期25/25，未重复执行。两包路径、哈希及旧失败见[桌面工作台§5.5](DESKTOP-TUNING.md#55-便携版探针与重新打包复验2026-12-09)。NSIS安装／卸载、干净机器及真实模型增益未新增验证；未提交、推送或发布。

> **发布前本地审查（2026-12-08，未推送）**：修复两处检查接线缺口：CI gate／部署verify增加桌面构建与双目标边界检查，标准契约链加入包反例，`desktop:pack` 自动调用包内容检查。源码更新为 `453652464e3b18da7407de72b9f345be`（154文件），网页 `453652464e3b-1fb2c70ab131ac45`、桌面 `453652464e3b-975288cc1d34ad88`。`tsc → check → build → budget`、双构建、教材复算、体积独立重建及严格绑定通过，预算19/19、网页JS gzip仍301,824 B。首次标准打包因Electron下载600000ms超时退出1，复用本地已校验运行时后两包生成及内容检查通过。独立比较89文件，仅两份溯源JSON变化，87个产品文件字节一致；本轮未重复浏览器／生命周期验收，下段原运行记录保留384e58…身份。当前同名包的路径／新哈希见[桌面工作台§5.3](DESKTOP-TUNING.md#53-发布前本地审查2026-12-08)，日志 `D:/test-artifacts/quaternion-attitude/contracts/desktop-review-1Rg6dB/`。本机无可用Windows Sandbox，安装器交互、干净机器等边界不变；未提交、推送或触发远端CI。多组命名服务配置与模型切换仅评估体积，待用户决定是否实现。

> **桌面独占调参工作台（2026-12-08，本地交付完成、未发布）**：整个调参工作台已限定于 Windows 桌面构建，网页版保留仿真、自学、手动调参与原有对照／批量实验。源码 `384e58b0d6e523e30b9ab541a350e256`（154 文件），网页 `384e58b0d6e5-1fb2c70ab131ac45`，桌面 `384e58b0d6e5-975288cc1d34ad88`。`tsc → check → build → budget`、双构建、教材复算、体积独立重建及严格绑定全部通过；预算 19/19，网页 JS gzip 301,824 B。最终网页应用冒烟 108/108（本轮未跑 devices 分片），便携 exe 的 9 组调参流程与同 ASAR 解包版 exe 的 9 组生命周期检查通过。10 张最终截图已由接管主代理逐张 Read，补充复核记录为 `contracts/desktop-closeout-bfOs44/visual-review.json`，原摘要的 pending 保留；10 次目标全矩形／五点命中通过，长表格与说明仍需滚动。正常与非预期 console error/pageerror 0，模拟 401 和导航拒绝日志单列。修复 Electron 特殊空白页导航并保留同源 Blob 报告下载；同 profile 重启配置清空、退出端口释放、Node 隔离通过。portable／NSIS x64 两包与解包版的 ASAR 一致，归档内49项文件清单已核对（48文件逐字节绑定，另核 package 入口和版本）；推荐直接运行 `release-desktop/Quaternion-Attitude-0.2.0-win-x64-portable.exe`，包名版本沿用 package 元数据。NSIS 安装器交互、独立干净机器、签名信誉、真实模型增益、实物和长稳未新增验证。计划、绝对路径、包哈希和过程失败见 [桌面工作台 §5](DESKTOP-TUNING.md#5-执行登记)；原始日志在 `contracts/desktop-handover-068Zp9/`，桌面截图在 `visual/desktop-smoke-vcHxU9/`，生命周期在 `contracts/desktop-lifecycle-RuJEh7/`（均位于 D:/test-artifacts/quaternion-attitude）。尚未提交、推送或部署，线上仍为下述既有版本。

## v0.5.x 与早期阶段快照

> **v0.5.2 发布（2026-12-07）**：报告复盘扩展、体积回收与真实服务补验已由 [PR #12](https://github.com/liuxiangfan/fly-web/pull/12) 合入 `master`，合并提交 `cd83ae71f039a96d7ff4572c060a3d88d807394d`。PR 的 [CI](https://github.com/liuxiangfan/fly-web/actions/runs/47814872313) gate、app108/108、devices21/21 与[完整套件](https://github.com/liuxiangfan/fly-web/actions/runs/47814872388) 129/129 通过；[生产部署](https://github.com/liuxiangfan/fly-web/actions/runs/47818889927) verify、deploy、部署后 smoke 与完整套件均通过。线上 `/build-provenance.json` 为 buildId `3a5dd2152429-81ac753b167e64fb`、源码摘要 `3a5dd2152429e17481b65af567371f6e`（148文件）、提交 `cd83ae71f039`；下载原件确认完整集合、0FAIL/0跳过/0重复且身份一致。发布结论仍为 AI 未必胜过本地策略；实采日志、真机与长稳未新增验证。
>
> **v0.5.2 后体积调线（2026-12-07，所有者授权）**：先做同源 A/B——terser ecma2022 与基线逐字节相同；移除 console 仅 -82 B 且改变调试行为；`moduleSideEffects:false` 将 three 整块摇空，属无效构建；主包/Worker/各 chunk 重复模块 0，跨 chunk 重复字符串仅 1275 B；17 个字体全部被引用。没有可采用的零风险减重，按最小整数仅将“全部 JS gzip”名义 `367→372 KiB`（有效 330.3→334.8 KiB，余约 4.6 KiB）；总产物、其余 17 项与 90% 规则不变，当前最紧项为总产物（余 2.6 KiB）。
>
> **真实服务补验（2026-12-07，已随 v0.5.2 发布）**：用户配置的 `deepseek-v4.1-flash` 已完成真实建议、复算与报告证据；下方“待配置”保留为前一阶段状态。原始ESKF三合成工况策略实际候选20/17/20，留出RMSE为7.949632/7.320594/9.090313°，不是等量对照；另对三条冻结路径各前17候选复算，补充留出7.954086/7.329377/9.265668°，均过接受规则；AI 未必胜过本地策略。两轮策略请求8个有效新增候选，服务报告34690 tokens，另有一次浏览器真实建议，不计入该用量；本次接管未新增模型请求。单场景浏览器锁定0.05/0.05，选参0.5607→0.1243°，独立8种子留出按下载原件分组计算0.559788→0.123008°，应用读回成功。初始真实探针因报告计数定位错误退出1，保留原件；定位修正后的假上游回归及保存的真实报告独立导入补验均通过，不伪称初始脚本整体PASS。真实25张＋假服务36张＋补验12张已逐图Read，补验12次全矩形/五点命中、0API请求、console error/pageerror 0（各保留4条ReadPixels性能警告）。等17原设计文字修正导致哈希失配，已在新现场按正确时间说明完成564次/0失败的同规则审计重算、设计/原报告/源码绑定一致；重复使用已观察的补充种子，不计新增未见验证。产品源码/构建仍为下方3a5dd…；详见[改进步骤§7.5](AI-TUNING-IMPROVEMENT-PLAN.md#75-真实服务与等候选数补充对照2026-12-07)，新现场 `contracts/tuning-live-handover-MiLYk1/`。真实结果回填后的完整门禁、教材复算、19/19预算及严格证据绑定通过，重建身份未变，日志 `final-gate.log`；模型断言后续仅改为报告自身记录并通过语法检查。真实日志、四算法普遍收益、长稳及真机仍未验证；原会话已停写/停止独占探针，8787配置代理保留；相关改动已随 v0.5.2 发布。
>
> **本机后续改进（2026-12-07，发布前阶段记录）**：报告新增 AI 假设与成功应用时间的可选兼容扩展，零新增候选仍保留原轮次/模型，旧报告缺字段显示“未记录”，导入只读；应用时间只在读回一致后写入。压缩器关闭函数内联的独立 A/B 回收总产物 4262 B、JS gzip 102 B。最终源码 `3a5dd2152429e17481b65af567371f6e`（148 文件）、构建 `3a5dd2152429-9cf8bf81c4737162`：完整基础门禁、教材复算、体积独立重建通过；旧链末步因体积索引陈旧失败，登记新报告后严格证据绑定通过。预算19/19、未调线，总产物余2635 B、全部JS gzip余109 B。报告/视图契约12/30项通过；浏览器 `visual/tuning-settings-fv05oY/` 完成12组检查、20张主代理逐图Read、55次全矩形及五点命中，覆盖应用前后真实下载与只读导入，正常/非预期console error及pageerror均0（两条故意HTTP错误、四条ReadPixels性能警告单独保留），首尾身份无漂移。因全局压缩改动另补完整冒烟129/129（app108＋devices21），0FAIL/0warning/无遗漏或非计划重启、服务身份与首尾绑定通过。真实模型接入/增益与实采日志仍待配置或数据；本轮没有真实模型请求、长稳或真机验收。详情见 [改进步骤 §7.4](AI-TUNING-IMPROVEMENT-PLAN.md#74-本轮执行与接管验收2026-12-07)，日志及完整冒烟原件位于 `contracts/tuning-review-smoke-IMkyk0/`。

> **v0.5.1 发布代码：`master` · [Release](https://github.com/liuxiangfan/fly-web/releases/tag/v0.5.1)（2026-12-07）**。AI 设置、连接测试与失败恢复、静态指标和只读报告复盘已由 [PR #11](https://github.com/liuxiangfan/fly-web/pull/11) 合入，合并提交 `bd7fb96d372e458f0f1f1d2e3dad0b4de2fe608f`。PR 的 [CI](https://github.com/liuxiangfan/fly-web/actions/runs/47744997415) gate、app108/108、devices21/21，以及[部署验证](https://github.com/liuxiangfan/fly-web/actions/runs/47744997447) verify、完整套件129/129均通过；下载原件确认0FAIL/0冒烟warning、完整集合与测试提交身份一致。
>
> **生产身份与边界**：[首次生产运行](https://github.com/liuxiangfan/fly-web/actions/runs/47746919351) verify/deploy通过，合并提交线上构建 `c853c5a08407-f1bfef1cc00be4df`、源码摘要 `c853c5a084079134f53689325988dc93`（148文件）；Git blob独立重算及本机部署后smoke均通过，HTTP200、时钟/五行评测/Canvas/页面与HTTP身份/控制台零错误。完整套件单独核验，最终发布提交与部署结果登记在Release；此文档回填也会自动部署，标签固定到验收通过的精确提交，以线上 `/build-provenance.json` 对照。保持桌面个人自学方向，AI通过本机 `npm run tuning:serve` 使用；未新增真实模型增益、长稳或真机验收。依赖锁未变，安装审计18项告警及Actions弃用提示保留，已核对当前生产/代理路径无相关可达触发点，开发和测试工具链仍需后续升级。
>
> **上一正式版本 v0.5.0（2026-12-06）**：四算法仿真／日志调参与有限 AI、shader 减重、760 px 工作台修复和中英文 README 已由 [PR #10](https://github.com/liuxiangfan/fly-web/pull/10) 合入 `master`，代码合并提交 `24fc2692f870ba602ea87ed9e597e319f762aedb`。
>
> **v0.5.1 发布候选（2026-12-07）**：AI 设置、连接测试、指标与只读复盘已完成本机复核；额外修复 Key 空白/截断脱敏、跨页面配置回读撤销旧确认及运行中展开设置解锁补读，假上游夹具限制出站。冻结源码 `c853c5a084079134f53689325988dc93`（148 文件），构建 `c853c5a08407-236c01c1ab4a656c`。完整门禁、教材复算、体积独立重建及严格证据绑定通过，预算 19/19、无新增调线；代理/连接/视图/策略契约分别 30/46/27/9 项通过。`visual/tuning-settings-WNTKgr/` 的 11 组浏览器检查、15 张逐图 Read、42 次760 px矩形与五点命中通过；正常路径和非预期控制台错误、页面异常0，故意接口错误2、ReadPixels warning4。真实模型增益仍未验证。此段保留提交前冻结验收，正式发布身份以顶部生产记录、Release与线上溯源为准。
>
> **本机改进（2026-12-06 阶段记录）**：2026-12-06 完成 [AI 调参改进步骤](AI-TUNING-IMPROVEMENT-PLAN.md)：工作台新增“AI 设置”（Base URL/Key/模型，运行时保存、无需重启代理）与显式“测试连接”；静态指标改为漂移 RMS/最大漂移角/最大帧间角速率，非 ESKF 补逐配对退化说明；只读报告导入复用结果表并独立展示；取消与留出登记提示细化。最终构建 `ad8e6231d75e-48915bb15ae996db`，源码摘要 `ad8e6231d75e963b92c4fc8d9b6cb030`（148 文件）；完整 `tsc → check → build → budget` 退出 0，预算 19/19（所有者授权仅将总量 2304→2309 KiB、全部 JS 365→367 KiB，余 0.3/0.6 KB）。契约：代理 27/27、连接 34/34、视图 20/20、策略对照 9/9。浏览器用本机假上游验证保存/测试/401 恢复/12 网格/AI 复算/760 px 命中，未连真实模型；真实 AI 增益、完整冒烟与长稳未重跑，未提交或部署。证据：`contracts/ai-improvements-oQrL1f/`、`visual/ai-settings-oQrL1f/`。
>
[PR CI](https://github.com/liuxiangfan/fly-web/actions/runs/47645063097) 的 gate、app 108/108 和 devices 21/21 通过；[PR 部署验证](https://github.com/liuxiangfan/fly-web/actions/runs/47645063173) 的 verify 与完整套件 129/129 通过。[生产部署](https://github.com/liuxiangfan/fly-web/actions/runs/47646308122) 的 verify、deploy、smoke-suite 全部通过，下载的结构化报告核对完整集合、0 FAIL、0 warning 与提交身份。代码合并后的线上构建为 `1ac59bf91076-f103e20db778e72f`，源码摘要 `1ac59bf910763654f2913fcee5331f15`（147 文件）；与 Git blob 独立重算一致。提交前本机 `a1eb…` 摘要因 CRLF／LF 字节不同，仅保留为对应本机冻结验收，不冒充线上构建。自动及本机独立部署后 smoke 均确认 HTTP 200、时钟推进、五行评测、Canvas、页面／HTTP 构建身份匹配、控制台错误0。另用真实 GUI 打开工作台、核对四算法入口、切换 ESKF 与760 px布局，4张新图已逐张 Read，console error/pageerror 0、ReadPixels warning4，无AI请求；未在公网重跑选参或留出。证据在 `D:/test-artifacts/quaternion-attitude/contracts/publish-v050-LFzZok/`；CI 原件在 `ci-downloads/v050-*`。发布记录回填仅修改文档，会再触发部署；Release 标签固定到回填后的精确提交，最新身份以线上 `/build-provenance.json` 与 Release 标签核对。预算仍19/19、未调线，未新增600 s长稳、真机或真实模型请求。
>
> **提交前本机冻结验收（保留原构建）**：源码摘要 `a1eb5dddff996e3e362d98c86f670a16`（147 文件）。完整 `tsc → check → build → budget`、教材全量复算、体积报告独立重建与 `evidence:verify` 全通过；shader 契约 `2/2` 覆盖 141 命名条目／139 种内容，token、宏和循环展开边界一致。预算 `19/19`，全部 JS gzip `335173 B / 336384 B`，余 `1211 B`；总产物 `2119413 B / 2123366 B`，余 `3953 B`。相对提交后独立基线净减少 `570 B gzip / 3660 B 总量`，未调线；gzip 尚未取得 3–5 KiB 余量。760 px 工作台统一 body 纵向滚动，操作栏／报告栏贴边并留出滚动避让。`tuning-layout-xv2Mqr` 完成三视图实际渲染、ESKF 日志 12 网格＋独立留出、760 px 真实应用／下载／只读导入；滚到底部检查操作栏贴边，关键按钮和只读提示均通过全矩形＋中心／四角命中。72 张截图由主代理逐张 Read，console error/pageerror 0、ReadPixels warning4，0 AI 请求，首尾源码／产物／服务／页面身份一致、无漂移。ESKF 锁定 `0.06/0.07`，选参 `0.5674→0.1432°`、留出 `0.5462→0.1240°`；使用 World 合成 CSV，非实物数据。1024 px 初态数值卡片与机体左侧仍局部叠压，部分表格与长文需滚动，不宣称整页全部内容完整入镜。前两批 `b964…` 过程证据保留，报告提示曾被底栏遮挡，不能用于当前验收；最终新图复核代理停滞后已停止，主代理直接完成72/72。门禁日志：`D:/test-artifacts/quaternion-attitude/contracts/release-layout-verified-BlgPgn/`；截图与下载：`D:/test-artifacts/quaternion-attitude/visual/tuning-layout-xv2Mqr/`。
>
> **调参工作台**：四轴姿态视图中，从右侧控制台工具条下方一键打开，不占用折叠分区。先在选参集完成本地对照；四算法的 AI 为可选的 2 次请求、每轮最多 4 个新候选，累计最多 8 个 AI 候选、与网格合计最多 20 个。α 分列入带时刻与稳态波动；ESKF 仿真固定 20 s、3 选参/8 留出，日志按实际时长和独立批次复核，两来源均用 4×3 网格。NIS/NEES 仅诊断且附各自有效样本数，数值健康检查覆盖完整 6×6 P，逐项显示改善与退化阈值及接受/拒绝原因。最后用未见过的独立数据复核一组锁定值，通过且现场未变才可应用，只修改所选算法的 `Kp/Ki`、`β`、`α` 或两项噪声 σ。AI 复算后保留候选卡片，已提交卡片不能重用。报告保留全部证据，导入只读。本地代理只有确认才转发摘要；AI 接口不经离线缓存。默认 4173 预览不自动换端口，开发 AI 代理默认 8787；打包桌面程序自行管理随机回环端口，无需访问固定地址。本轮独立联调曾用 8788/8789，临时 8789 实例已停止。
>
> **数据边界**：实录物理评价需要显式确认外部参考与对齐；留出另确认独立批次。静止评价另需确认静止，无真值仅作行为诊断，不开放物理应用。日志 ESKF 可计算 NIS 和有姿态参考时的姿态 NEES，缺少零偏真值时不计算零偏 NEES；稳态窗口按真实首个解算时刻校验。用途记录仅覆盖同一浏览器配置与来源地址；无法证明真实采集完整性，不覆盖实物或固件写入。ESKF 两噪声为当前实现下的经验 σ 参数，并非直接的 Q/R 矩阵元素：陀螺项按 σ²dt 注入，观测 σ 为无量纲，同时耦合归一化加计和磁方向残差；NIS/NEES 不等同严格卡方一致性证明。
>
> **历史构建与验收（该阶段修复后新构建，全部通过）**：`33ce541864a4-2b9e1311a7166393`，源码摘要 `33ce541864a41c7cf13a46d8820e57f3`（147 文件）。完整 `tsc → check → build → budget` 通过，预算 `19/19`，本阶段未再调线；全部 JS 名义 `365 KiB`、总产物 `2304 KiB`。精确：全部 JS gzip `335742 B`、有效门槛 `336384 B`、余 `642 B`；总产物 `2123073 B`、有效门槛 `2123366 B`、余 `293 B`。体积报告按新构建独立重建并登记，`evidence:verify` 的源码/产物/被服务产物三层绑定通过。定向浏览器 `tuning-source-zBpzCE`：α 两轮假上游、ESKF 本地三模式，同文件/时移副本拦截、独立批次确认、仅目标参数读回、六份报告实际下载与只读导入通过；110 张截图逐张复核无阻断，console error/pageerror 0、ReadPixels 性能警告 4。α 锁定 `0.05 s⁻¹`，选参 `2.1189→0.1851°`、留出 `2.0919→0.1565°`；ESKF 锁定 `0.06/0.07`，选参 `0.5674→0.1432°`、留出 `0.5462→0.1240°`；静止/诊断仅探索、不解锁应用。定向新增契约：日志 `32/32`、导入 `1/1`、报告 `10/10`、代理 `13/13`、ESKF 统计 `21/21`；其余契约随完整链通过。数据均为 World 合成 CSV，不是硬件实录；本轮未发送真实模型请求。窄视口仍有吸顶头部裁切导入按钮、候选表末列需横向滚动，不宣称取景外内容完整可见。同构建独立复验 `tuning-source-wARefr` 再次通过，110张截图按38＋37＋35逐张Read完毕，console error/pageerror 0、ReadPixels warning4；760 px的底部报告按钮与应用按钮上缘局部裁切仍保留，截图不足以证明窄窗口全部控件可达。六份下载报告哈希及结束无漂移已核对，完整门禁、教材全量复算、体积独立重建与严格绑定再次通过，未调线；执行日志在 `D:/test-artifacts/quaternion-attitude/contracts/review-final-zQvUpP/`。
>
> **前序构建真实建议往返（仅对应修复前 `e718…`，2026-12-06 复核）**：`tuning-source-QSo9QI` / `tuning-source-MxxhSb` 各完成一次 HTTP 200 建议响应，模型标记 `deepseek-v4.1-flash-1017`。α 建议量化后全部重复、0 新增 AI 候选；ESKF 4 个新增 AI 候选完成复算但未胜出。最终均为本地网格值：α `5→0.05 s⁻¹`，留出稳态 RMSE `2.091901→0.156458°`；ESKF `1.99/0.005→0.06/0.07`，留出 `0.546158→0.123957°`。独立验证、应用读回和实际下载/只读导入通过，33＋36 张截图已由前会话代理逐张 Read 并接收复核结论；每批 console error/pageerror 0、ReadPixels warning4。每算法仅1段选参与1段留出，均为 World 合成 CSV、非硬件实录；未独立抓取代理之后的上游链路，现场完整快照未落盘。760 px ESKF 截图有按钮边缘遮挡、部分长文裁切，不宣称全部可见。原探针 `visualReview=pending` 保留，后续复核登记于变更日志。前会话7个直接子代理均已完成、临时8789代理已停止，本次未再发模型请求；所有者已于2026-12-06确认原父会话停止。该证据不对应修复后的 `33ce…` 构建，未用于本轮最终验收。详见 [变更日志](CHANGELOG.md)。
>
> **上一验收构建（本轮数据源扩展之前）**：`16eb54913586-f524234b34cec96b`；源码摘要 `16eb54913586f0c6da12f83dfd75c819`（147 文件）与产物一致。ESKF 统计/调参/解释/AI 契约 `20+44+39+6=109` 项已全过，含真实 Worker 52 次与 70 次复算；本轮 `tsc → check → build → budget` 全部通过，教材基准复算一致，体积报告独立重建逐 chunk 对齐，严格源码/产物绑定通过。Worker 薄入口实际回收 `936 B gzip`，历史报告提示修正后全部 JS 为 `333250 B / 325.4 KiB`。所有者本阶段单独授权仅将全部 JS 名义 `360→362 KiB`（有效 `324.0→325.8 KiB`，精确 `333619 B`），预算 `19/19` 通过，余 `369 B`；主包 raw `280.8 KiB`（余 `2.7`），总量 `2067.4 KiB`（余 `2.6`）。余量很小，后续功能仍需先做真实减重。
>
> **上一构建浏览器（`16eb…`）**：最终 `16eb…` 的 `tuning:kalman-ai-probe` 两轮假上游通过，8 个 AI / 20 个累计候选、非网格唯一锁定、8 个独立留出、仅两参读回及真实下载/只读导入；`tuning:kalman-probe` 复验本地对照、无改善禁用、历史报告提示和三视图。新 45 张截图（AI 36＋本地 9）均已逐张查看，无阻断问题；console error/pageerror 0，AI 探针保留 4 条 WebGL ReadPixels 性能警告。证据：`D:/test-artifacts/quaternion-attitude/visual/tuning-kalman-ai-FAkM33/` 与 `tuning-kalman-2jnM7m/`。
>
> **前序构建记录**：`0286…` 的旧算法/日志回归验证冷启动 0 调参请求、生产回放与 Worker 终态差 0；该构建经现有本机代理对 `deepseek-v4.1-flash-1017` 完成一次真实请求，锁定 `Qσ=0.34 / Rσ=0.05`，8 留出稳态 RMSE 均值 `0.559788→0.127640°`。浏览器摘要已核对，未独立抓取上游链路；真实模型证据在 `tuning-kalman-ai-t8JNcL/`，不算最终 `16eb…` 的同构建真实调用，也不代表第三方公网模型已广泛验收。
>
> **稳健性范围**：8 工况共 524 次运行或离线对照，5/5 通过相对验收规则；留出工况等权稳态 RMSE 改善 `0.492362°`，恒加速和协调转弯仍各为 `0/8` 入带，不能据相对通过宣称绝对精度达标。六份旧长稳/性能/视觉/五轮冒烟报告已标历史，保留原件；本轮未重跑全量冒烟或长稳，未接真机、未提交、未推送、未部署。上一已验收的 ESKF 本地 v1 构建为 `29a999eccdb0-50b12bb7b832834d`，仅作历史，详见 [变更日志](CHANGELOG.md)。
>
> **历史 · 教学交互分支（2026-11-16）**。阶段 A（单变量对照、任务条、参数反馈）与阶段 B（预测练习）已接入。C/D 在 [P1 实测失败](CHANGELOG.md#2026-11-16--cd-接线-p1实测失败并撤回)后，由所有者选择 [P2 一次性有归因调线](CHANGELOG.md#2026-11-16--cd-接线-p2一次性有归因调线并接线完成)（全部 JS 325、教学 chunk 144、总产物 2255 KiB）并正式接线。四个诊断面板在打开「玻璃盒」分区时按需创建；回看与 ESKF 采集各有显式开关；同时保留通用结构修复：共享转义、`worker-core` 统一（修复 Worker 反向引用教学 UI）、懒加载 chunk 不再首屏预加载。
>
> 文档更新：2026-11-07 · 分支已合并（PR #2 → master `db1a93f`）· 正式版 [v0.2.0](https://github.com/liuxiangfan/fly-web/releases/tag/v0.2.0) 已发布并部署。
> 线上 <https://fly_web.070616.xyz> 的 `build-provenance.json` 指向合并提交 `db1a93f`，`sourceDigest` 与冻结证据一致（`2bb7ea30…`）。旧预发行 `v0.2.0-rc.1` 保留，不再更新。
> 性能工作（软件渲染画质档、取消停止时刻口径、公式复制回退）的方法与后续工单见 [`WINDOWS-PERFORMANCE-OPTIMIZATION-PLAN.md`](WINDOWS-PERFORMANCE-OPTIMIZATION-PLAN.md)。

- 线上历史核对（2026-11-06）：当时线上提交 `58a11ba09a91` 与远端 master 一致，v0.2.0 修复当时尚未部署。

## 早期门禁口径与冻结记录

- **历史预算分类与调线**：本分支新增按需分类（目录 JSON、教学交互 chunk、诊断 chunk、CSV 导出 tools-ui、共享数值内核、Worker 入口），并把主包对 runner 的静态依赖改为按需加载。按 [P2 决策](CHANGELOG.md#2026-11-16--cd-接线-p2一次性有归因调线并接线完成)，仅调整三项并冻结新基线：全部 JS 325→292.5、教学 chunk 144→129.6、总产物 2255→2029.5 KiB；主包 283.5 KiB 等原有门槛不动。2026-11-20 所有者再授权：阶段3只读报告实测新增约 2 KiB gzip，仅全部 JS 名义 325→328 KiB（有效 292.5→295.2），其余上限不动（归因见 distbudget.mjs）。
- 本分支阶段1结构优化候选（2026-11-20）：源码摘要 `056916cd9100271bc844284b9b660e46`，构建 `056916cd9100-2ad7628585092553`（提交仍显示 `7d5cf97`，工作树 dirty）。全部 JS gzip **294905 / 有效 299520 B，余 4615 B**，18/18 预算通过；完整 check 与 **120 项浏览器**通过，批量 `mode=worker` 已恢复。旧 `b4894a07…` / `e90fe931…` / `2d93cd3d…` 只作历史。CI 未触发（未获推送授权）。
- **阶段1/2/3/5 全部完成并闭环（2026-11-20 最终候选）**：`sourceDigest=ed0f78fb0e2f756be234f370b1954f11`、`buildId=ed0f78fb0e2f-fd379a47f3f6d9f4`、`sourceFiles=135`（提交 `7d5cf97`，工作树 dirty）。复盘导航、只读实验报告（生成/导出/打印/导入不改配置）、文字三档、SW 等待确认更新与离线预热均落地，细节见 CHANGELOG 2026-11-20 各节。
- **最终门禁**：`npx tsc --noEmit` PASS；`npm run check` 全绿（155 基础项 + 全契约 + statuscheck + evidencecheck）；`npm run build` PASS；`npm run budget` **19/19**（全部 JS 名义经所有者授权 325→328 KiB，有效 292.5→295.2；贴线项：产物总量余 0.0 KB、全部 JS gzip 余 0.1 KB，已如实登记）。
- **最终证据**：本机五轮 **129×5 全绿**（app 108 + devices 21，零 warning；前两次尝试各有 1 轮环境类失败——渲染进程被系统回收/导航超时，第三次完整通过，过程不隐瞒）；三份 600 s 长稳全 PASS：教学 119 样本/9 真实换源/11 取消、堆水位 −0.984 MB；批量水位 +2.410 MB；重连 66/66 恢复、水位 +8.348 MB；末段与采样覆盖均过。性能 30.3 fps、真实输入 p95 5.910 ms、可交互 2424 ms、控制台 0。视觉 11 张逐张查看无重叠/溢出/空白画布，控制台 0。`evidence:verify` 三层绑定通过（7 条新 current 全部同身份）。复盘/报告/三档/更新横幅截图另存 `D:/test-artifacts/quaternion-attitude/visual/`。**发布状态（2026-11-20）**：PR #3（38d9883）与 PR #4（字体用例时序修复 511fb63）已合并，master `574bbf77`；Cloudflare 部署 verify/deploy/smoke-suite 三作业全绿，线上 buildId 与 master 一致、部署后 smoke 通过；Release **v0.3.0** 已发布（tag 指向 master）。读屏范围外、硬件为软件替身、GPU IBL 未实测的边界不变。
- **已知边界（如实登记）**：主包 index 仍静态引用 `teaching-ui`（RollingChart 与对照台共享 `ui/chart.ts`），教学 chunk 实际首屏加载且有空闲预取；按需分类预算口径不变，但若要做到「教学 UI 真正不首屏」需把 chart.ts 移回首屏侧并重新推导主包门槛，属另一轮结构专项，本阶段未做。
- **线上事件与横幅加固（2026-11-20）**：v0.3.0 部署窗口期有用户端出现「发现新版本」僵尸横幅（点击无反应）。定位：`updatefound` 在新 worker **安装失败（→ redundant）** 时同样触发，旧代码此刻挂起横幅且 `registration.waiting` 恒空、点击静默——横幅与页面本身都依赖的那次 CSS 404 属同一窗口期网络故障，站点资源实测全 200。修复：`src/main.ts` 横幅显隐严格绑定 `registration.waiting && controller`（statechange 同步，失败即收起）；无 waiting 时点击改为 `registration.update()` 主动复检。`sw-resilience-contract` 更新为锁该不变量（11/11）；双路径本地实测：正常更新（横幅出现→点击恰好一次刷新→接管→收起）与安装失败（横幅不再挂起），控制台 0。用户端历史卡死状态清站点数据即消。**预算**：修复使产物总量超零余量门槛 3 B，所有者授权名义上限 2255→2260 KB（有效 +4.5 KB），登记于 `distbudget.mjs` LIMITS.total。
- 前序候选体积（e90）：全部 JS gzip **295424 / 有效 299520 B（余 4096 B）**，raw 983509 B、12 个 JS；新候选加入 F-05/F-07 后仍需重采尺寸，预算已 18/18 通过。结构来源为移除 RoomEnvironment/PMREM、轻量轨道控制器、五估计器工厂去重及 runner/学习面板具名动态入口。IBL 反射取舍与高质量 GPU 未实测边界见第五次复核。

### 教学方案 F-05/F-07 补齐（历史候选）

- 评估补记为 [`TEACHING-REVIEW-FIFTH-2026-11-19.md`](TEACHING-REVIEW-FIFTH-2026-11-19.md) 第 11 节；不重新评分。
- **F-05**：传感器真实削顶分支提供可选只读信号；饱和、串口/BLE 断流与恢复、重连 attempt/success/exhausted、参数变化、视图切换、实验装载均进入事件时间轴。参数事件取最终生效值，程序化装载只记一条聚合事件。
- **F-07**：`diagFullP` 默认关闭；开启时在同一 `update()` 记录输入/预测/观测前后/最终共七处完整 6×6 P 独立副本，面板可展开；关闭时无额外字段且数值逐位一致。
- 新增 `imu-saturation-contract` 3 项、`eskf-fullp-contract` 4 项；事件/遥测契约扩正反例。冒烟清单 **120（app 99 + devices 21）**，新增用例已在两分片真实通过。
- 新候选证据已闭环：120×5、教学 119 样本/9 真实换源、批量 114 样本、重连 66/66、性能 31.1 fps/输入 p95 2.860 ms/取消 52.4 ms、11 张逐图与 strict 均通过。全部 JS gzip **296640 B，余 2880 B**；预算通过但 4 KiB 目标因功能扩展回退，已如实登记。教学领域复核、读屏、GPU IBL 与远端发布边界不变。

### 第五次结构减重专项历史验收（2026-11-19，前序候选）

- 评估文件：[`TEACHING-REVIEW-FIFTH-2026-11-19.md`](TEACHING-REVIEW-FIFTH-2026-11-19.md)。基线评分保留 **84/100 暂定**，不因减重自动加分。
- 全部 JS gzip 从第四次 **299442 B** 降至 **295424 B**，有效门槛不变，余量 **4096 B**；目标已达成。新候选 `sourceDigest=e90fe931c33d53fad2455d2650adcd92`、`buildId=e90fe931c33d-f56a3da77a48a479`。
- 结构改动：移除仅作反射点缀的 RoomEnvironment/PMREM；本地轻量轨道控制器保留旋转、平移、滚轮、捏合、阻尼与边界，新增契约 **6/6**；`createEstimators()` 统一五算法装配；runner-ui 与 learning-panel-ui 收窄动态入口，Worker 不反向引用 UI。
- 首次完整 check 因旧契约只接受字面量 `core/runner` 失败；已更新为接受 runner 或 runner-ui，仍要求动态加载、禁止静态引入。重跑 `tsc → check` 全部通过（155 基础项＋全契约 0 FAIL）。
- 新候选五轮 **117×5**、教学 600 s（119 样本、118 动作、9 真实换源、停载静默、堆水位 +2.681 MB／趋势 −0.778 MB）、批量 600 s（117 样本、水位 +4.278 MB／趋势 6.755 MB）、重连 600 s（122 样本、66/66 恢复、水位 +7.841 MB／趋势 17.309 MB）均通过；性能 30.4 fps、输入 p95 2.887 ms、取消 20.8 ms、可交互 3049 ms；11 张实际逐图无意外重叠、横向溢出或空白画布。strict 三层绑定通过。真实拖拽与暂停后滚轮改变相机位置已验证。高质量 GPU 的 IBL 外观未实测；读屏仍范围外，远端 CI／发布未授权。

### 第四次整改历史验收（2026-11-19）

- 教学命题：Ki=0.5 在固定无噪声 20 s 窗口里确实优于 Ki=0.05，不再把该实测事实判为错误；错误项改为“任何条件下越大越好且绝不振荡”。本窗口未实测大 Ki 振荡。门控教材、实验库、claim 与契约共用生产配置：20 s Mahony RMSE 15.2436°→12.5274°，改善 2.7163°、拒绝 8272 帧，峰值两侧同为 57.6005°，不承诺峰值改善。
- 真实换源量具：`teaching-load/v2` 调用生产 `replay.import()` / `replay.stop()`；保存 active false→true→false、source simulation→replay→simulation、消费 idx 与真实诊断 runId 推进。旧假换源教学报告保留正文与哈希，但降为历史 `invalid-source-switch`，仅供容量和内存观测。最终 `generated/soak-teaching-600-2d93cd3d-fourth.json` **600 s 通过**：117 样本、116 动作、9 次真实换源，runId 2→20，回放消费 idx 3–20；11 次对照取消均落定且无迟到回写（0.5–1.3 ms），控制台/动作错误 0；墙钟 600088 ms、最大采样间隔 7056 ms、同 run 累计时钟 355.694 s；回看 750 / 事件 512 封顶，停载静默；堆水位 +2.472 MB、峰值增量 26.810 MB、趋势 3.446 MB、末段 PASS，无豁免。停载边界是关回看/ESKF并暂停生产解算，事件记录器没有独立停采开关。
- 证据治理：视觉采集路径按完整 sourceDigest/buildId/UUID 独立，PNG 为 `localOnly:true`，本机有图继续核像素哈希；历史原件丢失条目记 `OBSERVED/unrecoverable`，未知覆盖关联为 null，不补造原件或完整 hash。
- 视觉复核：11 张新截图位于 `screenshots/visual-2d93cd3d5131d3eb6eeb9f594c4346c6/2d93cd3d5131-15c789e0829d1fe9/2c61c8f4-26c8-451b-a90b-9084b96838eb/`；本机后续图像输入成功，已实际逐张查看桌面、320/390/768、200% 缩放、三视图、文档与两种打印。未发现意外重叠、横向溢出或空白画布，控制台 0。早期同会话的图像不支持错误保留为过程记录，不再描述为本版无法看图；这不扩大为所有者逐图验收或读屏验收。
- 未闭环：至少 4 KiB 演进余量；FIX-16 远端 CI/发布未授权。读屏仍为范围外。

### 上一构建 `027b2d0c` 的历史验收（不作为第四次新构建验收）

- `npx tsc --noEmit`、`npm run check`（155 项基础检查 + 扩展契约链）、`npm run build`、`npm run budget`（18/18）通过。
- 浏览器完整集合：app **97/97**、devices **20/20**，合计 **117**，零 FAIL、零 warning、零未计划重启；app 的控制台零错误用例通过。
- 稳定性 **5×(app+devices)**：每轮 117 项完整集合、零失败／warning／未计划重启——`generated/stability-local-windows-027b2d0c.json`。
- 视觉 **11 张**（320/390/768/1440、200% 缩放、三视图、文档与打印；控制台零错误）——`generated/visual-evidence.json`；项目所有者已人工确认功能正常、无问题。截图按源码摘要存 `screenshots/visual-027b2d0c/`。
- 性能：墙钟 32.8 fps（软件渲染 Chrome）、真实输入 p95 2.9 ms、运行期 timer p95 12.9 ms、主线程取消 request→runner 74.5 ms / input→runner 75.1 ms、可交互 2389 ms、堆峰值 20.9 MB——`generated/perf-report.json`。
- 长稳 **600 s ×3**：批量 115 样本、仿真时钟 365.7 s、水位 3.2 MB／峰值 26.7 MB／趋势 9.9 MB；重连 66/66 恢复、122 样本、仿真时钟 422.7 s、水位 7.6 MB／峰值 26.5 MB／趋势 15.7 MB；教学负载 236 次动作（含 11 次换源）、回看峰值 643 帧、事件 512 封顶、停采后静默、水位 2.6 MB／峰值 29.8 MB／趋势 7.0 MB——`generated/soak-*-600-027b2d0c.json`。**注意**：四次复核实测该「换源」只改 `source-select` 的值，没有真正进入回放，11 次不计为有效换源覆盖；修复与重采见 `TEACHING-REVIEW-FOURTH-2026-11-18.md`。
- **二次复核 TQ-01～09（2026-11-17）**：固定教学基线与全 IMU 归零；偏航题三组倾角/纯偏航正负对照；Ki 题磁开+Δ≥0.5°；门控 claim 先装载 gate 实验；回看帧驱动观测/ESKF Inspector 并锁定游标；学习证据计划+各侧结构化结果绑定；新增 600 s 教学负载证据；旧 CI/部署标历史，截图按 sourceDigest 存放；预算通过结构合并与压缩压回门槛内。
- **教学小项（2026-11-17）**：`task-context.deviatingIds()` 成为 task-strip 与 markDeviation 共用的偏离策略，TaskKind/TaskDescriptor 复用同一类型；回看进入/上一帧/下一帧同步三张曲线与 IMU 游标、退出清空；claim 注册表 3→13，新增 10 条 run-experiment 覆盖实验索引主要结论，浏览器 claim 往返同时验证预测/实验/对照。
- **TEACHING-FIX**：FIX-01～FIX-13、FIX-17 已完成（证据 patch/选项实测判定、ESKF 重置雅可比、观测状态语义、回看状态字段、对照 stale、claim 教材往返、五算法事件、取消传播、任务条时序、8 行对照指标、四条浏览器完整路径、课程首步 `data-imu-mode` 根因；FIX-17 五题正反例与种子/初始姿态复核并整改）。FIX-14 读屏经所有者明确为范围外；FIX-15 经所有者人工确认；仅 FIX-16 待授权。
- **WP-03 A 定向优化**：canvas 尺寸未变不重设位图、曲线按 revision 脏绘制、INS 关态占位缓存、telemetry detail／评测表内容去重、非万向节视图不刷新 DOM；暂停 5 s 两条展开曲线各 46 次 render→46 跳过/0 绘制、评测表 10 次刷新/0 写 DOM，恢复播放后正常绘制。
- 严格验收：`npm run evidence:verify` 通过（8 条 current 源码/构建绑定证据，源码 `027b2d0c…` / 构建 `027b2d0c48c4-58d3f6a0…`）；旧 CI/部署条目已降为历史 scope，不再冒充当前源码验收。
- 视觉与读屏边界：新增 claim/预测/对照/回看 UI 已做模型截图与浏览器路径检查（1440/390、控制台零错误、无横向溢出）；项目所有者 2026-11-17 人工确认视觉功能正常、无问题；读屏经所有者明确为范围外（不需要该功能）。
- **仍未做**：仅 FIX-16 CI/线上核验与发布（需所有者授权推送）。FIX-14 读屏为范围外，FIX-15 已由所有者确认，FIX-17 已完成整改。

### v0.2.0 冻结证据（旧源码 `2bb7ea30`，不作为本分支严格验收）

- 稳定性 **5×(app+devices)**：每轮旧清单 **107 项完整集合**、零失败零 warning 零重启——`generated/stability-local-windows-2bb7ea30.json`。
- 长稳 **600 s ×2**：批量（常驻水位 0.9 MB、峰值增量 26.4 MB、趋势 6.0 MB、116 样本）与软件替身重连（4.6 MB、27.8 MB、16.7 MB、122 样本）——`generated/soak-*-600-2bb7ea30.json`。
- 视觉 11 张（320/390/768/1440 视口、200% 文字缩放、打印与三视图，控制台零错误）——`generated/visual-evidence-2bb7ea30.json`；性能 `generated/perf-report-2bb7ea30.json`（墙钟 58.9 fps、真实输入 p95 1.3 ms、运行期 timer p95 13.4 ms、取消 11.9 ms、堆峰值 20.9 MB）；体积归因 `generated/size-report-2bb7ea30.json`。
- 严格验收通过：`npm run evidence:verify`（源码摘要 + 产物摘要 + buildId 三层绑定）。
- **CI 侧五轮稳定性**：`workflow_dispatch` 在 Windows 上连跑 5 轮（run 42384961739，head `bc95b96`）——每轮旧清单 107 项、零 FAIL、零 warning、零未计划重启，登记为 `ci-stability-win-bc95b96`（current，`evidence:verify` 通过）；脚本按 artifacts 核对 workflow/job/attempt、冒烟步骤真的执行、五轮完整集合与 head_sha 绑定。
- **单浏览器标签页上限**：CI 上同一浏览器开到第 10~11 个标签页时渲染进程会被回收（两次同一位置；JS 堆 12 MB、工作集 812–863 MB，非内存耗尽）。现达到 10 个标签页即**主动重建**并记入 `plannedRecycles`；未计划的回收仍判本轮失败。
- **Windows CI**：提交 `2640153` 的 `gate`、`smoke-shards (app)` 87/87、`smoke-shards (devices)` 20/20 全绿，完整 `smoke-suite` 重跑后旧清单 107 个用例全部通过 / 0 FAIL / 0 warn（SW-10 事件→handler 0.3 ms、事件→runner 14.7 ms、timer p95 39.6 ms，修复前 302.5／314.4／326.2 ms）。提交 `e9b1edd` 的 `smoke-suite` 也已全绿；同轮 CI 的 app 分片仍遇到一次 Chrome 进程被回收（87 项本身全 PASS），现场记录显示当时 JS 堆仅 12 MB、DOM 1 个文档——**不是应用内存泄漏**，是 2 vCPU + SwiftShader 环境下的进程级回收，已加工作集采样继续观察。
- **提交 `b12b832` 两条工作流首轮即全绿**：`CI`（gate、app 87/87、devices 20/20）与 `Deploy`（verify、smoke-suite）均一次通过，未靠重跑；SW-10 事件→handler 0.2 ms、事件→runner 18.8 ms（来源 runner-stop）。软件渲染下关闭 GPU watchdog 后进程回收未再出现；工作集趋势约 2.5→2.8 GB，增长平缓（非泄漏）。
- 历史（保留不删）：线上部署 `95a80413`（run 42040828875）曾通过部署后 smoke；`42074606433` 那轮 smoke-suite 两项断言失败，已由画质档修复覆盖。smoke-suite 仍是 `continue-on-error: true`，工作流总览成功不代表套件通过，发布验收必须单独看该作业。

## 软件工单实施状态（SW-01～SW-12）

以下是早期软件工单的实施与验收快照。

| 工单 | 状态 | 落地内容与反例 |
|---|---|---|
| SW-01 时间单位 | 已实施 | 显式 `s/ms/us` 不再被 `dt>0.5` 启发式覆盖；未知单位保留秒并给出可执行提示；`monotonicTimelineMs` 成为时间轴唯一来源（`time-contract` 17 项） |
| SW-02 Madgwick 遥测 | 已实施 | 遥测只报**修正项**贡献（零观测时修正为 0），与积分路径逐位一致（selftest 13b） |
| SW-03 档案事务 | 已实施 | 导入拆成 prepare（三个纯计划）→ commit（渲染/读回/回滚）；渲染失败时现场零改动（`browser-smoke` 档案用例 + `archive-ui-contract`） |
| SW-04 schema／克隆／规范形 | 已实施 | 克隆/迁移/规范化/校验共用同一份白名单与字段顺序；未知参数键明确拒绝并给字段路径（`schema-contract` 106 项，含第四次 CSV 纯序列化等价/不可变/回放列契约） |
| SW-05 超时与迟到完成 | 已实施 | 原始操作与会话所有权分离：超时后句柄进隔离队列、迟到落定自行关闭、`dispose` 只在真正关闭后返回 true（`lifecycle-contract` 18 项） |
| SW-06 证据交叉绑定 | 已实施 | `dist/build-provenance.json`（源码摘要 + 产物摘要 + buildId）；页面自报 buildId；采集前后核对被服务产物身份与漂移；校验器按类型解析报告正文（含本机像素 hash、历史覆盖链和真实教学换源）；独立 `evidence-contract` 21 项，另含测试现场归属与自动清理契约 |
| SW-07 完整集合与 CI 登记 | 已实施 | 冒烟清单 + 结构化 `completed` 结果 + 统一判定（assert/incomplete/env/unknown）；`register-ci-run` 强化为"workflow/job/attempt + 步骤真的执行 + 产物五轮完整集合 + 摘要绑定 head_sha"（`smoke-verdict.test` 8 项）。Windows CI 上的五轮由 `workflow_dispatch` 触发并按登记脚本核对（本阶段只支持 Windows，不跑 Ubuntu） |
| SW-08 长稳末段增长 | 已实施 | 保留水位/峰值/趋势，新增"末段翘尾"判据（尾窗水位 + 持续超阈 + 不回落）与**停载后回落观察**阶段；采样覆盖（墙钟/空洞/样本数）单独判定（`soak-contract` 11 项） |
| SW-09 预算口径与性能 | 口径已实施；第五次结构减重本机闭环 | 口径、纯函数判定、边界测试、sourcemap 归因、真实页面性能实测已落地。第五次全部 JS gzip 299442→295424 B，余 4096 B；移除 RoomEnvironment/PMREM、轻量轨道控制器、估计器工厂与具名动态入口，未抬线、未删功能。新构建五轮 117×5、三份 600 s、性能、视觉与 strict 全通过；244.8 KiB 等更早历史目标不改写 |
| SW-10 主线程降级取消 | 已实施 | 降级分支复用 runner 异步出口（128 步/片 + macrotask 让出），取消在下一片生效、半成品种子不计入统计；本机实测取消 11~73 ms、输入延迟 p95 ≤ 5 ms（真实点击取消用例 + `worker-contract`） |
| SW-11 可访问性与窄屏 | 部分实施 | 窄屏文档目录改 `<details>` 折叠（首屏即见正文）、纯键盘往返与焦点归还、根字号放大的实测记录、Ctrl+K 搜索转义反例；**读屏为范围外、视觉已由所有者确认；真实浏览器字体设置路径仍未验证**（逐条记在 `ACCESSIBILITY-ACCEPTANCE.md`） |
| SW-12 职责拆分与覆盖 | 部分实施 | 已拆出 `ui/doc-search.ts`（纯函数 + 6 项契约 + 冒烟覆盖，顺带修掉查询串注入）；**校准栈/装配层其余部分未拆** |

仍未完成的事（不许被上面的表格掩盖）：

1. ~~跨平台 CI 轮次~~ 已闭环（Windows 范围）：`workflow_dispatch` 连跑 5 轮 ×旧清单 107 个用例通过，并已用 `register-ci-run.mjs` 从 artifacts 核对登记为 current（`ci-stability-win-bc95b96`）。跨平台不在本阶段范围。
2. SW-09 的减重阶段：保留为**未达成的历史目标**——P2 已明确用一次性调线换取 C/D 教学能力，不宣称完成 244.8 KiB 减重；主包/外壳/Worker 等原有门槛未放宽。
3. SW-11 的真实浏览器字体设置路径（读屏已由所有者明确为范围外，视觉已由所有者确认）。
4. SW-12 的装配层拆分（`src/main.ts` 仍约 350 KB 源码，占主包归因的第一位）。
5. 教学扩展 C/D 已按 P2 接线完成；阶段 E 的自动证据已重采，读屏为范围外、视觉已由所有者确认，仅剩 CI/线上核验与发布授权。

<!-- history:end -->
