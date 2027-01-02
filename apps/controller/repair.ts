import {
  isHarnessRequest, type Harnesses, type HarnessId, type Phase, type Proposal,
} from "../../packages/harness/index.ts";
import type { Attempt, RunRef, taskStore } from "../../packages/tasks/store.ts";
import { execute, type Result } from "./run.ts";

export type RepairOptions = {
  store: Omit<ReturnType<typeof taskStore>, "propose">;
  harnesses: Harnesses;
  signal: AbortSignal;
  deadline: number;
  authorize(a: Attempt, signal: AbortSignal): Promise<boolean>;
  create(a: Attempt, deadline: number, signal: AbortSignal): Promise<string>;
  remove(a: Attempt, uid: string): Promise<void>;
  current(a: Attempt, uid: string, signal: AbortSignal): Promise<boolean>;
  check(a: Attempt, uid: string, signal: AbortSignal): Promise<{
    sha: string; runId: string; tests: number; passed: number; exit: number | null; status: string;
  }>;
  apply(a: Attempt, uid: string, proposal: Readonly<Proposal>, signal: AbortSignal): Promise<string>;
  progress?(phase: Phase): void;
  grantIncluded?(id: HarnessId, signal: AbortSignal): Promise<boolean>;
};

const commit = (sha: string) => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha);

export async function repair(ref: RunRef, options: RepairOptions): Promise<Result> {
  const { store, harnesses, deadline, authorize, create, remove } = options;
  const { ownerId, taskId, runId } = ref;
  const key = Object.freeze({ ownerId, taskId, runId });
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);

  try {
    const initial = await store.getRun(key);
    if (!initial || initial.ownerId !== ownerId || initial.taskId !== taskId || initial.runId !== runId
        || initial.state !== "queued" || initial.attempt !== null || initial.sha !== null
        || !commit(initial.baseSha) || !initial.harness) return "not_claimed";
    const { baseSha, harness } = initial;
    const stored = await store.getRequest(key);
    if (!isHarnessRequest(stored) || stored.harness !== harness
        || !harnesses.enabled.includes(stored.harness)) return "not_claimed";
    const request = Object.freeze({ ...stored });
    const commits = new Set([baseSha]);
    const environments = new Set<string>();
    const jobs = new Set<string>();
    let expectedTests = 1;
    let sha = baseSha;

    for (let attempt = 0; attempt <= 2; attempt++) {
      let next: string | undefined;
      const result = await execute({ ...key, attempt, sha }, {
        store, authorize, deadline, signal,
        sandbox: {
          create, remove,
          async execute(a, uid, active) {
            if (environments.has(uid)) return false;
            environments.add(uid);
            async function current(s: AbortSignal) {
              const live = () => !s.aborted && Date.now() < deadline;
              try {
                if (live() && await authorize(a, s) === true && live()
                    && await options.current(a, uid, s) === true && live()) {
                  // An API cancellation may commit while the Sandbox UID lookup is pending.
                  const row = await store.getRun(key);
                  if (row?.state === "running" && row.ownerId === ownerId && row.taskId === taskId
                      && row.runId === runId && row.attempt === a.attempt && row.sha === a.sha
                      && row.baseSha === baseSha && row.harness === request.harness && live()) return true;
                }
              } catch { /* An unconfirmed identity cannot authorize further work. */ }
              stop.abort();
              return false;
            }

            if (!await current(active)) return false;
            const report = await options.check(a, uid, active);
            if (!await current(active)) return false;
            const { runId: job, tests, passed, exit, status } = report;
            if (report.sha !== a.sha || typeof job !== "string" || !job || job.trim() !== job || jobs.has(job)
                || !Number.isSafeInteger(tests) || tests < expectedTests
                || !Number.isSafeInteger(passed) || passed < 0 || passed > tests) return false;
            jobs.add(job);
            expectedTests = tests;
            if (status === "passed") return attempt > 0 && exit === 0 && passed === tests;
            if (status !== "failed" || exit !== 1 || passed === tests || attempt === 2) return false;

            const dispatch = await harnesses.dispatch({ request, sandboxUid: uid, sha: a.sha, deadline, signal: active }, {
              current, progress: options.progress,
              // A grant for the initial fix never authorizes a second billed inference.
              grantIncluded: attempt === 0 ? options.grantIncluded : undefined,
              async accept(change, s) {
                const candidate = await options.apply(a, uid, change, s);
                if (!commit(candidate) || commits.has(candidate)) return false;
                next = candidate;
                return true;
              },
            });
            return dispatch === "accepted" && next !== undefined ? "retry" : false;
          },
        },
      });
      if (result !== "retryable") return result;
      if (!next) return "failed";
      commits.add(next);
      sha = next;
    }
    return "failed";
  } catch {
    return "failed";
  }
}
