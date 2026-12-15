# Quaternion Attitude Estimation · A Learning Demo

Feed the same inertial measurement unit (IMU) data to five attitude estimators and check their results frame by frame against a 3D model and error plots.

**[Live demo](https://fly_web.070616.xyz)** · **[Download for Windows x64](https://github.com/liuxiangfan/fly-web/releases/latest)** · [First experiment](#first-experiment) · [Documentation](#documentation) · [简体中文](README.md)

![A hovering quadcopter with estimated and true attitudes above the plots. The red trace shows error accumulating under pure gyro integration.](docs/images/overview.png)

## What it is

Why does the attitude error keep growing while the quadcopter barely moves? Look at the red trace in the lower-right plot. Integrating angular velocity also accumulates a small bias in the gyro readings. Reduce the bias and watch the slope change. Then compare how the other four estimators use accelerometer and magnetometer readings to correct drift.

The app is designed for self-study on a desktop computer. In the **web app**, you can follow derivations, run simulations, replay IMU logs, adjust parameters by hand and compare runs in batches. The **Windows app** adds a [tuning workbench](#desktop-only-tuning-workbench) that searches for parameters and tests them on separate data. Both run calculations locally. You can start without hardware or AI.

## Features

- **Compare five estimators.** Plot angles and errors for pure gyro integration, the complementary filter, Mahony, Madgwick and the error-state Kalman filter (ESKF) on the same time axis.
- **Check the maths.** Work through a single Mahony update by hand. The textbook includes 12 exercises, 6 of which let you submit a prediction before running the experiment.
- **Control the inputs.** Choose from 10 motion modes and adjust noise, latency or magnetic interference. Fix the random seed for a single-variable A/B test or run a batch across several seeds.
- **Trace an error.** Review per-axis errors and rejected observations, then step through the ESKF prediction, gain and full 6×6 covariance matrix.
- **Replay your own data.** Load raw IMU CSV files, fit a sphere or ellipsoid to magnetometer readings, perform a six-face accelerometer calibration and validate on separate data. You can also plot horizontal position drift.

## Quick start

### First experiment

**With a constant gyro bias of 2°/s, how much attitude error would you expect after 10 seconds of pure integration?**

1. Open the [live demo](https://fly_web.070616.xyz). No installation or account is required. The interface is in Chinese. Open **文档 → 实验与练习 → 练习与自测** (Docs → Experiments and exercises → Self-test), then choose **零偏漂移** (Bias drift) in exercise 1.
2. Enter the lower and upper bounds of your prediction in degrees. Click **提交预测** (Submit prediction), then **运行证据** (Run experiment).
3. Compare your prediction with the attitude error **at the final frame, 10 seconds in**. Click **教材** (Textbook) below the result to return to the exercise.

<details>
<summary>Check your result after the experiment</summary>

Multiplying bias by time gives an estimate of `2°/s × 10 s = 20°`. The exercise starts level, uses seed `24301` and sets gyro noise to zero. The final frame shows an error of about **19.83°**.

If your reading differs, check where you started. The preset with the same name in **实验库** (Experiment library) uses a bias of `3°/s` and adds gyro noise. Start from exercise 1 in the textbook to reproduce the result above.

</details>

### Windows portable app

1. Under **Assets** on the [latest release page](https://github.com/liuxiangfan/fly-web/releases/latest), download `*-win-x64-portable.exe` and `SHA256SUMS.txt` from the same release.
2. Open PowerShell in the download folder and run `Get-FileHash .\*-win-x64-portable.exe -Algorithm SHA256`. Match the hash for each filename against its entry in `SHA256SUMS.txt`.
3. Once the hash matches, double-click the EXE. You do not need Node.js. Open **调参工作台** (Tuning workbench) on the right of the **四轴姿态** (Quad attitude) view. The executable is unsigned, so Windows may display an unknown-publisher warning.

### Run from source

Use Windows 10/11, Node.js 22.12 or later, and Chrome or Edge. Run these commands, then open the development URL printed in the terminal.

```bash
git clone https://github.com/liuxiangfan/fly-web.git
cd fly-web
npm ci
npm run dev
```

<details>
<summary>Preview a production build, run the desktop app or create a package</summary>

Open another terminal at the repository root and choose the row that matches your goal.

| Goal | Commands | Result |
|---|---|---|
| Preview the web app | `npm run build` then `npm run preview` | [Web preview](http://127.0.0.1:4173/) from `dist/`, without the tuning workbench |
| Run Electron | Run `npx --no-install install-electron` once, then `npm run desktop:start` | Builds the desktop frontend and starts the app |
| Debug the workbench in a browser | `npm run build:desktop` then `npm run tuning:serve` | [Desktop frontend](http://127.0.0.1:8787/) from `dist-desktop/`, without Electron |
| Build local packages | Prepare the Electron runtime as above on Windows x64, then run `npm run desktop:pack` | Creates and checks the portable EXE and NSIS installer in `release-desktop/` |

</details>

### Verification

```bash
npx tsc --noEmit
npm run check
npm run build
npm run budget
```

After building, run `node scripts/ci-run-smoke.mjs --shard=both --runs=1` for browser regression tests. The script starts and stops its own preview. On Windows, test files go to `D:/test-artifacts/quaternion-attitude` by default. If you have no writable D drive, set `QUAT_TEST_ARTIFACT_ROOT` to a writable directory first.

## Views and usage

Use <kbd>1</kbd>, <kbd>2</kbd> and <kbd>3</kbd> to switch views and the space bar to pause or resume. The body frame uses FRD (forward, right, down). The world frame uses NED (north, east, down). Quaternion `q` rotates vectors from the body frame into the world frame.

| View | Try this | What to look for |
|---|---|---|
| 四轴姿态 · Quad attitude | Change **模型姿态来源** (Model attitude source) and compare the estimate with simulated truth at the top left | The 3D model follows one estimator while the plots still compare all five |
| 万向节锁 · Gimbal lock | Bring pitch close to ±90° | The inner and outer axes align, so roll and yaw can no longer be distinguished independently |
| 四元数 · Quaternion | Under **插值对比** (Interpolation comparison), select **偏航+俯仰+横滚** (Yaw + pitch + roll) and set progress to `0.5` | Spherical linear interpolation (Slerp) and Euler-angle interpolation share the same endpoints but produce different intermediate attitudes |

![The white Slerp path and pink Euler interpolation path share their endpoints. At 0.5 the two attitudes differ by 51.6°.](docs/images/quat-view.png)

The midpoint attitudes in this example differ by **51.6°**. Next, enable **演示 q 与 −q** to see how two quaternions with opposite signs represent the same rotation.

### Save and reproduce an experiment

Open **实验库 → 实验记录与比较** (Experiment library → History and comparison) to save a run with notes. When you reopen it, choose A and B. Check the reference and time window before comparing parameters and angular errors. **A difference from Mahony measures disagreement between estimators. It cannot establish physical accuracy.**

| What you want to reproduce | What to keep |
|---|---|
| A simulation with fixed parameters | Save the configuration, seed and run record. An isolated rerun cannot replay mid-run edits. Restoring settings requires separate confirmation |
| Every frame from an external source | Save the original IMU CSV separately and reload it after reopening the app. Run records omit raw samples |
| Evaluation results | Export the JSON report. Importing it opens a read-only view and leaves parameters unchanged |

<details>
<summary>Save a full-rate CSV before resetting, switching sources or quitting</summary>

Before capture, enable **记录全帧源 IMU** (Record full-rate IMU) in the IMU panel. It is off by default. Pause capture, then choose **导出 CSV → 全帧源 IMU** (Export CSV → Full-rate IMU) to save the current segment. Check the downloaded file, reopen **导出 CSV**, tick the verification box and click **确认当前段已保存** (Confirm current segment saved). You can retry a cancelled or failed download. You can also cancel a reset or source change to export first. Buffered segments last only until exit.

Web records stay in the current browser and site. Desktop records stay in the current user's profile. Copying the portable EXE does not transfer them.

</details>

### Desktop-only tuning workbench

The workbench can search for the complementary filter's `α`, Mahony's `Kp/Ki`, Madgwick's `β` or two ESKF noise standard deviations `σ`. Pure gyro integration provides a comparison. The whole process can run locally.

1. **Run a local comparison.** Choose a simulation or load a log for the search. Freeze the settings and click **运行本地对照** to run a grid search. Under **参数敏感度** (Parameter sensitivity), see how the error changes when you vary one parameter.
2. **Validate one candidate.** Lock its parameters and compare them with the original settings on independent data excluded from the search (the holdout set). Check which scenarios improved and which regressed.
3. **Decide whether to apply it.** If validation passes and the live settings are unchanged, click **应用到当前解算** (Apply to current estimator) and check the values read back. Failed validation keeps the original settings. Importing a report cannot enable the Apply button.

![ESKF simulation in the Windows workbench showing search-set steady-state RMSE, independent holdout checks and the Apply button](docs/images/tuning-workbench.png)

In this ESKF **simulation**, steady-state root mean square error (RMSE) fell from `1.1288°` to `0.7930°` on the search set. The independent holdout below it showed an improvement of `0.3363°`. The two measurements use different data sets. Neither predicts the improvement on a physical device.

<details>
<summary>Optional AI adviser, service settings and data sharing</summary>

Under **调参工作台 → AI 设置** (Tuning workbench → AI settings), enter a service name, base URL, API key and model name. Save and click **测试连接** (Test connection). The app supports OpenAI-compatible Chat Completions services. Testing sends no experiment data but does call the model and may incur charges.

- After you preview and confirm, the app sends only a summary of the search. Raw IMU samples and final holdout data stay local. The adviser can propose up to 4 new candidates per round for up to 2 rounds. Every suggestion must be evaluated locally. AI may not outperform the local search.
- Public endpoints require HTTPS. Local services may use loopback HTTP and omit the key if supported. The desktop app starts its own proxy and uses system encryption for settings and keys. Keys stay out of reports. Retest and confirm sending after a restart or a change of service or model.
- Save up to 20 services with 20 favourite models each. Re-enter or clear the key when changing the endpoint. If encryption is unavailable, the app will not store settings in plain text. Local search still works.
- For development, `npm run tuning:serve` keeps settings in memory and accepts `TUNING_AI_BASE_URL`, `TUNING_AI_MODEL` and `TUNING_AI_KEY`. The packaged EXE ignores these variables.

</details>

## Tech stack

| Module | Implementation |
|---|---|
| UI and build | TypeScript, native DOM and Vite with separate web and desktop builds |
| 3D and plots | Procedural Three.js models and Canvas 2D plots |
| Typography | Self-hosted Fira Sans, Fira Code and KaTeX font subsets, without the KaTeX runtime |
| Computation | Cancellable batch evaluation in a Web Worker, plus a dedicated desktop tuning Worker |
| Desktop | Electron + electron-builder, with the desktop process managing a loopback service and optional AI proxy |

## Project layout

```text
├── index.html          # UI structure and in-app textbook
├── desktop/            # Electron entry point and local service
├── src/
│   ├── main.ts         # Simulation, scene, UI and main loop
│   ├── core/           # Numerical routines, log replay, tuning and reports
│   ├── estimators/     # Five attitude estimators
│   ├── scene/          # Quadcopter, gimbal and quaternion views
│   ├── ui/             # Controls, plots, textbook and tuning workbench
│   └── workers/        # Batch evaluation and tuning entry points
├── public/             # Learning data, fonts and offline cache script
├── scripts/            # Self-checks, browser tests, AI proxy and package checks
├── docs/               # Project documentation, verification records and screenshots
└── firmware/           # Reference protocol and wiring notes
```

## Quality and verification

<!-- facts:begin -->

| Check | Coverage |
|---|---|
| `npm run check` | 155 core checks comprising 126 numeric self-checks + 10 scene-geometry checks + 15 HTML-contract checks + 4 doc-benchmark checks, plus separate contracts, project status and evidence index checks |
| Browser end to end | 129 browser end-to-end checks (app 108 + devices 21) using mouse and keyboard input in a real browser |
| `npm run budget` | 19 bundle budgets enforced at 90% of each nominal limit. Changes require approval from the owner and a written record |

<!-- verify: check=155 contracts=yes status=yes smoke=129 budget=19 evidence=yes -->
<!-- facts:end -->

Web smoke tests, desktop runtime checks and installer content checks run separately. Each report identifies the build by source digest, artifact digest and `buildId`. See the [verification records](docs/VERIFICATION-EVIDENCE.md) for coverage and untested areas.

## Compatibility and known limits

- **Platforms and offline use.** Web testing focuses on Chrome and Edge on Windows desktops. Offline use requires a completed cache from an initial online visit. Web updates require confirmation. The Windows x64 portable app bundles its resources and needs manual updates. Only the NSIS package contents have been checked. Installation, removal and use on a separate clean machine remain untested.
- **Device interfaces.** Web Serial and Web Bluetooth require browser support and device permission. Firefox and Safari lack some of these interfaces. Serial and BLE tests use software stand-ins. Physical data acquisition and writing parameters to firmware remain unverified.
- **Logs and independence.** Physical accuracy requires an independent external reference with aligned coordinates and clocks. Logs without ground truth support behavioural diagnostics only. Use separate recordings for validation. Splitting one log cannot establish independence. The desktop app records used seeds and log fingerprints in the current user's profile. Renaming a file or restarting the app does not make it eligible again.
- **ESKF metrics.** The two `σ` values are noise standard deviations rather than Q/R matrix entries. Observation `σ` is dimensionless. Simulations use 20 s, 3 search seeds and 8 holdout seeds. NIS/NEES are diagnostic only. Logs without ground-truth bias omit bias NEES.
- **Display and accessibility.** Without a GPU, rendering quality falls back automatically by disabling MSAA, shadows and environment maps. Narrow windows may require horizontal table scrolling, and readouts may overlap the model. Canvas labels do not scale with the interface text size. Automated checks cover accessible names, focus and contrast. Manual screen-reader testing remains outstanding.

## Documentation

Open **文档** at the top right or press <kbd>Ctrl</kbd>+<kbd>K</kbd> to search 15 pages of lessons, control descriptions and troubleshooting notes. The in-app textbook and linked guides are in Chinese.

| Topic | Where to start |
|---|---|
| Study and experiments | [Nine study topics](docs/SELF-STUDY-ROADMAP.md#c-教材与练习) · [First local tuning run](docs/DESKTOP-TUNING.md#先做一次本地调参) · [Review after restart](docs/DESKTOP-TUNING.md#重启后复查) |
| Implementation and devices | [Project state and architecture](docs/PROJECT-STATE.md) · [Desktop tuning](docs/DESKTOP-TUNING.md) · [AI tuning requirements](docs/AI-TUNING-PLAN.md) · [Device protocol and wiring](firmware/README.md) |
| Verification and changes | [Verification evidence](docs/VERIFICATION-EVIDENCE.md) · [Accessibility](docs/ACCESSIBILITY-ACCEPTANCE.md) · [AI experiments](docs/AI-TUNING-IMPROVEMENT-PLAN.md) · [Changelog](docs/CHANGELOG.md) |

## Contributing

When [reporting an issue](https://github.com/liuxiangfan/fly-web/issues), specify the web or desktop app, steps to reproduce, expected readings and actual readings. For numerical issues, include the scenario, seed, reference and time window. Run the four [verification commands](#verification) before submitting changes. Include screenshots and console results for UI changes. When changing a criterion, explain what it missed and provide positive and negative examples.

## License

This repository has no open-source licence. To reuse it in a course or project, please [open an issue](https://github.com/liuxiangfan/fly-web/issues/new) describing your intended use first.
