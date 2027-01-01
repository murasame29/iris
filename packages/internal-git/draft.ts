import type { Attempt, Run } from "../tasks/store.ts";

type Destination = { repoId: number; repo: string; branch: string; baseSha: string };
export type Draft = Readonly<Attempt & Destination & {
  ciRunId: string; ciJobId: string; workflowSha: string; tests: number;
}>;

export type Current = {
  run: Run;
  target: Destination;
  headSha: string;
  ci: {
    sha: string; runId: string; jobId: string; workflowSha: string;
    conclusion: string; exit: number | null; tests: number; passed: number;
  };
};

export type Checks = {
  current(draft: Draft): Promise<Current | undefined>;
  canWrite(draft: Draft): Promise<boolean>;
};

const id = (s: string) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s);
const commit = (s: string) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s);

export function snapshot(input: Draft): Draft | undefined {
  const { ownerId, taskId, runId, attempt, sha, repoId, repo, branch, baseSha,
    ciRunId, ciJobId, workflowSha, tests } = input;
  if (![ownerId, taskId, runId, ciRunId, ciJobId].every(id) || ![1, 2].includes(attempt)
      || ![baseSha, sha, workflowSha].every(commit) || sha === baseSha
      || !Number.isSafeInteger(tests) || tests <= 0 || !Number.isSafeInteger(repoId) || repoId <= 0
      || typeof repo !== "string" || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)
      || typeof branch !== "string" || branch === "HEAD" || branch.includes("..")
      || !branch.split("/").every(part => id(part) && !part.endsWith(".") && !part.endsWith(".lock"))) return;
  return Object.freeze({ ownerId, taskId, runId, attempt, sha, repoId, repo, branch, baseSha,
    ciRunId, ciJobId, workflowSha, tests });
}

export function matches(d: Draft, { run, target, headSha, ci }: Current) {
  return run.state === "succeeded" && run.ownerId === d.ownerId && run.taskId === d.taskId
    && run.runId === d.runId && run.attempt === d.attempt && run.sha === d.sha && run.baseSha === d.baseSha
    && target.repoId === d.repoId && target.repo === d.repo && target.branch === d.branch
    && target.baseSha === d.baseSha && headSha === d.sha
    && ci.sha === d.sha && ci.runId === d.ciRunId && ci.jobId === d.ciJobId && ci.workflowSha === d.workflowSha
    && ci.conclusion === "success" && ci.exit === 0 && ci.tests === d.tests && ci.passed === d.tests;
}

// Manager-only registry. An ID remains reserved even after denial or cancellation.
export function draftApprovals({ current, canWrite }: Checks) {
  const records = new Map<string, { draft: Draft; checking: boolean } | undefined>();

  function register(approvalId: string, input: Draft) {
    if (!id(approvalId) || !input || records.has(approvalId)) return false;
    const draft = snapshot(input);
    if (!draft) return false;
    records.set(approvalId, { draft, checking: false });
    return true;
  }

  function cancel(approvalId: string, actorId: string) {
    const record = records.get(approvalId);
    if (!record || record.draft.ownerId !== actorId) return false;
    records.set(approvalId, undefined);
    return true;
  }

  async function consume(approvalId: string, actorId: string): Promise<Draft | undefined> {
    const record = records.get(approvalId);
    if (!record || record.checking || record.draft.ownerId !== actorId) return;
    record.checking = true; // Reserve before either asynchronous lookup.
    try {
      const now = await current(record.draft);
      if (!now || !matches(record.draft, now) || records.get(approvalId) !== record) return;
      if (await canWrite(record.draft) !== true || records.get(approvalId) !== record) return;
      // The branch or CI can change while the permission check is in flight.
      const verified = await current(record.draft);
      if (!verified || !matches(record.draft, verified) || records.get(approvalId) !== record) return;
      return record.draft;
    } catch {
      return;
    } finally {
      records.set(approvalId, undefined);
    }
  }

  return { register, cancel, consume };
}

export { id as validId };
