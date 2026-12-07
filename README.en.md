# Quaternion Attitude Estimation · A Learning Demo

Compare five attitude estimators, study quaternion derivations, and reproduce or tune results with simulations and IMU logs in a desktop browser.

**[Live demo](https://fly_web.070616.xyz)** · [Documentation](#documentation) · [Source](https://github.com/liuxiangfan/fly-web) · [简体中文](README.md)

![Quad attitude view](docs/images/overview.png)

## What it is

A virtual quadcopter, a tunable sensor model, five attitude estimators, and ground truth you can check frame by frame. Change bias, noise, latency or magnetic disturbance and compare attitudes, error curves and numerical metrics on the same time base. Reproduce the results with fixed seeds, configuration archives and exported reports.

This tool is designed for individual study on a desktop. The in-app textbook connects quaternion matrices, rotation conventions and ESKF update calculations to actual readouts; a separate tuning workbench lets you compare parameters, inspect regressions and validate against data excluded from the search. Core simulation, estimation and tuning run in the browser without a backend or keys. An AI adviser is an optional step enabled through a local Node proxy.

## Features

- **Five estimators, three views**: compare pure gyro integration, complementary filtering, Mahony, Madgwick and ESKF in the quad-attitude, gimbal-lock and quaternion views.
- **Simulations and log replay**: a tunable IMU model, ten manoeuvre scenarios, raw IMU CSV replay, and Web Serial / Web Bluetooth interfaces.
- **Four-estimator tuning**: search Mahony `Kp/Ki`, Madgwick `β`, complementary-filter `α` or two ESKF noise σ values in an isolated workbench; explicitly apply only after an independent holdout passes and the live setup remains unchanged.
- **Optional AI adviser**: connect your own OpenAI-compatible endpoint and send only a previewed, confirmed search summary; up to 2 rounds with 4 new candidates per round, all re-run locally.
- **Reproducible comparisons**: seeded batch evaluation, single-variable A/B comparisons, importable configuration archives and read-only reports; Worker jobs can be cancelled.
- **Inspect the estimator**: per-axis errors, observation gating, an event timeline, historical review, and single-step ESKF prediction, gain and full 6×6 covariance inspection.
- **Calibration and position drift**: magnetometer sphere/ellipsoid fitting, accelerometer six-face calibration, independent calibration validation, and north–east position drift.
- **Read and calculate**: an in-app textbook, frame-level worked examples and 5 prediction exercises; run a textbook claim and return to the same passage.
- **Local use and review**: JSON export/read-only import, printing, three text sizes, keyboard operation and offline caching; updates require confirmation.

## Quick start

**Requires Windows 10/11, Node.js 22 or later, and Chrome or Edge.** Serial/Bluetooth interfaces require browser support and device permission.

```bash
git clone https://github.com/liuxiangfan/fly-web.git
cd fly-web
npm ci

npm run dev      # development server
npm run build    # type check + build to dist/
npm run preview  # preview the build (port 4173 by default; fails if occupied)
```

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

After building, run `npm run tuning:serve` and open [http://127.0.0.1:8787/](http://127.0.0.1:8787/). Expand “AI settings” in the workbench, enter the Base URL, API key and model name, save, then test the connection. The proxy supports OpenAI-compatible Chat Completions. Testing calls the model and may incur usage; it sends no experiment data.

You can also preset the configuration in PowerShell before starting:

```powershell
$env:TUNING_AI_BASE_URL = "https://your-provider.example/v1"
$env:TUNING_AI_MODEL = "your-model"
$env:TUNING_AI_KEY = "your-api-key"
npm run tuning:serve
```

A local model may use a loopback HTTP endpoint and omit the key if its service permits; public upstreams require HTTPS. Configuration stays in the proxy process until it stops. A key entered in the page is cleared from the input after saving and is never read back, persisted in browser storage or included in reports. Leaving the key blank preserves its current value; selecting clear removes it. The online demo and ordinary preview on port 4173 provide local computation; use the local entry above for AI features. See the [AI tuning improvement guide](docs/AI-TUNING-IMPROVEMENT-PLAN.md) for details.

## Views and usage

| View | What you see |
|---|---|
| **Quad attitude** | Estimated attitude and truth ghost, magnetic heading, uncertainty ellipsoid, IMU waveforms and error curves |
| **Gimbal lock** | Nested rings; near ±90° pitch the inner and outer rings coincide, making the loss of a degree of freedom visible |
| **Quaternion** | Stereographic projection of unit quaternions and the Slerp path, compared with Euler interpolation |

![Quaternion view](docs/images/quat-view.png)

The right-hand console groups controls into collapsible sections. Each slider has a numeric input, and configurations can be shared by link. Loading an experiment or challenge shows fixed conditions, the single variable and the observation goal in the task strip. The “glass box” section loads observability, events, historical review and ESKF-step panels on demand; review and step capture are off by default.

### Tuning workbench

In the quad-attitude view, open the tuning workbench below the right-hand console toolbar:

1. Choose an estimator and simulation/log source, freeze the current configuration, and run the local search comparison.
2. Optionally preview and confirm an AI summary, then re-run suggestions as search candidates. AI receives neither final holdout data nor raw IMU samples.
3. Lock one candidate and compare it with the baseline on independent data excluded from the search. Inspect improvement, regressions and acceptance/rejection reasons; retain the baseline if validation fails.
4. When validation passes and the live setup remains unchanged, explicitly apply and read back that estimator’s tuning values. Download or import a read-only report; importing never changes the live setup or unlocks application.

![ESKF tuning workbench and independent holdout validation](docs/images/tuning-workbench.png)

The screenshot uses data generated by the production simulation model to demonstrate the log workflow; it is not a hardware recording. Physical log evaluation requires confirmation of an independent external reference, coordinate conventions and clock alignment; final validation also requires an independent acquisition batch. Static mode requires confirmation that attitude stays unchanged throughout the segment. Without truth, the workbench provides behavioural diagnosis without an accuracy winner.

The two ESKF σ values are not direct Q/R matrix entries, and observation σ is dimensionless. The workbench reports NIS/NEES, valid sample counts and numerical health of the full covariance matrix. The complementary filter also shows settling time and steady-error variation. Candidate details and long tables scroll within their content areas.

## Tech stack

| Layer | Choice |
|---|---|
| Build | TypeScript + Vite, with Three.js in a separate vendor chunk |
| 3D | Three.js, procedural models, no external model files |
| Charts | Hand-written Canvas 2D, no chart library |
| Math typesetting | KaTeX font subsets, no KaTeX runtime |
| Fonts | Self-hosted Fira Sans / Fira Code subsets, no external CDN |
| Framework | Native DOM + event delegation |
| Parallel computation | Separate batch-evaluation and tuning Web Workers |
| Backend | None for local features; optional AI uses a local Node proxy |

## Project layout

```text
├── index.html          # page skeleton, panels and in-app documentation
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

Evidence is bound to a source digest, artifact digest and buildId, with reports cross-checked against the index. Tuning has additional contracts for candidate quantisation, independent data, Worker isolation, report consistency, proxy boundaries and shader compaction. See [project state](docs/PROJECT-STATE.md) and [verification evidence](docs/VERIFICATION-EVIDENCE.md) for build identities, browser coverage and unverified areas; reports for an older version are not acceptance evidence for a new commit.

## Compatibility and known limits

- **Validated for Windows desktop Chrome / Edge.** Firefox and Safari lack some device interfaces used here; serial/Bluetooth support depends on the browser, device and permission.
- **Hardware is not yet validated**: serial/BLE end-to-end checks use software stand-ins following the frame protocol and GATT chunking. Physical acquisition, device-optimal parameter certification and firmware parameter writes are not covered.
- **Tuning evidence has a defined scope**: logs run for their actual duration, and the zero-dt first frame is not a solve point. Without bias truth, logs do not report bias NEES. NIS/NEES are diagnostic only, not proof of strict chi-square consistency. ESKF simulation uses 20 s, 3 search seeds and 8 holdout seeds.
- **Data independence requires user confirmation**: usage history is limited to the same browser profile and origin. It cannot prove acquisition completeness or detect every derivative from the same batch; clearing site data removes the history.
- **Automatic quality fallback without a GPU**: software rasterisation disables MSAA, shadows and environment maps to preserve interaction. Query the active tier with `attitudeDemo.renderQuality()`.
- **Window and text limits**: the workbench scrolls in narrow desktop windows and tables may require horizontal scrolling; at some viewport sizes numerical cards can still partly overlap the 3D body. Canvas chart text does not follow the three UI text sizes.
- **Offline and AI**: local features work offline after an initial online visit; a first offline visit is not promised. AI needs an available local proxy and upstream service. Testing one model does not establish compatibility with every OpenAI-compatible service. An update banner asks for confirmation before reloading.
- **Real screen-reader use is unverified**: automated checks cover accessible names, focus, contrast and text equivalents, without claiming a screen-reader walkthrough.

## Documentation

- In-app: 15 pages of textbook, controls and troubleshooting; use the top-right “文档” button or <kbd>Ctrl</kbd>+<kbd>K</kbd> to search.
- In the repo: [project state](docs/PROJECT-STATE.md) · [AI tuning plan](docs/AI-TUNING-PLAN.md) · [verification evidence](docs/VERIFICATION-EVIDENCE.md) · [changelog](docs/CHANGELOG.md).
- Topics: [quality review history](docs/QUALITY-AUDIT-HISTORY.md) · [software improvement plan](docs/SOFTWARE-IMPROVEMENT-PLAN.md) · [performance plan](docs/WINDOWS-PERFORMANCE-OPTIMIZATION-PLAN.md) · [accessibility acceptance](docs/ACCESSIBILITY-ACCEPTANCE.md) · [teaching interaction plan](docs/TEACHING-INTERACTION-EXPANSION-PLAN.md).

## Contributing

Run the four verification commands above before submitting; add screenshots and console checks for UI changes. Changes to a criterion or threshold must explain what the old criterion missed and include positive and negative cases. Do not obtain a pass by relaxing the threshold.

## License

This repository ships without an open-source licence file. To reuse it in a course or project, please open an issue describing the intended use first.
