/**
 * 实验库（纯数据）：每个条目是一组「参数快照 + 观察要点」。
 *
 * 设计原则：每个实验只讲**一个**因果链——改了哪个物理量、看哪条曲线/哪个数字、
 * 结论是什么。比让用户自己在 24 个滑块里摸索更容易复现教学现场；
 * 同时也是文档「快速上手」里的一条条可点击入口。
 */
import type { UiView } from "./mode";

export interface ExperimentSpec {
  id: string;
  name: string;
  /** 分类短标签（显示为小胶囊） */
  tag: string;
  /** 观察要点：HTML 片段（只允许 <b>/<span class="mono"> 等内联标签） */
  observe: string;
  /** 滑块 id → 值（内部会走 input 事件，等价于用户拖动） */
  sliders?: Record<string, number>;
  checks?: Record<string, boolean>;
  selects?: Record<string, string>;
  view?: UiView;
  /** 应用后是否重置仿真（默认 true） */
  reset?: boolean;
}

export const EXPERIMENTS: ExperimentSpec[] = [
  {
    id: "drift",
    name: "零偏漂移",
    tag: "对照组",
    observe:
      "纯陀螺仪积分只看陀螺仪：3°/s 零偏让它每秒偏 3°，误差曲线一路爬升。" +
      "切到 Mahony / 卡尔曼，看它们如何用加速度计把倾角拉住，而偏航仍在慢慢漂（加计看不见偏航）。",
    sliders: {
      "imu-gyro-bias": 3,
      "imu-gyro-noise": 0.2,
      "imu-lin-accel": 0,
      "imu-vibration": 0,
      "imu-mag-noise": 0,
    },
    checks: { "telemetry-toggle": true },
    selects: { "scenario-select": "hover", "source-select": "pure" },
  },
  {
    id: "gate",
    name: "方向门控救场",
    tag: "抗扰",
    observe:
      "剧烈机动时，线加速度会污染加计观测。本实验用六轴 IMU（种子 24301、500 Hz、水平初态、磁修正关、启动 ramp 开、恢复窗关、Mahony Kp=1、Ki=0.05）。" +
      "门控从关切到开，20 s 内 Mahony 全程 RMSE 约 22.5°→19.4°，开侧拒绝 8348 帧，两侧峰值仍约 47.5°。" +
      "垂直于重力的污染对向量模长只有二阶影响，幅度门控可能漏过，方向门控补充拒收。" +
      "若两侧都开启简化磁修正，拒收时 Mahony 也会跳过该帧磁修正，同一窗口的 RMSE 反而从 12.4° 升到 15.3°。",
    sliders: {
      "imu-lin-accel": 4,
      "imu-vibration": 0.1,
      "imu-gyro-bias": 1,
      "imu-mag-noise": 0.8,
      "mahony-kp": 1,
      "mahony-ki": 0.05,
    },
    checks: { "mag-enable": false, "gate-toggle": true, "telemetry-toggle": true },
    selects: { "scenario-select": "violent", "source-select": "mahony" },
  },
  {
    id: "vibration",
    name: "电机振动",
    tag: "抗扰",
    observe:
      "振动是高频、零均值的——滤波器可以把它平均掉，但振幅越大、残余抖动越大。" +
      "把「电机振动」拉到 1.0 看误差曲线的毛刺；再关掉加速度计门控对比（高频振动反而可能被门控误伤）。",
    sliders: {
      "imu-vibration": 1,
      "imu-gyro-bias": 1,
      "imu-lin-accel": 0,
      "imu-mag-noise": 0.8,
    },
    checks: { "telemetry-toggle": true },
    selects: { "scenario-select": "hover", "source-select": "madg" },
  },
  {
    id: "magnetic",
    name: "磁干扰与偏航",
    tag: "磁力计",
    observe:
      "硬铁偏移把磁球推离原点，交变干扰让航向左右摆动。MARG 开着时偏航被磁场拽住、" +
      "关掉后只剩陀螺仪积分——两条偏航曲线会明显分叉。下面的「磁力计校准」可以把硬铁/软铁拟合掉。",
    sliders: {
      "imu-hard-iron": 0.6,
      "imu-mag-disturb": 0.5,
      "imu-mag-noise": 1,
      "imu-gyro-bias": 1,
    },
    checks: { "mag-enable": true, "telemetry-toggle": true },
    selects: { "scenario-select": "composite", "source-select": "mahony" },
  },
  {
    id: "align",
    name: "初始对准",
    tag: "启动",
    observe:
      "五个算法从同一个 20–35° 的随机错误初值出发。互补/Mahony/Madgwick 靠启动增益 ramp、" +
      "卡尔曼靠大初始协方差，在几秒内收敛；纯积分没有观测通道，永远停在偏差处。" +
      "也可以等待静止 3 秒，看「粗对准」提示出现。",
    sliders: { "imu-gyro-bias": 1, "imu-mag-noise": 0.8, "imu-lin-accel": 0.5, "imu-vibration": 0.2 },
    checks: { "init-offset-toggle": true, "telemetry-toggle": true, "mag-enable": true },
    selects: { "scenario-select": "hover", "source-select": "truth" },
  },
  {
    id: "closed-loop",
    name: "闭环控制",
    tag: "控制",
    observe:
      "控制器改用纯陀螺仪积分的姿态做反馈：估计漂多少，机体就真的飞偏多少。" +
      "关掉闭环（理想飞控）机体稳稳跟住目标；打开后立刻看到真实姿态被估计误差拖走。" +
      "再切到卡尔曼反馈，偏差会小一个数量级。",
    sliders: { "imu-gyro-bias": 3, "imu-gyro-noise": 0.2, "imu-lin-accel": 0.5, "imu-vibration": 0.2 },
    checks: { "loop-toggle": true, "telemetry-toggle": false },
    selects: { "scenario-select": "hover", "source-select": "pure" },
  },
  {
    id: "kalman-tuning",
    name: "卡尔曼 Q/R 调参",
    tag: "调参",
    observe:
      "悬停微扰，陀螺零偏 1°/s，磁力计开。固定 Q 滑块 0.20°/s，R 滑块先用 0.05 g，再改为 1.00 g。" +
      "同种子分别重置，在 1–2 s 和约 20 s 读卡尔曼玻璃盒的<b>零偏估计 |b|</b>（°/s）。" +
      "增大观测噪声会减弱单次修正，注意区分起初更新较慢和完全停止更新。",
    sliders: { "kalman-proc": 0.2, "kalman-obs": 0.05, "imu-gyro-bias": 1, "imu-vibration": 0.3 },
    checks: { "telemetry-toggle": true, "mag-enable": true },
    selects: { "scenario-select": "hover", "source-select": "kalman" },
  },
  {
    id: "gimbal",
    name: "万向节锁",
    tag: "几何",
    observe:
      "把俯仰拖到 ±90°：内外环轴重合、两环变红，横滚与偏航退化成同一个自由度。" +
      "点「演示：只剩 2 个自由度」看脚本自动证明：横滚 +60° 与偏航 −60° 得到完全相同的姿态。",
    selects: { "scenario-select": "hover" },
    view: "gimbal",
    reset: false,
  },
  {
    id: "slerp",
    name: "Slerp vs 欧拉插值",
    tag: "插值",
    observe:
      "白色弧是 Slerp（旋转群上的大圆），品红弧是欧拉角逐分量插值（穿过欧拉空间）。" +
      "选「偏航+俯仰+横滚（差异最大）」并播放：两条弧在中点分开 50° 以上——" +
      "这就是动画必须用四元数插值的原因。",
    selects: { "quat-mode": "interp", "quat-pair-select": "combo" },
    view: "quat",
    reset: false,
  },
  {
    id: "proj",
    name: "4D 立体投影",
    tag: "四元数",
    observe:
      "先点投影面板的「重置」，确认累计 0°、q=+1。只按「右乘 i」，每次等动画结束再读「累计旋转」和 q 分量。" +
      "按两次（360°）和四次（720°）时，分别对照初始朝向和四元数的符号。",
    selects: { "quat-mode": "proj" },
    view: "quat",
    reset: false,
  },
  {
    id: "lockAlgo",
    name: "万向节锁的算法后果",
    tag: "几何×算法",
    observe:
      "俯仰<b>精确</b>停在 90°（重力沿机体 x 轴，加速度计对横滚完全失去信息），再让横滚移动。" +
      "<b>橙色（互补滤波，活在欧拉角空间）的姿态被一路拽走（自检实测 180°）</b>，" +
      "而蓝/绿（Mahony / Madgwick，活在四元数空间）稳在 <b>0.15° 以内</b>（自检实测 20 秒窗口：Mahony 0.09°、Madgwick 0.15°）——" +
      "它们在锁点上只是「停止修正」，靠陀螺积分继续走，属于优雅降级。" +
      "本实验把噪声全部归零，好让现象干净；把「陀螺仪噪声」调到 0.2 再看，" +
      "互补的偏差反而会变小（噪声把那套错误的修正方向「抖散」了）——误差不是消失了，是被掩盖了。" +
      "把陀螺仪零偏调到 1°/s：四元数算法也开始漂（锁点上没有观测能拉住它），但仍远好于互补。",
    sliders: {
      "imu-gyro-bias": 0, "imu-gyro-noise": 0, "imu-accel-noise": 0, "imu-mag-noise": 0,
      "imu-lin-accel": 0, "imu-vibration": 0,
    },
    checks: { "telemetry-toggle": true, "mag-enable": false },
    selects: { "scenario-select": "pitchHold", "source-select": "comp" },
  },
  {
    id: "sweep90",
    name: "穿越 ±90°",
    tag: "几何×算法",
    observe:
      "俯仰从 0° 慢扫到 180° 再回来，两次穿过万向节锁。" +
      "看误差曲线的形状：互补滤波在穿越点出现尖峰（欧拉重建在锁点邻域条件数急剧恶化），" +
      "四元数算法基本平坦。与「停驻 90°」剧本对照——一个是穿越的暂态，一个是持续命中奇点。",
    sliders: { "imu-gyro-bias": 0.5, "imu-gyro-noise": 0.1, "imu-lin-accel": 0.3, "imu-vibration": 0.1 },
    checks: { "telemetry-toggle": false },
    selects: { "scenario-select": "pitchSweep", "source-select": "comp" },
  },
  {
    id: "margFull",
    name: "完整 MARG vs 简化",
    tag: "磁力计",
    observe:
      "复合机动，磁干扰强度 0.5，先用完整 MARG，再只把「磁修正形态」改为简化。" +
      "同种子分别重置，约 16 s 时看「本轮评测」中 Mahony 的<b>姿态总误差 RMSE</b>。" +
      "完整模式用三轴磁修正，简化模式只取机体 z 分量。单独关闭交变干扰后仍有硬铁偏移和噪声。",
    sliders: { "imu-mag-disturb": 0.5, "imu-hard-iron": 0.3, "imu-mag-noise": 1, "imu-gyro-bias": 0.5 },
    checks: { "mag-enable": true, "telemetry-toggle": true },
    selects: { "mag-mode": "full", "scenario-select": "composite", "source-select": "mahony" },
  },
  {
    id: "gateHysteresis",
    name: "门控滞回的双刃",
    tag: "抗扰",
    observe:
      "复合机动下，机动线加速度滑块为 8 m/s²，扰动随时间变化。预设已开启「拒绝过久自动恢复」。" +
      "保持加计门控开启，只切换自动恢复，同种子分别重置运行 25 s。看互补滤波玻璃盒的<b>加计门控</b>和姿态总误差曲线。" +
      "5 s 窗口至少积累 4 s 且拒绝占比超过 90% 时，开启自动恢复的一侧会放行约 1.5 s。" +
      "观察恢复窗内的误差变化，放行既有机会纠偏，也可能引入污染。",
    sliders: { "imu-lin-accel": 8, "imu-vibration": 0.1, "imu-gyro-bias": 0.5, "imu-mag-noise": 0.5, "gate-deg": 20, "gate-mag": 35 },
    checks: { "gate-toggle": true, "gate-recovery": true, "telemetry-toggle": true },
    selects: { "scenario-select": "composite", "source-select": "comp" },
  },
  {
    id: "gyroSaturation",
    name: "陀螺仪量程饱和",
    tag: "器件",
    observe:
      "剧烈机动，陀螺仪量程已设为每轴 ±150°/s。展开「IMU 波形」选「陀螺仪」，比较同轴的<b>实测实线和真值虚线</b>。" +
      "只把量程改为「不截断（理想）」，用相同种子重置再跑。两轮都在约 15 s 时读「本轮评测」中纯陀螺仪积分的峰值。" +
      "削顶丢失的角速度会积成姿态误差，单看误差曲线无法确定原因。",
    checks: { "telemetry-toggle": false },
    selects: { "imu-gyro-range": "150", "scenario-select": "violent", "source-select": "mahony" },
  },
  {
    id: "sensorDelay",
    name: "传感器群延迟",
    tag: "器件",
    observe:
      "真实 MEMS 有传输 + 抗混叠滤波延迟，算法拿到的是过时数据。把「传感器群延迟」拉到 25 ms：" +
      "机动中姿态滞后约 <b>ω·τ</b>（峰值 240°/s × 0.025 s ≈ 6°）。" +
      "看纯陀螺仪积分那条红线——它本该没有误差（零偏噪声都设为 0），现在整条抬起来了，" +
      "抬升高度就是 ω·τ。控制回路里这就是被吃掉的相位裕度。",
    sliders: { "imu-gyro-bias": 0, "imu-gyro-noise": 0, "imu-lin-accel": 0.3, "imu-vibration": 0.2, "imu-delay": 25 },
    checks: { "telemetry-toggle": false },
    selects: { "scenario-select": "violent", "source-select": "pure" },
  },
  {
    id: "solveRate",
    name: "解算频率",
    tag: "实现",
    observe:
      "仿真仍是 500 Hz，但把「解算频率」降到 50 Hz——估计器每 20 ms 才吃一次数据。" +
      "本装置用的是<b>精确指数积分</b>（不是一阶欧拉），所以低频率下仍能跟住大部分机动；" +
      "高速旋转时每步转过的角度太大，误差才开始抬头。" +
      "这就是飞控姿态环要跑在数百赫兹的原因。",
    sliders: { "imu-gyro-bias": 0.5, "imu-gyro-noise": 0.2, "imu-lin-accel": 0.5, "imu-vibration": 0.2 },
    checks: { "telemetry-toggle": false },
    selects: { "solve-rate": "50", "scenario-select": "violent", "source-select": "madg" },
  },
  {
    id: "kinematicAccel",
    name: "平动·恒定加速度",
    tag: "运动学一致",
    observe:
      "本条剧本里姿态、角速度、加计比力、位置真值来自同一条物理轨迹：水平机体以 a=1.5 m/s² 向北加速，" +
      "加计真实读数 = Rᵀ(g−a)。惯性导航面板会多画一条白色<b>真值轨迹</b>（½at²）；" +
      "把零偏/噪声归零后选纯积分，它的位置积分应几乎贴住真值——误差完全来自解算而不是「独立扰动」。",
    sliders: {
      "imu-gyro-bias": 0, "imu-gyro-noise": 0, "imu-accel-noise": 0, "imu-mag-noise": 0,
      "imu-lin-accel": 0, "imu-vibration": 0,
    },
    checks: { "telemetry-toggle": false },
    selects: { "scenario-select": "constantAccel", "source-select": "pure" },
  },
  {
    id: "coordinatedTurnExp",
    name: "平动·协调转弯",
    tag: "运动学一致",
    observe:
      "速度 8 m/s、偏航角速率 0.5 rad/s 的协调转弯：bank≈22°、向心加速度 4 m/s² 与姿态同源。" +
      "白线是真值圆弧轨迹，五种算法逐渐分家；加计的横向污染不再是「一条独立正弦」。" +
      "对照「方向门控救场」实验：门控在这里拒绝的是真实机动加速度，代价是短时只能用陀螺。",
    sliders: { "imu-gyro-bias": 0.5, "imu-gyro-noise": 0.2, "imu-lin-accel": 0, "imu-vibration": 0.1, "imu-mag-noise": 0.8 },
    checks: { "gate-toggle": true, "telemetry-toggle": true },
    selects: { "scenario-select": "coordinatedTurn", "source-select": "mahony" },
  },
];

/** 按 id 查实验（未知 id 返回 undefined，便于 UI 安全处理） */
export function findExperiment(id: string): ExperimentSpec | undefined {
  return EXPERIMENTS.find((e) => e.id === id);
}
