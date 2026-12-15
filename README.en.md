# Quaternion Attitude Estimation · A Learning Demo

Compare five attitude estimators and study quaternion derivations on the web, then re-run and tune simulations or IMU logs in a workbench exclusive to the Windows desktop app.

**[Live demo](https://fly_web.070616.xyz)** · [Documentation](#documentation) · [Source](https://github.com/liuxiangfan/fly-web) · [简体中文](README.md)

![Quad attitude view](docs/images/overview.png)

## What it is

A virtual quadcopter, a tunable sensor model, five attitude estimators, and ground truth you can check frame by frame. Change bias, noise, latency or magnetic disturbance and compare attitudes, error curves and numerical metrics on the same time base. Reproduce the results with fixed seeds, configuration archives and exported reports.

This tool is designed for individual study on a desktop. The web app retains simulation, the textbook, manual parameter adjustment and existing comparison/batch experiments. The entire tuning workbench is exclusive to the Windows desktop app, including grid search, optional AI suggestions, candidate re-runs, independent holdouts, parameter application and tuning reports. Numerical computation runs locally, and the desktop app manages its own AI proxy without requiring end users to install Node.js. The public desktop distribution format is a Windows x64 portable executable that needs no installation.

## Features

- **Five estimators, three views**: compare pure gyro integration, complementary filtering, Mahony, Madgwick and ESKF in the quad-attitude, gimbal-lock and quaternion views.
- **Simulations and log replay**: a tunable IMU model, ten manoeuvre scenarios, raw IMU CSV replay, and Web Serial / Web Bluetooth interfaces.
- **Desktop-only four-estimator tuning**: search Mahony `Kp/Ki`, Madgwick `β`, complementary-filter `α` or two ESKF noise σ values in an isolated workbench; explicitly apply only after an independent holdout passes and the live setup remains unchanged. The web app excludes the entire workbench and its dedicated runtime code.
- **Optional desktop AI adviser**: connect your own OpenAI-compatible endpoint in the desktop settings and send only a previewed, confirmed search summary; up to 2 rounds with 4 new candidates per round, all re-run locally.
- **Reproducible comparisons**: seeded batch evaluation, single-variable A/B comparisons, importable configuration archives and read-only reports; Worker jobs can be cancelled.
- **Inspect the estimator**: per-axis errors, observation gating, an event timeline, historical review, and single-step ESKF prediction, gain and full 6×6 covariance inspection.
- **Calibration and position drift**: magnetometer sphere/ellipsoid fitting, accelerometer six-face calibration, independent calibration validation, and north–east position drift.
- **Read and calculate**: an in-app textbook, frame-level worked examples and 6 prediction exercises; run a textbook claim and return to the same passage.
- **Local use and review**: JSON export/read-only import, printing, three text sizes and keyboard operation; the web app uses an offline cache, while the desktop app uses bundled resources and manual updates.

## Quick start

Choose a version on [GitHub Releases](https://github.com/liuxiangfan/fly-web/releases) and download `*-win-x64-portable.exe` and `SHA256SUMS.txt` from the same release. In PowerShell, open the download folder and run `Get-FileHash .\filename.exe -Algorithm SHA256`, replacing `filename.exe` with the downloaded filename. Once the hash matches the checksum file, double-click the EXE to run without installing Node.js. Open the tuning workbench on the right of the quad-attitude view. AI settings are optional. If the version you need is not yet published, use the commands below to build it in `release-desktop/`.

**Development requires Windows 10/11 and Node.js 22.12 or later; use Chrome or Edge for web previews.** Serial/Bluetooth interfaces require runtime support and device permission. The commands below are for development and packaging from source:

```bash
git clone https://github.com/liuxiangfan/fly-web.git
cd fly-web
npm ci

npm run dev            # web development server
npm run build          # type check + web build to dist/, excluding the entire tuning workbench
npm run preview        # preview the web build (port 4173 by default; fails if occupied)
npm run build:desktop  # build the desktop frontend to dist-desktop/
npm run desktop:start  # build the desktop frontend, then run electron .
npx --no-install install-electron  # prepare the Windows x64 runtime before packaging, reusing a matching local copy
npm run desktop:pack   # generate portable + NSIS x64 in release-desktop/, then verify contents against the current build
```

The standard web preview (4173) does not include the tuning workbench. To test the desktop frontend in a browser, run `npm run build:desktop`, then `npm run tuning:serve`, and open [http://127.0.0.1:8787/](http://127.0.0.1:8787/). To test the Electron host, use `npm run desktop:start`.

### Self-study without installation: your first experiment

Open the [online demo](https://fly_web.070616.xyz). No installation, AI, or account is required. Choose **文档 → 实验与练习 → 练习与自测** and click **零偏漂移** in exercise 1. Predict how much error a gyro bias of 2°/s will produce after 10 seconds of integration, then submit your prediction and run the experiment.

The teaching baseline fixes the seed at 24301. Check the error at the 10-second endpoint, then click **教材** below the result to return to exercise 1. The guided tour adds gyro noise to illustrate the trend. Continue with the [nine study topics](docs/SELF-STUDY-ROADMAP.md#c-教材与练习).

<details><summary>Check your result after exercise 1</summary>

The fixed baseline gives an error of about 19.83° at 10 seconds. Multiplying the bias by the elapsed time gives an estimate of 20°.

</details>

### Verification

Check types and contracts first, then build and check artifact budgets:

```bash
npx tsc --noEmit
npm run check
npm run build
npm run budget
```

For browser regression, build first and run `node scripts/ci-run-smoke.mjs --shard=both --runs=1`; the driver starts and stops its own preview. It uses real mouse and keyboard input to cover software serial/BLE stand-ins, export/import, printing, deep-link control round trips and contrast. During development, choose targeted browser checks for the changes made; release acceptance uses CI results for the corresponding commit.

### Optional: enable the AI adviser

Open the Windows desktop app, expand “AI settings” in the tuning workbench, enter a service name, Base URL, API key and model name, save, then test the connection. Create, rename, delete and switch between named services. Each service can keep a list of favourite model IDs, one per line; select one or type a model name, then save. Save or cancel unsaved edits before switching services. The app starts its local proxy automatically; end users do not need to install Node.js or run commands. It supports OpenAI-compatible Chat Completions. Testing calls the model and may incur usage; it sends no experiment data.

The development proxy accepts configuration preset in PowerShell. The packaged EXE does not read these environment variables; configure it through the desktop settings:

```powershell
npm run build:desktop
$env:TUNING_AI_BASE_URL = "https://your-provider.example/v1"
$env:TUNING_AI_MODEL = "your-model"
$env:TUNING_AI_KEY = "your-api-key"
npm run tuning:serve
```

A local model may use a loopback HTTP endpoint and omit the key if its service permits; public upstreams require HTTPS. The desktop app saves named configurations and keys using system encryption and restores them after restart. Previous connection-test results and sending confirmation are invalidated after restarting or switching a service/model. The key input is cleared after saving; keys are never read back or written to browser storage or reports. Leaving the key blank preserves the service’s own key only when the address is unchanged. When changing the address, re-enter the key or explicitly clear it. New services never inherit another service’s key; encrypted settings stay on the local machine rather than moving with the portable executable. The development command `tuning:serve` keeps settings only in process memory. Unavailable or damaged encrypted storage produces an explicit error without falling back to plaintext; local searches remain available. Up to 20 services and 20 favourite models per service are supported, with no automatic model discovery or bulk service-file import. See the [desktop tuning workbench](docs/DESKTOP-TUNING.md) for implementation and distribution, and the [AI changes and validation record](docs/AI-TUNING-IMPROVEMENT-PLAN.md) for past changes in AI behaviour.

## Views and usage

| View | What you see |
|---|---|
| **Quad attitude** | Estimated attitude and truth ghost, magnetic heading, uncertainty ellipsoid, IMU waveforms and error curves |
| **Gimbal lock** | Nested rings; near ±90° pitch the inner and outer rings coincide, making the loss of a degree of freedom visible |
| **Quaternion** | Stereographic projection of unit quaternions and the Slerp path, compared with Euler interpolation |

![Quaternion view](docs/images/quat-view.png)

The right-hand console groups controls into collapsible sections. Each slider has a numeric input, and configurations can be shared by link. Loading an experiment or challenge shows fixed conditions, the single variable and the observation goal in the task strip. The “glass box” section loads observability, events, historical review and ESKF-step panels on demand; review and step capture are off by default.

Save a run with notes under **Experiment library → Experiment history and comparison**. Reopen it and select A and B. Check the references and time windows before comparing settings and angular errors (°). An isolated rerun uses the saved settings throughout and cannot reproduce mid-run edits. Restoring settings requires separate confirmation. Web records stay in the current browser and origin. Desktop records stay in the current user's profile. Neither includes raw logs. Save a full-rate IMU CSV for frame-by-frame replay. You can cancel a reset or source change to export first. Buffered segments last only until exit. To save the current segment, pause capture and export it. Check the downloaded file, reopen **Export CSV**, tick the verification box and confirm that the current segment was saved. You can retry a canceled or failed download.

### Desktop-only tuning workbench

In the Windows desktop app's quad-attitude view, open the tuning workbench below the right-hand console toolbar:

1. Choose an estimator and simulation or log source, or bring in the current replay. Freeze the configuration, run the local comparison and inspect parameter sensitivity.
2. Optionally preview and confirm an AI summary, then re-run suggestions as search candidates. AI receives neither final holdout data nor raw IMU samples.
3. Lock one candidate and compare it with the baseline on independent data excluded from the search. Inspect improvement, regressions and acceptance/rejection reasons; retain the baseline if validation fails.
4. When validation passes and the live setup remains unchanged, explicitly apply and read back that estimator’s tuning values. Download or import a read-only report; importing never changes the live setup or unlocks application.

The desktop app remembers registered seeds and log fingerprints. Renaming a log, cancelling a run, failing validation or restarting does not make the data independent again. A damaged usage record blocks independence checks. Verify separately that the logs come from independent acquisitions.

![ESKF tuning workbench and independent holdout validation](docs/images/tuning-workbench.png)

The screenshot uses data generated by the production simulation model to demonstrate the log workflow; it is neither a hardware recording nor acceptance evidence for this desktop package. Physical log evaluation requires confirmation of an independent external reference, coordinate conventions and clock alignment; final validation also requires an independent acquisition batch. Static mode requires confirmation that attitude stays unchanged throughout the segment. Without truth, the workbench provides behavioural diagnosis without an accuracy winner.

The two ESKF σ values are not direct Q/R matrix entries, and observation σ is dimensionless. The workbench reports NIS/NEES, valid sample counts and numerical health of the full covariance matrix. The complementary filter also shows settling time and steady-error variation. Candidate details and long tables scroll within their content areas.

## Tech stack

| Layer | Choice |
|---|---|
| Build | TypeScript + Vite, separate web and desktop builds, with Three.js in a separate vendor chunk |
| Desktop | Electron + electron-builder, Windows portable / NSIS x64 |
| 3D | Three.js, procedural models, no external model files |
| Charts | Hand-written Canvas 2D, no chart library |
| Math typesetting | KaTeX font subsets, no KaTeX runtime |
| Fonts | Self-hosted Fira Sans / Fira Code subsets, no external CDN |
| Framework | Native DOM + event delegation |
| Parallel computation | Batch-evaluation Web Worker; tuning Web Worker only in the desktop build |
| Local service | Web local features need no backend; the desktop app manages its loopback service and optional AI proxy |

## Project layout

```text
├── index.html          # page skeleton, panels and in-app documentation
├── desktop/            # Electron desktop entry and local-service lifecycle
├── src/
│   ├── main.ts         # simulation, scene, UI and main-loop assembly
│   ├── core/           # numeric kernel, log re-runs, tuning, reports and AI summaries
│   ├── estimators/     # five attitude estimators
│   ├── scene/          # quad, gimbal rings, quaternion view and labels
│   ├── ui/             # panels, tuning workbench, charts and textbook interactions
│   └── workers/        # batch-evaluation and tuning Worker entry points
├── scripts/            # self-checks, contracts, browser checks, AI proxy, budgets and evidence validation
├── docs/               # project state, plans, evidence and repository screenshots
└── firmware/           # reference frame protocol and wiring, without hardware acceptance for this phase
```

## Quality and verification

<!-- facts:begin -->
| Gate | Measured |
|---|---|
| `npm run check` | 155 items: 126 numeric self-checks + 10 scene-geometry checks + 15 HTML-contract checks + 4 doc-benchmark checks, plus the contract chain and evidence index |
| Browser end to end | 129 browser end-to-end checks (app 108 + devices 21), real browser, real input |
| Size budgets | 19 bundle budgets; the effective threshold is 90% of the nominal ceiling; changes require the owner's approval and a recorded rationale |

<!-- verify: check=155 contracts=yes status=yes smoke=129 budget=19 evidence=yes -->
<!-- facts:end -->

Evidence is bound to a source digest, artifact digest and buildId, with reports cross-checked against the index. Web smoke tests, desktop runtime checks and installer-content verification are separate checks and do not substitute for one another. Tuning has additional contracts for candidate quantisation, independent data, Worker isolation, report consistency, proxy boundaries and shader compaction. See [project state](docs/PROJECT-STATE.md) and [verification evidence](docs/VERIFICATION-EVIDENCE.md) for build identities, browser coverage and unverified areas; reports for an older version are not acceptance evidence for a new commit.

## Compatibility and known limits

- **Platform scope**: existing web validation mainly covers Chrome / Edge on Windows desktops. Packaging and runtime validation for the Windows Electron app cover x64 only. Firefox and Safari lack some device interfaces used here; serial/Bluetooth support depends on the runtime, device and permission.
- **Desktop distribution limits**: current portable / NSIS x64 artifacts are unsigned, so Windows may show an unknown-publisher prompt. The portable app has passed local runtime checks; only the installer's contents were verified. Installer interaction and installation/execution on a separate clean machine or across machines have not been validated.
- **Hardware is not yet validated**: serial/BLE end-to-end checks use software stand-ins following the frame protocol and GATT chunking. Physical acquisition, device-optimal parameter certification and firmware parameter writes are not covered.
- **Tuning evidence has a defined scope**: logs run for their actual duration, and the zero-dt first frame is not a solve point. Without bias truth, logs do not report bias NEES. NIS/NEES are diagnostic only, not proof of strict chi-square consistency. ESKF simulation uses 20 s, 3 search seeds and 8 holdout seeds.
- **Data independence requires user confirmation.** The desktop app keeps used seeds and log fingerprints in `tuning-data-use.json` in the current user's profile across restarts. Switching users or removing the record makes that history unavailable. Check that acquisitions are complete and independent. In particular, do not split one log into search and validation batches.
- **Automatic quality fallback without a GPU**: software rasterisation disables MSAA, shadows and environment maps to preserve interaction. Query the active tier with `attitudeDemo.renderQuality()`.
- **Window and text limits**: the workbench scrolls in narrow desktop windows and tables may require horizontal scrolling; at some viewport sizes numerical cards can still partly overlap the 3D body. Canvas chart text does not follow the three UI text sizes.
- **Offline, updates and AI**: the web app uses a Service Worker cache and can work offline after an initial online visit and completed caching; a first offline visit is not promised. A web update banner asks for confirmation. The desktop app uses bundled resources without relying on the web Service Worker; obtain and install or replace packages manually, with no automatic updates. Cloud AI still needs a network connection and an available upstream; local models need their service running. Testing one model does not establish compatibility with every OpenAI-compatible service.
- **Real screen-reader use is unverified**: automated checks cover accessible names, focus, contrast and text equivalents, without claiming a screen-reader walkthrough.

## Documentation

- Learning and operation: 15 in-app textbook, controls and troubleshooting pages; use the top-right “文档” button or <kbd>Ctrl</kbd>+<kbd>K</kbd> to search. [Self-study roadmap](docs/SELF-STUDY-ROADMAP.md#c-教材与练习) · [desktop local tuning workflow](docs/DESKTOP-TUNING.md#先做一次本地调参).
- Engineering and verification: [project state](docs/PROJECT-STATE.md) · [verification evidence](docs/VERIFICATION-EVIDENCE.md) · [changelog](docs/CHANGELOG.md) · [accessibility acceptance](docs/ACCESSIBILITY-ACCEPTANCE.md).
- Topic plans: [desktop tuning and distribution](docs/DESKTOP-TUNING.md) · [AI tuning numerical requirements](docs/AI-TUNING-PLAN.md) · [AI changes and validation record](docs/AI-TUNING-IMPROVEMENT-PLAN.md) · [quality review history](docs/QUALITY-AUDIT-HISTORY.md) · [software improvement plan](docs/SOFTWARE-IMPROVEMENT-PLAN.md) · [performance plan](docs/WINDOWS-PERFORMANCE-OPTIMIZATION-PLAN.md) · [teaching interaction plan](docs/TEACHING-INTERACTION-EXPANSION-PLAN.md).

## Contributing

Run the four [verification](#verification) commands before submitting; add screenshots and console checks for UI changes. Changes to a criterion or threshold must explain what the old criterion missed and include positive and negative cases. Do not obtain a pass by relaxing the threshold.

## License

This repository ships without an open-source licence file. To reuse it in a course or project, please open an issue describing the intended use first.
