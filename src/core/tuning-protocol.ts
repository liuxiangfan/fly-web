/** 调参 Worker 只接受已冻结的任务；UI 与 Worker 共用 parseTuningTask。 */
import type { TuningTask, EffectiveCandidate, TuningEvaluation, TuningValues, TuningProposal } from "./tuning-spec";
import type { HeadlessRunResult } from "./runner";
import type { TuningSelection } from "./tuning-score";

export interface TuningRunRecord {
  origin: "baseline" | "search" | "holdout";
  values: TuningValues;
  scenario: string;
  seed: number;
  run: HeadlessRunResult;
}
export interface TuningDone {
  buildId: string;
  evaluation: TuningEvaluation;
  baseline: TuningRunRecord[];
  search: { candidate: EffectiveCandidate; runs: TuningRunRecord[] }[];
  locked: TuningValues | null;
  selection: TuningSelection;
  holdout: TuningRunRecord[];
  acceptance: TuningSelection | null;
  mode: "exploratory" | "validated";
}
export interface TuningRecordedInput {
  search: import("./tuning-recorded").RecordedDataset;
  holdout?: import("./tuning-recorded").RecordedDataset;
}
export type TuningRequest =
  | {
      type: "start";
      jobId: number;
      task: TuningTask;
      buildId: string;
      singleCandidate?: TuningProposal;
      /** 有限多轮：本轮 AI 候选；与 singleCandidate 互斥，按任务预算去重。 */
      candidates?: TuningProposal[];
      /** 已锁定的有效值：只跑物理留出验收，与 singleCandidate/candidates 和 deferHoldout 互斥。 */
      verifyCandidate?: TuningValues;
      /** Kalman v2：完整的累计选参报告；复核配置、评分与锁定值，验证时不重跑选参。 */
      verifyEvidence?: import("./tuning-report").TuningReport;
      /** Kalman v2：追加前的累计选参报告（含本轮已消耗请求，尚未追加本轮候选）。 */
      searchEvidence?: import("./tuning-report").TuningReport;
      recorded?: TuningRecordedInput;
    }
  | { type: "cancel"; jobId: number };
export type TuningResponse =
  | { type: "progress"; jobId: number; done: number; total: number }
  | { type: "heartbeat"; jobId: number; done: number; total: number; elapsedMs: number }
  | { type: "cancelled"; jobId: number; done: number; total: number }
  | { type: "done"; jobId: number; result: TuningDone; elapsedMs: number }
  | { type: "error"; jobId: number; message: string };
