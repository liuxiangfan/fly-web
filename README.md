# 四元数姿态解算 · 学习演示装置

在网页中对照五种姿态算法、阅读四元数推导，用 Windows 桌面专属工作台对仿真或 IMU 日志复算与调参。

**[在线演示](https://fly_web.070616.xyz)** · [文档索引](#文档) · [源码](https://github.com/liuxiangfan/fly-web) · [English](README.en.md)

![四轴姿态视图](docs/images/overview.png)

## 它是什么

一架虚拟四轴，一套可调的传感器模型，五种姿态估计算法，和一份能按帧核对的真值。改变零偏、噪声、延迟或磁干扰，在同一时间基上观察姿态、误差曲线和数值指标；再用固定种子、配置档案和导出报告复现结果。

这是一套面向桌面个人自学的工具。网页版保留仿真、教材、手动参数调整和原有对照／批量实验；整个调参工作台仅在 Windows 桌面版提供，包含网格搜索、可选 AI 建议、候选复算、独立留出、应用和调参报告。数值计算在本机完成，桌面程序自行管理 AI 代理，无需最终用户另装 Node.js。公开桌面分发仅提供免安装的 Windows x64 便携版。

## 能做什么

- **五算法、三视图**：纯陀螺积分、互补滤波、Mahony、Madgwick、ESKF 同屏对照；四轴姿态、万向节锁和四元数视图相互印证。
- **仿真与日志复算**：可调 IMU 模型、十种机动剧本、原始 IMU CSV 回放，以及 Web Serial / Web Bluetooth 接口。
- **桌面专属四算法调参**：在隔离工作台中搜索 Mahony `Kp/Ki`、Madgwick `β`、互补滤波 `α` 或 ESKF 两项噪声 σ；独立留出通过且现场未变化后才可显式应用。网页版不包含整个工作台及其专用运行代码。
- **桌面可选 AI 顾问**：在桌面设置中连接自备的 OpenAI 兼容接口，只发送预览并确认过的选参摘要；最多 2 轮、每轮 4 个新候选，建议均须本地复算。
- **可复现对照**：固定种子的多种子批量评测、单变量 A/B 对照、可导入配置档案与只读报告；Worker 任务可取消。
- **观察算法内部**：分轴误差、观测门控、事件时间轴、历史回看，以及 ESKF 预测、增益和完整 6×6 协方差的单步检查。
- **校准与位置漂移**：磁力计球／椭球拟合、加速度计六面校准、独立校准验证，以及北—东位置漂移轨迹。
- **边读边算**：应用内教材、逐帧手算与 5 道预测练习，实验结论可直接运行并返回阅读位置。
- **本地使用与复盘**：JSON 导出／只读导入、打印、三档文字与键盘操作；网页使用离线缓存，桌面使用随包资源并手动更新。

## 快速开始

在 [GitHub Releases](https://github.com/liuxiangfan/fly-web/releases) 查看可用的 Windows x64 便携包；从源码自行打包时，输出位于 `release-desktop/`。双击 `Quaternion-Attitude-0.6.0-win-x64-portable.exe` 即可运行，无需安装 Node.js 或执行命令；在四轴姿态视图右侧打开“调参工作台”，AI 设置为可选。

**开发环境：Windows 10/11、Node.js 22.12 或更高版本；网页预览使用 Chrome 或 Edge。** 串口／蓝牙接口需要运行环境支持和设备授权。以下命令用于从源码开发和打包：

```bash
git clone https://github.com/liuxiangfan/fly-web.git
cd fly-web
npm ci

npm run dev            # 网页开发服务器
npm run build          # 类型检查 + 网页构建到 dist/，不含整个调参工作台
npm run preview        # 预览网页产物（默认 4173，端口占用时报错）
npm run build:desktop  # 桌面前端构建到 dist-desktop/
npm run desktop:start  # 构建桌面前端后运行 electron .
npm run desktop:pack   # 生成 portable + NSIS x64 到 release-desktop/，随后校验包内容与当前构建
```

### 验证

先完成类型和契约检查，再构建并检查产物预算：

```bash
npx tsc --noEmit
npm run check
npm run build
npm run budget
```

需要浏览器回归时，构建后运行 `node scripts/ci-run-smoke.mjs --shard=both --runs=1`；驱动器会自己起停预览。它通过真实鼠标键盘覆盖软件替身串口／BLE、导出与导入、打印、深链控件往返和对比度。日常开发按改动选择定向浏览器检查，发布以对应提交的 CI 结果为准。

### 可选：启用 AI 顾问

打开 Windows 桌面程序，在调参工作台中展开“AI 设置”，填写服务名称、Base URL、API Key 和模型名称，保存后点击“测试连接”。可以新建多组服务、改名或删除，在“服务配置”中切换；每组可填写常用模型列表（每行一个），通过下拉选择或手填模型，保存后生效。编辑未保存时先保存或取消编辑再切换。桌面程序自行启动本机代理，最终用户无需安装 Node.js 或运行命令。支持 OpenAI 兼容 Chat Completions；测试会调用模型并可能产生用量，不发送实验数据。

开发联调可先运行 `npm run build:desktop`，再运行 `npm run tuning:serve`，打开 [http://127.0.0.1:8787/](http://127.0.0.1:8787/)。开发代理也可在 PowerShell 中预设配置；打包后的 exe 不读取这些环境变量，应在桌面设置中填写：

```powershell
npm run build:desktop
$env:TUNING_AI_BASE_URL = "https://your-provider.example/v1"
$env:TUNING_AI_MODEL = "your-model"
$env:TUNING_AI_KEY = "your-api-key"
npm run tuning:serve
```

本机模型可使用回环 HTTP 地址并按服务要求省略 Key；公网上游需要 HTTPS。桌面版使用系统加密能力保存命名配置与 Key，关闭重启后保留；每次重启及服务／模型切换后，旧连接测试结果和发送确认失效。Key 保存后清空输入框，不回读、不写浏览器存储或报告。地址不变时留空可保留该服务自己的 Key；更换地址时须重新输入 Key 或勾选清除。新建服务不继承旧 Key；加密配置留在本机，不随便携 EXE 迁移。开发命令 `tuning:serve` 仅在进程内保存配置。加密存储不可用或损坏会明确提示，不改用明文；本地搜索仍可使用。最多保存 20 组服务、每组 20 个常用模型，不自动查询模型列表或批量导入服务文件。当前网页构建及普通 4173 预览不包含调参工作台或 AI 设置。实现与验收进度见 [桌面调参计划](docs/DESKTOP-TUNING-PLAN.md)，既有 AI 行为与证据见 [AI 调参改进文档](docs/AI-TUNING-IMPROVEMENT-PLAN.md)。

## 界面与用法

| 视图 | 看什么 |
|---|---|
| **四轴姿态** | 解算姿态与真值幻影、磁航向、不确定度椭球、IMU 波形和误差曲线 |
| **万向节锁** | 三环嵌套；俯仰接近 ±90° 时内外环共面，自由度丢失可直接观察 |
| **四元数** | 单位四元数的立体投影与 Slerp 路径，对照欧拉插值的轨迹差异 |

![四元数视图](docs/images/quat-view.png)

右侧控制台按功能折叠，每个滑块配数值输入框，配置可通过链接分享。装载实验或挑战后，任务条显示固定条件、唯一变量与观察目标；“玻璃盒”分区按需加载可观性、事件、回看和 ESKF 单步面板，回看与单步采集默认关闭。

### 桌面专属调参工作台

在 Windows 桌面程序的四轴姿态视图中，从右侧控制台工具条下方打开“调参工作台”：

1. 选择算法与仿真／日志来源，冻结当前配置，先运行本地选参对照。
2. 按需预览并确认发送 AI 摘要，把建议加入选参复算；AI 不接收最终留出数据或原始 IMU 样本。
3. 锁定一个候选，用未参与选参的独立数据对照基线；展示改善、退化与接受／拒绝原因，不通过就保留基线。
4. 验证通过且现场未变化时，显式应用该算法的调参值并读回；报告可下载和只读导入，导入不会改变现场或解锁应用。

![ESKF 调参工作台与独立留出验收](docs/images/tuning-workbench.png)

图中数据由生产仿真模型生成，用于演示日志流程，不是真机实录，也不作为本次桌面包验收证据。日志物理评价需要确认独立外部参考、坐标与时钟对齐，最终验证另需确认独立采集批次；静止模式须确认整段姿态不变；无真值只作行为诊断，不给出精度赢家。

ESKF 两项 σ 不是直接的 Q/R 矩阵元素，观测 σ 为无量纲。工作台显示 NIS/NEES、有效样本数及完整协方差的数值健康；互补滤波另列入带时刻和稳态误差波动。候选明细与长表格支持局部滚动。

## 技术栈

| 层 | 选择 |
|---|---|
| 构建 | TypeScript + Vite，网页与桌面分别构建，Three.js 独立 vendor chunk |
| 桌面 | Electron + electron-builder，Windows portable / NSIS x64 |
| 3D | Three.js，程序化建模，无外部模型文件 |
| 图表 | 手写 Canvas 2D，无图表库 |
| 数学排版 | KaTeX 字体子集，不引入 KaTeX 运行时 |
| 字体 | Fira Sans / Fira Code 自托管子集，无外部 CDN |
| 框架 | 原生 DOM + 事件委托 |
| 并行复算 | 批量评测 Web Worker；调参 Web Worker 仅在桌面构建中 |
| 本机服务 | 网页本地功能无需后端；桌面自行管理回环服务与可选 AI 代理 |

## 项目结构

```text
├── index.html          # 页面骨架、面板与应用内文档
├── desktop/            # Electron 桌面入口与本机服务生命周期
├── src/
│   ├── main.ts         # 仿真、场景、UI 与主循环装配
│   ├── core/           # 数值内核、日志复算、调参、报告与 AI 摘要
│   ├── estimators/     # 五种姿态估计算法
│   ├── scene/          # 四轴、万向环、四元数视图与标签
│   ├── ui/             # 面板、调参工作台、图表与教材交互
│   └── workers/        # 批量评测与调参 Worker 入口
├── scripts/            # 自检、契约、浏览器验证、AI 代理、预算与证据校验
├── docs/               # 项目状态、方案、验证证据与仓库截图
└── firmware/           # 参考帧协议与接线说明，未做本阶段实物验收
```

## 质量与验证

<!-- facts:begin -->
| 门禁 | 实测 |
|---|---|
| `npm run check` | 155 项：数值自检 126 + 场景几何 10 + HTML 契约 15 + 文档基准 4，另有独立契约链与证据索引校验 |
| 浏览器端到端 | 129 项浏览器冒烟（app 108 + devices 21），真浏览器、真鼠标键盘 |
| 体积预算 | 19 项产物预算，名义上限 × 90% 作有效门槛；调整须经所有者授权并登记 |

<!-- verify: check=155 contracts=yes status=yes smoke=129 budget=19 evidence=yes -->
<!-- facts:end -->

证据按“源码摘要 + 产物摘要 + buildId”绑定，报告与索引交叉核对。上表保留既有验证口径与实测数字；本次双构建和基础门禁已通过，网页应用冒烟通过，devices 分片未重跑；便携 exe 的调参与生命周期已单独验收，安装包已核对内容。调参另有候选量化、独立数据、Worker 隔离、报告一致性、代理边界及 shader 压缩等契约。具体构建、浏览器覆盖和未验证范围见 [项目状态](docs/PROJECT-STATE.md) 与 [验证证据](docs/VERIFICATION-EVIDENCE.md)；不把旧版本报告当作新提交的验收。

## 兼容性与已知限制

- **平台范围**：网页既有验证以 Windows 桌面 Chrome / Edge 为主；Windows Electron 桌面版已完成本地交付，尚未对外发布。Firefox 与 Safari 不支持这里使用的部分设备接口；串口／蓝牙能力取决于运行环境、设备与授权。
- **桌面分发边界**：当前 portable / NSIS x64 产物未签名，Windows 可能提示未知发布者；便携版已在本机运行验收，安装包仅核对内容，尚未验证安装器交互、独立干净机器或跨机器安装／运行。
- **硬件尚未验收**：串口与 BLE 端到端使用遵循帧协议和 GATT 分片的软件替身；未做真实硬件采集、设备最佳参数认证或固件写参。
- **调参证据有范围**：日志按实际时长复算，零 dt 首帧不算解算点。日志缺少零偏真值时不报告零偏 NEES；NIS/NEES 只作诊断，不等于严格卡方一致性证明。ESKF 仿真固定 20 s、3 个选参种子、8 个留出种子。
- **数据独立性依赖使用者**：桌面数据用途记录仅限本次运行会话；会话存储位于内存，回环服务使用随机端口形成临时来源地址，关闭重启后不保留记录。它不能证明真实采集完整性或识别所有同批派生数据，独立批次仍须使用者确认。
- **无 GPU 时自动降画质**：软件光栅化下关闭 MSAA、阴影与环境贴图，以保持可交互；`attitudeDemo.renderQuality()` 可查询当前档位。
- **窗口与文字**：桌面窄窗口的工作台可滚动，表格可能需要横向滚动；部分视口下数值卡片与三维机体仍可能局部叠压。Canvas 图中文字不随三档界面字号缩放。
- **离线、更新与 AI**：网页通过 Service Worker 缓存，首次联网并完成缓存后可离线使用，首次离线访问不承诺；网页更新由横幅提示并手动确认。桌面使用随包资源，不依赖网页 Service Worker，需手动获取并安装或替换新包，无自动更新。云端 AI 仍需网络与可用上游，本机模型需运行对应服务；单模型联调不代表所有 OpenAI 兼容服务均已验证。
- **真实读屏未验证**：自动检查覆盖可访问名称、焦点、对比度与等价文本，不宣称完成读屏软件验收。

## 文档

- 应用内：15 个分页的教材、控制项手册与排障手册，右上角“文档”或 <kbd>Ctrl</kbd>+<kbd>K</kbd> 全文搜索。
- 仓库内：[项目状态](docs/PROJECT-STATE.md) · [桌面调参计划与本地交付（未发布）](docs/DESKTOP-TUNING-PLAN.md) · [AI 调参方案](docs/AI-TUNING-PLAN.md) · [AI 调参改进记录](docs/AI-TUNING-IMPROVEMENT-PLAN.md) · [验证证据](docs/VERIFICATION-EVIDENCE.md) · [变更日志](docs/CHANGELOG.md)。
- 专项：[质量复核历史](docs/QUALITY-AUDIT-HISTORY.md) · [软件改进方案](docs/SOFTWARE-IMPROVEMENT-PLAN.md) · [性能优化方案](docs/WINDOWS-PERFORMANCE-OPTIMIZATION-PLAN.md) · [可访问性验收](docs/ACCESSIBILITY-ACCEPTANCE.md) · [教学交互方案](docs/TEACHING-INTERACTION-EXPANSION-PLAN.md)。

## 贡献

提交前运行“验证”中的四条命令；UI 改动补截图和控制台检查。修改判据或阈值时，说明原判据的盲区并提供正反例，不以放宽门槛换取通过。

## 许可

本仓库未附带开源许可证文件。如需在课程或项目中复用，请先开 issue 说明用途。
