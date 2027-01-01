import type { HarnessId } from "../../packages/harness/index.ts";

export type Start = {
  harness: HarnessId;
  instruction: string;
  scenario: "direct" | "retry";
  taskId?: string;
};

export type ReviewRun = {
  id: string;
  taskId: string;
  title: string;
  instruction: string;
  sample: boolean;
  harness: HarnessId;
  scenario: Start["scenario"];
  startedAt: number;
  endedAt?: number;
  state: "running" | "succeeded" | "failed" | "cancelled";
  baseSha: string;
  headSha?: string;
  patch?: string;
  checks: { sha: string; runId: string; tests: number; passed: number; attempt: number; success: boolean }[];
  approved: boolean;
};
