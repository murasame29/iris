import { accepted, type Report } from "../ci/verify.ts";

type Run = { taskId: string; runId: string; baseSha: string };
type Attempt = { attempt: number; sha: string; ciRunId: string };
type Notification = {
  taskId: string;
  runId: string;
  attempt: number;
  eventId?: string;
  report?: Report;
};
type Artifact = Run & Attempt & { tests: number; passed: number };
type Terminal = "succeeded" | "failed" | "cancelled" | "revoked";
type State = "ready" | "testing" | "repair" | Terminal;

const commit = /^[a-f0-9]{40}$/;
const lastAttempt = 2; // 0 = baseline, 1 = first fix, 2 = one retry

export function createRun({ taskId, runId, baseSha }: Run, cleanup: () => void = () => {}) {
  if (!taskId || !runId || !commit.test(baseSha)) throw new Error("Invalid run identity");
  let state: State = "ready";
  let pending: Attempt | undefined;
  let result: Artifact | undefined;
  const commits = new Set<string>();
  const jobs = new Set<string>();
  const events = new Set<string>();

  // Bind to the broker's expected commit and CI run before processing notifications.
  function track({ attempt, sha, ciRunId }: Attempt): boolean {
    if (state !== "ready" && state !== "repair") return false;
    if (attempt !== jobs.size || !ciRunId || jobs.has(ciRunId)
        || !commit.test(sha) || commits.has(sha) || (attempt === 0 && sha !== baseSha)) return false;
    commits.add(sha);
    jobs.add(ciRunId);
    pending = { attempt, sha, ciRunId };
    state = "testing";
    return true;
  }

  function active() {
    return state === "ready" || state === "repair" || state === "testing";
  }

  function finish(outcome: Terminal) {
    pending = undefined;
    state = outcome;
    try {
      cleanup();
    } catch (error) {
      result = undefined;
      state = "failed";
      throw error;
    }
  }

  function receive(event: Notification): "ignored" | "repair" | "succeeded" | "failed" {
    const { report, attempt, eventId } = event;
    if (!pending || !report || event.taskId !== taskId || event.runId !== runId
        || attempt !== pending.attempt || report.sha !== pending.sha || report.runId !== pending.ciRunId
        || (eventId !== undefined && (!eventId || events.has(eventId)))) return "ignored";
    if (eventId !== undefined) events.add(eventId);
    const expected = pending;
    pending = undefined; // consume this attempt before emitting any effect

    if (attempt > 0 && accepted({ sha: expected.sha, runId: expected.ciRunId }, report)) {
      result = { taskId, runId, baseSha, ...expected, tests: report.tests, passed: report.passed };
      finish("succeeded");
      return "succeeded";
    }
    // Only an observed test failure may trigger work. Empty/invalid CI cannot spend a retry.
    if (attempt < lastAttempt && report.status === "failed" && report.exit === 1
        && report.tests === 2 && (report.passed === 0 || report.passed === 1)) {
      state = "repair";
      return "repair";
    }
    finish("failed");
    return "failed";
  }

  function cancel() {
    if (active()) finish("cancelled");
  }

  function revoke() {
    result = undefined;
    if (active()) finish("revoked");
    else if (state === "succeeded") state = "revoked";
  }

  async function artifact(authorize: () => boolean | Promise<boolean>): Promise<Artifact | undefined> {
    if (state !== "succeeded") return;
    try {
      if (await authorize() !== true) revoke();
    } catch {
      revoke();
    }
    // A concurrent denial clears the result even while this check is awaiting a response.
    return result && { ...result };
  }

  return { get state() { return state; }, track, receive, cancel, revoke, artifact };
}
