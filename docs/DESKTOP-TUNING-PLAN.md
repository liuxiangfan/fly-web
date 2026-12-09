# Windows 桌面专属调参工作台实施计划

> 创建日期：2026-12-08。状态：`v0.6.0` 本地候选两包已生成并通过静态校验，见 §5.6；上轮便携版运行复验见 §5.5，安装／卸载待验。尚未提交、推送或发布。
>
> 使用者已要求先记录详细计划、整理文档，再执行。采用前一轮推荐范围：**整个调参工作台仅在 Windows 桌面版提供**；网页版保留仿真、自学、手动参数调整和原有对照／批量实验。本轮完成本地代码与可运行 exe，不提交、推送或对外发布。
>
> 当前任务以本文为入口；既有数值行为约束见 [AI 调参方案](AI-TUNING-PLAN.md)，已发布阶段的证据见 [AI 调参改进记录](AI-TUNING-IMPROVEMENT-PLAN.md)，全项目状态见 [PROJECT-STATE.md](PROJECT-STATE.md)。

## 1. 目标与边界

交付同一套源码的两个构建：

| 能力 | 网页版 | Windows 桌面版 |
|---|---|---|
| 三维场景、五算法演示、教材、自学实验 | 保留 | 保留 |
| 手动参数调整、现有 A/B 对照与批量评测 | 保留 | 保留 |
| 调参工作台的网格搜索、AI 建议、候选复算 | 不包含入口与专用运行代码 | 提供 |
| 调参工作台的独立留出、应用、报告导出／只读导入 | 不包含 | 提供 |
| 通用实验报告、原有 CSV 导入导出 | 保留 | 保留 |
| AI 服务地址、Key、模型配置与连接测试 | 不提供 | 提供；命名配置、常用模型及系统加密保存的扩展验收见 §5.4 |

桌面采用 Electron，复用现有 Three.js／TypeScript 页面、Web Worker 与 Node AI 服务。桌面程序自行启动、关闭回环服务，不要求使用者安装 Node 或运行命令。云端模型仍需要网络和使用者提供的可用配置；本轮不捆绑模型、密钥或第三方服务额度。

不增加账号、公网 AI 代理、自动更新、固件写参或真机功能。2026-12-08 后续任务已授权增加多组命名配置、各组常用模型列表／手填和本机加密保存；自动查询模型列表与 JSON 批量导入不在本轮范围。不将 exe 打包解释为代码或内置密钥保密。不将本机启动验证描述成独立干净机器安装验收。

## 2. 架构与源码边界

- `npm run build` 继续构建网页版到 `dist/`，现有 Cloudflare 静态部署指向不变。
- 新增桌面构建命令，输出至独立 `dist-desktop/`；桌面打包产物放独立目录并被 Git 忽略。桌面构建不覆盖网页 `dist/` 或网页体积报告。
- 编译时决定工作台入口及专用 Worker 是否存在；禁止只用 CSS 隐藏按钮、运行时布尔变量隐藏功能，或仍向网页部署调参专用 chunk。
- 主界面的 `applyTuning`、runner、解算循环、估计器等也服务于非工作台功能，继续共享。只拆调参专用 UI、执行入口和 AI 接入层，不按名称批量删除 `tuning` 文件。
- 双构建具有可区分的产物身份。既有网页溯源、预算与证据检查继续使用网页产物；桌面证据单独记录构建身份、包哈希和运行现场，不能互相代替。
- 桌面主进程加载随包分发的页面与代理；使用系统分配的回环端口，Host／Origin 校验依据真实监听端口生成，避免固定 8787 冲突。
- 桌面窗口关闭／启动失败时关闭服务及进行中的上游请求；重复启动按单实例规则处理。禁止为了退出清理结束其他项目进程。
- 窗口启用隔离、沙箱，禁用页面 Node 集成；限制导航、新窗口和权限，只加载应用自身页面。AI 密钥不进入报告、日志、构建或长期浏览器存储。
- 桌面本地资源不依赖在线站点；网页 Service Worker 不干扰桌面启动或版本更新。文件导入和下载需要在实际桌面运行时验证。

## 3. 分阶段实施

以下 A～E 保留初版桌面化阶段的计划与验收边界，其中“配置仅内存／重启清空”属于初版行为；命名配置加密持久化按 §5.4 单独验收。

### 阶段 A：恢复现状与文档管理

1. 核对工作区、构建、代理、HTML／浏览器契约及证据管理约束。
2. 新建本文作为本次任务的唯一计划和执行登记入口。
3. 在项目状态、路线图／文档索引和两份 README 中更新入口及平台能力描述，维持中英文结构与事实数字一致。
4. 旧计划和旧验收保留，给已被覆盖的“待配置／未发布”等段落标注历史阶段；不删除原始失败记录，不扩大到全库历史重写。

完成条件：当前入口一致，旧证据不会被理解为本次桌面验收；没有把计划中的能力提前写成已完成。

### 阶段 B：双构建拆分

1. 增加编译时平台标识与分入口机制；网页移除工作台按钮、动态入口、专用 Worker 及仅工作台引用的样式／资源。
2. 桌面构建保留现有工作台行为，通用功能沿用同一计算实现。
3. 调整 HTML 和构建契约，使其明确分别检查网页不存在工作台、桌面包含工作台，不降低原有数值测试。
4. 兼容现有开发探针：调参探针明确使用桌面前端产物，不将网页缺少工作台误判为运行失败。

完成条件：两种构建都通过；网页产物检查证明无调参专用入口／Worker／AI 客户端，原有手动参数、A/B 对照、批量与通用报告仍工作。实际回收字节以同源测量登记，不预估成果。

### 阶段 C：Electron 宿主与打包

1. 增加 Electron 主进程、明确文件白名单和 Windows 打包配置，不携带测试现场、源码凭据、浏览器 profile 或网页旧产物。
2. 复用 `createTuningAiServer`，支持动态端口、可控退出与连接清理；保持既有请求校验、超时、摘要与候选约束。
3. 本地调试命令先构建桌面页面，再启动窗口；打包命令生成可执行程序及 Windows 安装分发产物。
4. 首版配置仅内存保存，重启清空；不读取其他工具配置中的密钥。AI 请求只由显式操作触发。
5. 处理桌面导航、下载、导入、错误提示和退出，不新增产品中无关的技术设置。

完成条件：打包后的 exe 能打开完整场景与工作台；进程自带运行环境；关闭后自建代理端口释放；启动失败不残留服务。未签名与跨机器安装范围如实登记。

### 阶段 D：验收

按改动范围完成一次基础链和定向验证，不机械重跑多轮冒烟或 600 秒长稳。

1. `npx tsc --noEmit` → `npm run check`（0 FAIL）→ `npm run build` → `npm run budget`。
2. 桌面构建／打包以及新增宿主与双构建契约通过；包内容检查、构建身份与实际运行一致。
3. 网页浏览器检查：场景渲染、手动参数、对照／批量入口、无调参工作台及无 AI 请求；截图和正常路径控制台零错误。
4. 桌面实际 exe 检查：启动、场景与 Worker、打开工作台、本地搜索、独立验证与应用读回、报告下载与只读导入；保留截图与控件可达性证据。
5. AI 使用受控本地模拟上游完成配置、连接测试、建议与复算、错误恢复；断网或没有上游时，本地功能仍可用。模拟结果不能写成真实模型效果。
6. 验证页面无法获得 Node 权限，导航限制生效，退出后端口关闭，重启不保留密钥。只操作本轮创建的进程和测试目录。
7. 教材复算、体积报告与严格证据绑定按实际影响更新。构建切换后旧证据保留为历史，不能贴用旧的 129/129 宣称新构建通过。

真实服务调用不作为本轮打包必要条件，不擅自使用旧代理中的凭据。干净机器、签名信誉、真机、长稳若没有实际完成，明确标未验证。

### 阶段 E：收尾

1. 在本文登记实际命令、结果、产物位置／哈希、截图与未完成边界。
2. 同步 `PROJECT-STATE.md`、README 中英和文档入口，保持机器核验事实不漂移。
3. 向使用者交付本地安装包／exe 的绝对路径与运行说明。提交、推送、发布另行执行，不在本轮自动进行。

## 4. 验收证据与体积约束

- 浏览器 profile、截图和临时探针沿用 `D:/test-artifacts/quaternion-attitude/` 的现有单任务目录管理，不写 C 盘临时测试现场。
- 正式本地桌面产物可留在仓库忽略的分发目录；不能把它们计入网页产物预算。
- 网页预算沿用现有 19 项上限与 90% 判定；不擅自放宽。桌面安装包报告实测大小，不直接套用网页 KiB 门槛。
- 已排除的压缩开关不重复做无目的 A/B；本次回收来自真实构建依赖分离。
- 每条验证记录注明网页／桌面、开发／打包运行、模拟／真实 AI，失败尝试保留原因与修复后的结果。

## 5. 执行登记

| 阶段 | 状态 | 结果与证据 |
|---|---|---|
| A 现状与文档 | 完成 | 计划、README 中英、项目状态、路线图及旧计划入口已同步；历史验证保留原构建身份 |
| B 双构建 | 完成 | 同源网页／桌面构建通过；网页调参专用产物为空，桌面含专用 UI、CSS、Worker；网页应用冒烟 108/108 |
| C Electron 宿主与打包 | 完成 | Electron 45.6.1 x64；宿主与代理契约 43/43，portable／NSIS 已生成，共同 ASAR 的 49 项文件清单已核对（48 文件逐字节绑定，另核 package 入口与版本） |
| D 验收 | 完成 | 基础门禁、19/19 预算、双构建与网页 app 108/108 通过；portable 9 组调参流程、同 ASAR 解包版 9 组生命周期通过；10 张截图逐图复核与目标命中通过，范围见 §5.2 |
| E 状态同步 | 完成 | README 中英、项目状态与本文已同步；最终绝对路径、包哈希、运行步骤及未验证边界已登记，无提交、推送或发布 |

### 5.1 接管复核（2026-12-08）

- 旧会话已停止其预览和下载任务；现有 8787 配置代理未触碰。本轮不调用其中凭据，不提交、推送或发布。
- 冻结源码 `fdce6214568653ea2c8b5d69bc0a29f8`（153 文件）；网页 `fdce62145686-1fb2c70ab131ac45`，桌面前端 `fdce62145686-975288cc1d34ad88`。接管时独立重算相符。
- 前轮原件：`D:/test-artifacts/quaternion-attitude/contracts/desktop-migration-dBoDjq/`。双目标检查、教材复算、网页应用冒烟 108/108（0 FAIL／0 skip／0 duplicate／0 warning）、19 项预算、体积独立重建及严格证据绑定通过；本次没有新增 devices 分片或长稳。
- **纠正交接结论**：旧 `final-check.log` 实际在 `report-ui-contract` 以 8 PASS／1 FAIL 结束，并非完整 check 通过。原因是 CSS 已变为 CRLF，而打印规则断言仅接受 LF；接管后仅让正则兼容两种换行，打印行为断言不变。旧失败日志保留。
- 本轮 `tsc → check → build → budget` 已全部退出 0，报告 UI 契约 9/9；日志位于 `D:/test-artifacts/quaternion-attitude/contracts/desktop-handover-068Zp9/`。网页 JS gzip 301,824 B（294.75 KiB），预算上限未调整。
- 应用内浏览器已实际切换“四元数”并截图确认渲染，补齐旧会话该按钮定位超时的单独复核；正常路径控制台结论来自前轮 108 项应用冒烟。
- Electron 官方下载遇到连接重置／超时，改用 npmmirror 下载相同二进制，158,652,403 B，SHA-256 `e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d` 与依赖内官方校验清单一致。版本 45.6.1、PE x64；仅安装到 `node_modules/electron/dist`，未改依赖锁。
- 审查发现分发包验收缺口：原脚本仅按数量判断 portable/setup，实际运行身份也未绑定当前源码。已修复准确包名、两包内 ASAR 与当前产物绑定；两个包与 `win-unpacked` 共核对 48 个文件且内容一致，包检查契约 2/2。
- 前序包 `fdce62145686-975288cc1d34ad88` 的便携版完整流程在 `visual/desktop-smoke-AQvxjc/` 通过 9 组检查：ESKF 12 网格、模拟 401 恢复、4 个 AI 候选复算、8 种子留出、两参应用读回、真实下载及只读导入、正常退出与端口释放。10 张截图主代理逐张 Read，10 次完整矩形与五点命中；正常／非预期 console error、pageerror 和 warning 均 0，故意 401 对应一条 HTTP 502／console error 单独登记。HEAD 探测返回 200 与代理标识后产生的 `ERR_ABORTED` 单独记录，不放宽其他网络错误。
- 过程失败保留：`visual/desktop-smoke-fR7wFa/` 首次在初始 `loadURL` 未完成时刷新，打断宿主启动；`visual/desktop-smoke-8I6XHK/` 全业务已走通但因上述已完成 HEAD 探测被误判而失败。最终脚本先等待首屏完全就绪，再监测刷新，并严格核对 HEAD 的方法、路径、200 与代理标识。
- 真实生命周期验证另发现 `about:blank` 同步主帧导航绕过 Electron 的常规 `will-frame-navigate`，会离开应用形成空白页。`desktop-lifecycle-HoH5v5/`、`desktop-lifecycle-m0qXwf/` 保留失败原件；第二轮已验证同 profile 重启清空与两次正常退出，不冒充整体通过。最小窗口实测后新增隔离预加载的 Navigation API 拦截，未向页面开放 Node；新增契约并重建、重新验收。修复后源码 `a432815d9c49bff6fca3f0f14ddb24e1`（154 文件），最终包记录见后续。
- `a432…` 导航修复构建的生命周期 `contracts/desktop-lifecycle-oFXmpi/` 为 9 项／0 错误，覆盖 6 项拒绝与 2 项同源正对照、重启清空和两次正常退出；该构建网页 app 108/108。随后便携探针 `visual/desktop-smoke-ZWS3Sv/` 发现预加载同时阻止报告 Blob 下载，保留超时失败原件。已只放行 `downloadRequest` 明确为下载、Blob 与当前应用同源的请求，普通 Blob 页面导航继续拒绝；契约补正反例，最小真实窗口验证拒绝空白页与触发下载同时通过。
- 交付候选源码 `384e58b0d6e523e30b9ab541a350e256`（154 文件），网页 `384e58b0d6e5-1fb2c70ab131ac45`，桌面前端 `384e58b0d6e5-975288cc1d34ad88`。重新完成 `tsc → check → build → budget → build:desktop → electron-builder` 全部退出 0；宿主与原代理合计 43/43。日志为本轮证据目录内 `*-delivery.log`，包与运行验收另登记。
- 桌面包文件名中的 `0.2.0` 沿用当前 `package.json`；本任务不创建发布版本或标签。NSIS 包内容检查不等同安装器交互／安装后运行验收，独立干净机器和签名信誉也不在已验证范围。

### 5.2 最终本地交付（2026-12-08）

> 本节保留首轮 `384e58…` 构建的运行验收与当时包哈希；发布前门禁修复后的重建身份和当前同名分发包见 §5.3，不将本节旧哈希当作重建后的哈希。

最终源码摘要为 `384e58b0d6e523e30b9ab541a350e256`（154 文件），网页构建 `384e58b0d6e5-1fb2c70ab131ac45`，桌面构建 `384e58b0d6e5-975288cc1d34ad88`。接管收尾时已从当前工作区独立重算源码摘要和两份 exe 的 SHA-256，与本地交付身份核对。

| 产物 | 本机绝对路径 | 大小 | SHA-256 |
|---|---|---|---|
| 便携版（推荐直接运行） | `D:/凡/四元数姿态解算/release-desktop/Quaternion-Attitude-0.2.0-win-x64-portable.exe` | 111,583,220 B（106.4 MiB） | `f700650b4c9a3a1a17a3f1e922b7ad4bcf5ea40b3ae7c6b87d8edfa2570c9e2c` |
| NSIS 安装版 | `D:/凡/四元数姿态解算/release-desktop/Quaternion-Attitude-0.2.0-win-x64-setup.exe` | 122,566,320 B（116.9 MiB） | `2dd68a0e09da04a94d78dc88b848d8da5e4ffef88a445d3606e52be87d487419` |

两包与 `release-desktop/win-unpacked/resources/app.asar` 内容一致，ASAR 大小 2,176,492 B、SHA-256 `5277bba87f03fdfab88fee2a7130fba460ef4af1778ea3124ff307dd576e070d`。归档清单共 49 项：48 个文件逐字节绑定当前源码／产物，另核对 `package.json` 的入口与版本；不将此数字解释为完整分发包的文件总量。

最终验收原件：

| 检查 | 结果 | 原件 |
|---|---|---|
| 基础链与双构建 | `tsc → check → build → budget` 通过；check 基础155项及契约链通过，宿主13＋代理30＝43/43；预算19/19。网页无调参专用产物，桌面含4项专用产物 | `D:/test-artifacts/quaternion-attitude/contracts/desktop-handover-068Zp9/` 中 `check-delivery.log` 及对应 `*-delivery.log` |
| 网页应用冒烟 | 108/108，0 FAIL／skip／duplicate／warning；完整集合一致、身份无漂移；未跑 devices21 | 上述目录 `web-smoke-delivery/summary-app.json` 与 `smoke-app-run1.json` |
| 包内容绑定 | 当前两份 exe 哈希一致，ASAR 与当前构建匹配 | 上述目录 `package-check-delivery.json` |
| 便携版实际调参 | 9组通过：ESKF 12网格＋4个模拟AI候选、8种子留出、仅两参应用读回、报告下载／只读导入、自然退出及端口释放 | `D:/test-artifacts/quaternion-attitude/visual/desktop-smoke-vcHxU9/summary.json` |
| 解包版生命周期 | 9组通过：同profile重启后配置清空，renderer／Worker Node隔离，8项导航拒绝＋2项同源正对照，两次自然退出及端口释放，上游请求0 | `D:/test-artifacts/quaternion-attitude/contracts/desktop-lifecycle-RuJEh7/summary.json`；实际对象为 `release-desktop/win-unpacked/Quaternion Attitude.exe`，ASAR与分发包相同 |
| 最终截图复核 | 接管主代理逐张Read全部10张；原采集10次全矩形、10次五点／50点命中通过。可见关键操作无阻断；局部长表格、说明需滚动，不宣称所有内容同时完整入镜 | 原截图位于 `desktop-smoke-vcHxU9/`；补充记录 `D:/test-artifacts/quaternion-attitude/contracts/desktop-closeout-bfOs44/visual-review.json`，未改原摘要的pending |

正常与非预期 console error/pageerror 均0。便携流程故意模拟上游401，产生1条本地HTTP502的console error；生命周期产生3条预期导航拒绝console error（file两条、data一条），均单独登记。另有1条HEAD `ERR_ABORTED` 在已收到HTTP200及正确代理标识后出现，为已完成探测的网络记录，不计为console error。AI验证全部使用受控假上游，不代表真实模型增益。

接管收尾只修改文档，未改变产品源码或重打包。为补齐旧空白类型检查日志的退出码和教材复算的身份记录，重新执行 `npx tsc --noEmit` 与 `npx tsx scripts/doccheck.ts --recompute`，均退出0、复算4/4；`targeted-checks.json` 记录相同源码摘要。另完成 `statuscheck`、`build:targets-check`、`budget`、`evidence:verify` 和差异空白检查，日志保存在 `D:/test-artifacts/quaternion-attitude/contracts/desktop-closeout-bfOs44/`。严格索引校验为98条／current2条，其中源码和构建硬绑定各覆盖1条；旧历史原件缺失或旧判据不满足的note保留，不算最终新增通过证据。前会话执行器已通过会话工具中断，未触碰用户8787配置代理。

运行步骤：

1. 双击上述便携版 exe；无需另装 Node.js、启动 npm 命令或手动开代理。
2. 在“四轴姿态”视图右侧控制台打开“调参工作台”。本地搜索、独立验证、应用和报告无需模型服务。
3. 如需 AI，展开“AI 设置”，填写自备 Base URL、Key 和模型，保存后测试连接；连接测试和请求建议会调用所配置的模型。初版本配置仅保留于本次程序运行；后续命名服务扩展见 §5.4。

本地文件名沿用 `package.json` 的 `0.2.0`，不代表新建了 Release。两包未签名，尚未验证 NSIS 安装器交互、独立干净机器、签名信誉或跨机器运行；本轮也未新增真实模型增益、实物和长稳验收。改动尚未提交、推送或部署，线上仍是既有发布版本。

### 5.3 发布前本地审查（2026-12-08）

用户要求继续发布前准备、暂不推送；多组命名 Base URL／API Key 与模型切换仅评估体积，待决定后才实现。两路只读审查未确认宿主、代理、UI 或双构建的新 P1/P2 功能回归，确认两处 P2 检查接线缺口并做最小修复：

- `ci.yml` 的 gate 与 `deploy.yml` 的 verify 在网页构建／预算之后增加桌面构建与 `build:targets-check`，让两种产物边界进入既有门禁。
- `contracts` 加入 `desktop-package-contract.test.mjs`；`desktop:pack` 完成打包后调用新公开命令 `desktop:package-check`，核对分发包与当前产物的字节绑定。

工作流已用 YAML 解析器核对顺序，包反例契约单独2/2通过；完整 `tsc → check → build → budget`、桌面前端构建、体积独立重建及严格证据绑定均通过，预算19/19、网页JS gzip仍301,824 B。新源码摘要 `453652464e3b18da7407de72b9f345be`（154文件），网页 `453652464e3b-1fb2c70ab131ac45`、桌面 `453652464e3b-975288cc1d34ad88`。独立比较89个文件，87个产品文件字节完全一致，仅两份 `build-provenance.json` 改变；因此未重复浏览器／生命周期验收，不把 §5.2 的运行记录改写成新执行结果。

首次标准 `desktop:pack` 在 Electron 下载请求600000ms超时后退出1，后续包校验尚未执行；保留 `desktop-pack.log`。随后使用前轮已校验的 `node_modules/electron/dist`，通过 `--config.electronDist=node_modules/electron/dist` 重试打包，最终包结果另见下方。所有日志、前后字节比较和旧体积报告／索引备份位于 `D:/test-artifacts/quaternion-attitude/contracts/desktop-review-1Rg6dB/`。

产品 UI、数值算法、桌面宿主与代理未改；`package.json` 参与源码摘要，当前门禁接线改动会更新身份。本机未检测到 Windows Sandbox 可执行程序或 vmcompute 服务，未进行干净环境安装／卸载，也未在用户主环境执行安装器。

本地运行时打包、`desktop:package-check`、`build:targets-check`、教材复算均退出0。两包和解包版归档仍为49项文件清单并与当前源码／构建绑定；ASAR大小2,176,492 B，SHA-256 `4d21f6ed35fa4e796c970cf6e1bfe4701d4e23ef8e0589c57d3fcd1aa7f7ddb4`。当前文件与独立复算见 `package-check.log`／`final-results.json`：

| 当前产物 | 本机绝对路径 | 大小 | SHA-256 |
|---|---|---|---|
| 便携版 | `D:/凡/四元数姿态解算/release-desktop/Quaternion-Attitude-0.2.0-win-x64-portable.exe` | 111,583,615 B（106.4 MiB） | `3b5f6306429ad8a8b8e4f397a8f5b1e59a794ac051875b5a09b575b6ee9e4b5c` |
| NSIS安装版 | `D:/凡/四元数姿态解算/release-desktop/Quaternion-Attitude-0.2.0-win-x64-setup.exe` | 122,566,308 B（116.9 MiB） | `9e5ccdbbd6b23678afc1a9f754bfd5e47dc7cf1e49a29c6fea758b79f0b99b3f` |

运行方式和范围仍见 §5.2。此轮修复仅补检查接线，新包未重新执行调参或生命周期浏览器链；已通过逐字节比较证明产品运行文件未变，旧截图和运行结果保留其原构建身份。版本仍为0.2.0，本轮未提交、推送、触发远端CI、部署或发布。此阶段多配置／模型切换尚未实现，其增重只有只读工程估算；后续实施见 §5.4。

### 5.4 命名服务与加密保存（2026-12-08）

依先前的桌面工作台方案实施。范围为命名服务的新增／改名／删除／切换、每组常用模型列表及手填、本机系统加密保存；不增加自动 `/models` 或 JSON 批量导入。初始估算为桌面应用内容 12–25 KiB、gzip 可比量 4–8 KiB，须以本次实测替代。

初次实现阶段：`tsc → check → build → budget → build:desktop → build:targets-check` 全链退出0，预算19/19；连接契约67/67、父面板30/30、AI35＋存储9＋宿主13＋包2＝59/59通过，教材复算、体积独立重建及严格证据绑定通过。源码 `8c15a41fdf79237895d8db3a7ef0554e`（155文件），网页 `8c15a41fdf79-1fb2c70ab131ac45`，桌面 `8c15a41fdf79-d3a94a22884dc14b`。网页40个文件逐字节对比仅溯源JSON变化，39个功能文件完全一致，JS gzip仍301,824 B。两次网页构建均退出0。加密文件位于桌面 `userData/ai-profiles.enc`；页面只接收 `hasKey`，新建不继承其他服务 Key。保存成功后才提交内存；修改、切换和删除轮换会话身份、撤销旧测试和发送确认，保留本地结果与请求预算。未保存编辑须先保存或取消，删除明确确认。开发代理仍仅进程内保存。

初次打包使用前轮已校验的本地 Electron 45.6.1，打包与 `desktop:package-check` 退出0；两包共享 ASAR，归档清单50项。解包版生命周期25项通过，包括同一 profile 四次启动、改名、选择与手填模型、9次显式连接、两组 Key 不串用且无明文落盘、删除后不复活、20个无隐式上游请求窗口，以及导航限制、进程正常退出和端口释放；6张截图逐张复核，采样控件全矩形／五点命中通过。原件 `contracts/desktop-lifecycle-Kq06B9/summary.json`。网页应用冒烟108/108通过（0 FAIL／跳过／重复／warning，1次计划内浏览器重建），与当前网页构建身份相符；未跑 devices 分片。原件与日志分别在 `.audit-smoke/ci/smoke-app-run1.json` 及 `contracts/named-profiles-4fHaWf/web-smoke.log`。

2026-12-08 五次便携探针均未跑完全程：`visual/desktop-smoke-Y2v5P2/`、`desktop-smoke-zPlHHl/`、`desktop-smoke-Zn7eRq/` 停在网格后的 AI 设置等待；`desktop-smoke-0KiNk0/`、`desktop-smoke-mfCyvR/` 停在工作台算法选择器等待。原始失败摘要、截图和日志保留，不将这些尝试记为通过，也不把失败原因归为已证实的产品缺陷。

相对扩展前实测：桌面前端 JS gzip +1,205 B、CSS gzip +116 B，ASAR +15,646 B（归档内容逐文件 gzip +5,146 B），初次重打的便携包 +3,669 B、安装包 +4,016 B；网页构建功能内容 0 B。初始体积对比、包哈希和门禁日志均在 `D:/test-artifacts/quaternion-attitude/contracts/named-profiles-4fHaWf/`。

### 5.5 便携版探针与重新打包复验（2026-12-09）

只修改便携量具 `scripts/desktop-smoke.mjs`。旧包前台对照中三种等待均通过；受控暂停帧回调时，同一字段已启用，宿主侧在 126 ms 读到，渲染器计时器 708 ms，旧帧等待在 4.5 s 超时。这证明旧等待在无帧时可误判，不能反推历史运行为何缺帧。修复改为宿主定时读取真实 DOM 与任务状态，显式等工作台打开和仿真暂停，保留真实输入、滚动及全矩形／五点命中；新增超时状态、CDP 进程归属检查和可验证的自然退出。无真实服务请求。

`npx tsc --noEmit → npm run check → npm run build → npm run budget → npm run build:desktop → npm run build:targets-check → npm run evidence:verify` 全部通过，预算19/19。使用本地已校验 Electron 45.6.1 重打两包，`desktop:package-check` 逐文件校验50项；两包与解包版共享 ASAR，且该 ASAR 与 §5.4 逐字节相同（2,192,138 B，SHA-256 `b04b012643e323be843b6c74ed39f0f79732ab60266fece8d8c638e9ace01619`）。源码、网页及桌面构建身份仍为 §5.4 的 `8c15a41f…`；没有重测同内容的解包版生命周期、网页应用冒烟、devices、长稳或真机。NSIS 校验包内容，未执行安装／卸载或干净机器测试。

| 产物（`release-desktop/`） | 大小 | SHA-256 |
|---|---:|---|
| `Quaternion-Attitude-0.2.0-win-x64-portable.exe` | 111,587,285 B | `6e508b0aa6a9a1c549ea60d65ba82771068c9d0e63bb75ec057239a5cbd4f1af` |
| `Quaternion-Attitude-0.2.0-win-x64-setup.exe` | 122,570,323 B | `88db6757945dcd1d3fbcc1c93bc89e4ae6649d40b7f4ee5627c321fe14bae5ef` |

新便携版的完整探针一次退出0、9/9：ESKF 12组本地网格，模拟401分类与恢复，4个AI候选本地复算（累计16组），8个独立种子留出（16次配对运行），锁定 `gyroNoiseDps=0.01`、`obsNoise=0.045` 后仅应用两参并核对滑杆和数字读回，真实报告下载和只读导入不改现场。首尾构建身份与新便携包哈希一致；关闭窗口后进程自然退出，app／CDP／假上游三个端口释放。监测刷新起非预期控制台错误、页面异常、warning 均0；故意的上游401在本地对应1条HTTP502及1条控制台错误，另有1次已收到200和代理标记的HEAD在消费完响应头后由Chromium报 `ERR_ABORTED`，均单列。

运行原件 `D:/test-artifacts/quaternion-attitude/visual/desktop-smoke-4rt0Sa/summary.json`。主代理逐张查看1440／760 px共10张截图，独立核对图像哈希、10个目标完整矩形和50/50中心／四角命中；采样操作无遮挡，长表和说明仍按布局滚动查看。原始截图标记 `pending` 保留，本段为补充复核记录。报告 SHA-256 `5d7c9e0a3c40203ee7a004dd2c6520368993fcf4207a9a051118458b655b0c5d`。

日志、旧包备份、等待对照及新包哈希：`D:/test-artifacts/quaternion-attitude/contracts/desktop-smoke-recheck-t8rRTe/`。未提交、推送或发布。

### 5.6 v0.6.0 本地候选打包（2026-12-09）

仅执行本地版本统一和打包复验：项目及锁文件根版本统一为 `0.6.0`，依赖不变；继续由现有模板从版本生成 Windows x64 便携包和安装包。包名契约读取当前版本，继续拒绝只有旧包及混入 `0.2.0` 包的情况。

`0.2.0` 完整分发目录已归档至 `D:/test-artifacts/quaternion-attitude/_ops/desktop-v020-A9SsJ9/`，两份原 EXE 和 ASAR 的 SHA-256 与 §5.5 一致。旧版本的运行和截图原件仍以原包及原构建为准。

`tsc --noEmit → check → build → budget → build:desktop → build:targets-check` 全部通过，包契约2/2通过，预算19/19；独立重建体积报告后严格证据绑定通过。源码 `ee588b2112dd87c605e5685e8df19bcb`（155文件），网页 `ee588b2112dd-1fb2c70ab131ac45`，桌面 `ee588b2112dd-d3a94a22884dc14b`。网页和桌面前端84个文件中仅两份 `build-provenance.json` 变化，网页 JS gzip 仍为301,824 B。使用本地已校验 Electron 45.6.1 重打两包，严格包校验核对50项归档清单；相对 §5.5，归档内仅 `package.json` 的版本及桌面溯源 JSON 变化，另48项逐字节相同。

| 产物（`release-desktop/`） | 大小 | SHA-256 |
|---|---:|---|
| `Quaternion-Attitude-0.6.0-win-x64-portable.exe` | 111,587,414 B | `6d8df62b2d11b8c5c73434151029860f51ae4920ddd73165f343174ee8be10d2` |
| `Quaternion-Attitude-0.6.0-win-x64-setup.exe` | 122,570,328 B | `95aeac7dd0a26262d21042048be759bd2f3c46c38b6054394fdc61dddc23552a` |

两份 EXE 与解包版共享 ASAR：2,192,138 B，SHA-256 `01aadbb838ee606ca765d41bcd9ea8b4d1a9009f10ab49d26d670e716961a130`。独立复算两份 SHA-256 与校验记录一致；包装器、解包版主程序的 Windows 文件／产品版本均为 `0.6.0`（主程序产品版本显示 `0.6.0.0`），包内应用版本为 `0.6.0`；本地 `latest.yml` 的安装包路径、大小和 SHA-512 均与成品一致。

结果和日志在 `D:/test-artifacts/quaternion-attitude/contracts/desktop-v060-A9SsJ9/`，独立核验原件为 `verified-candidate.json`。本轮仅完成第1项静态打包验收，未启动新 EXE、未重跑功能冒烟，未执行安装／卸载或干净机器验证；未提交、推送、部署或发布。

### 5.7 便携首发与凭据复核（2026-12-09）

公开分发仅 Windows x64 便携 EXE 与其 SHA-256 校验文件；安装包、blockmap 和安装更新清单不上传。网页仍经原有 PR 和部署门禁更新。§5.6 原便携候选另完成 9/9 的真实运行、10 张截图逐张复核和 50/50 命中，原件 `visual/desktop-smoke-rMzr3z/`；发现凭据边界需修正后，旧包已移出当前输出，保留该次验收身份，不作公开候选。

门禁增加两项防护：桌面回环 AI API 单独验证主进程为自建窗口提供的授权；更改规范化 API 根地址时，已有 Key 必须重新填写或明确清除，拒绝时不写配置、不换会话。开发代理仍按原本地流程运行。审查后的产品源码 `356518183a2767be80a0f1fd534b29cf`（155文件），网页 `356518183a27-1fb2c70ab131ac45`，桌面 `356518183a27-d3a94a22884dc14b`。本地类型检查、完整 `check`、双构建、预算19/19、教材复算和独立体积证据严格绑定通过；网页／桌面前端产物摘要未变。两份本地包通过50项归档清单校验，修复后的候选便携包 SHA-256 `ec4e78b9291758b103b5bc7e61746c57dfaa3ae5b9afa6318cd2771da339f1ea`，共同 ASAR SHA-256 `9af9701a91be8d9faaf1036e83d8f94f297b381641de11993393fd355a03f381`。日志及包核验原件在 `contracts/release-v060-fILw2Y/`。

修复版运行验收：便携完整流程9/9（窗口外会话读取在首尾均被拒绝），同 ASAR 解包版生命周期26/26（含窗外无/错凭据读取及写入全部拒绝、密文不变、正常窗口访问、重启恢复和清理）。两套运行均通过。主代理逐张复核16张截图，独立核对29个完整矩形及145/145命中点；采样操作无遮挡，长表和说明按布局滚动。便携正常及非预期错误为0，保留故意401对应的控制台502；解包版导航拒绝日志单列。原件 `visual/desktop-smoke-I9AtZ4/`、`contracts/desktop-lifecycle-8LWFja/`。未执行安装／卸载、实物或真实模型验收。最后仅清理 CSS 文件末尾空白后，源码变为 `6ca7e7bb3cdc6d7a7ab95e2986d89d87`；82 个网页／桌面非溯源文件逐字节一致，完整门禁及严格证据重跑通过，未重复桌面流程。最终公开便携包须从合入的精确发布提交重建并校验，不把本机候选哈希作为公开包哈希。
