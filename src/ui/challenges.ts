/**
 * 参数整定挑战（纯数据）：每个条目 = 一套现场 + 一个可量化的目标 + 卡住时的提示。
 *
 * 评分读取本轮 ErrorTracker 的累计 RMSE。15 秒是最短窗口，比较参数要保持窗口和种子一致。
 */
export interface ChallengeSpec {
  id: string;
  name: string;
  /** 现场简述 —— 用户该看到什么 */
  scene: string;
  /** 目标（含阈值，显示用） */
  goal: string;
  /** 评分口径：看哪个算法的哪个指标 */
  grade: { est: "comp" | "mahony" | "madg" | "kalman"; limit: number };
  /** 一键装载（与实验库同一套 setter，走真实事件路径） */
  sliders?: Record<string, number>;
  checks?: Record<string, boolean>;
  selects?: Record<string, string>;
  /** 卡住时的提示（不直接给答案，给思考方向） */
  hint: string;
}

export const CHALLENGES: ChallengeSpec[] = [
  {
    id: "bias-tune",
    name: "① 把零偏压下去",
    scene: "悬停微扰、陀螺零偏 2°/s、中等线加速度污染。看 Mahony 的误差曲线。",
    goal: "把 Mahony 的 RMSE 调到 1.65° 以内",
    grade: { est: "mahony", limit: 1.65 },
    sliders: {
      "imu-gyro-bias": 2, "imu-gyro-noise": 0.2, "imu-lin-accel": 0.8, "imu-vibration": 0.2,
      "imu-mag-noise": 0.8, "mahony-kp": 1, "mahony-ki": 0.05,
    },
    checks: { "mag-enable": true, "gate-toggle": true, "telemetry-toggle": true },
    selects: { "scenario-select": "hover", "source-select": "mahony", "mag-mode": "yaw" },
    hint: "先只改变 Kp，观察比例修正能否压住零偏。再调整 Ki，比较同一时长的累计误差。",
  },
  {
    id: "vibration-tune",
    name: "② 强振动下选增益",
    scene: "电机振动 0.9、线加速度 1.5、加计噪声 0.3、陀螺零偏 0.5°/s。看 Madgwick 的曲线。",
    goal: "把 Madgwick 的 RMSE 调到 3.0° 以内",
    grade: { est: "madg", limit: 3.0 },
    sliders: {
      "imu-gyro-bias": 0.5, "imu-vibration": 0.9, "imu-lin-accel": 1.5, "imu-accel-noise": 0.3,
      "imu-mag-noise": 0.8, "madg-beta": 0.1,
    },
    checks: { "mag-enable": true, "gate-toggle": true, "telemetry-toggle": true },
    selects: { "scenario-select": "hover", "source-select": "madg", "mag-mode": "yaw" },
    hint: "比较 15 秒与 30 秒的累计误差。短窗口达标后继续运行，观察改变 β 对抖动和漂移的影响。",
  },
  {
    id: "mag-tune",
    name: "③ 磁场被污染时救偏航",
    scene: "复合机动、硬铁 0.5 + 交变干扰 0.6、磁噪声 1μT。五种算法的偏航会明显分家。",
    goal: "把卡尔曼的 RMSE 调到 4.5° 以内",
    grade: { est: "kalman", limit: 4.5 },
    sliders: {
      "imu-hard-iron": 0.5, "imu-mag-disturb": 0.6, "imu-mag-noise": 1, "imu-gyro-bias": 1,
      "kalman-proc": 0.2, "kalman-obs": 0.05,
    },
    checks: { "mag-enable": true, "telemetry-toggle": true, "gate-toggle": true },
    selects: { "scenario-select": "composite", "source-select": "kalman", "mag-mode": "yaw" },
    hint: "调整 Q/R 比较观测权重。应用磁校准可修正静态硬铁偏移，但不能消除交变干扰，也不保证达标。",
  },
];
