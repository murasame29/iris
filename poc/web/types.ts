import type { Publication } from "../../packages/internal-git/publications.ts";
import type { GoalProgress } from "../harness/goal.ts";
import type { HarnessId } from "../../packages/harness/index.ts";

export type Start = {
  harness: HarnessId;
  instruction: string;
  scenario: "direct" | "retry";
  taskId?: string;
};

export type ReviewRun = {
  archived?: true;
  goal?: GoalProgress;
  publishHead?: string;
  publication?: Publication;
  persistent?: true;
  runtime?: "flowers";
  continuedFrom?: string;
  readOnly?: true;
  repository?: { id: number; name: string; branch: string; path: string };
  phase?: "fetch" | "model" | "check" | "review";
  failure?: "incomplete" | "sensitive" | "access" | "repository" | "model" | "check" | "review";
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

export type LiveRepo = { id: number; name: string; branch: string; sha: string; files: string[] };
export type PublishRequest = {
  action: "publish-draft"; repoId: number; repo: string; branch: string;
  baseSha: string; headSha: string; ciRunId: string; head: string;
};
export type LiveConfig = { mode: "github"; allowDraftPR?: true; persistent?: true; runtime?: "flowers"; repositories: LiveRepo[]; models: ("ollama" | "kiro-cli")[] };
export type Config = { mode: "fixture" } | LiveConfig;
export type LiveTarget = { repoId: number; baseSha: string; path: string };
export type LiveStart = LiveTarget & {
  harness: "ollama" | "kiro-cli"; instruction: string; taskId?: string; parentSha?: string;
};
