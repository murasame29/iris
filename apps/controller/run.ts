import type { Attempt, taskStore } from "../../packages/tasks/store.ts";

type Step = boolean | "retry" | "proposed";

export type Adapter = {
  // Provision only. Even after abort, return the created UID or roll back before rejecting.
  create(attempt: Attempt, deadline: number, signal: AbortSignal): Promise<string>;
  execute(attempt: Attempt, uid: string, signal: AbortSignal): Promise<Step>;
  // Delete with a UID precondition and confirm removal. Never fall back to the name.
  remove(attempt: Attempt, uid: string): Promise<void>;
};

export type Options = {
  store: Pick<ReturnType<typeof taskStore>, "claim" | "getRun" | "finish" | "cancelAttempt">
    & Partial<Pick<ReturnType<typeof taskStore>, "retry" | "propose">>;
  authorize(attempt: Attempt, signal: AbortSignal): Promise<boolean>;
  sandbox: Adapter;
  deadline: number; // Unix milliseconds
  accessTimeoutMs?: number;
  signal: AbortSignal;
};
export type Result = "not_claimed" | "retryable" | "cancelled" | "failed" | "cleanup_failed" | "succeeded";

export async function execute(input: Attempt, options: Options): Promise<Result> {
  const { store, sandbox, authorize, deadline } = options;
  const { ownerId, taskId, runId, attempt, sha } = input;
  const run = Object.freeze({ ownerId, taskId, runId, attempt, sha });
  const remaining = deadline - Date.now();
  if (!Number.isSafeInteger(deadline) || remaining > 2 ** 31 - 1) return "failed";
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const timer = setTimeout(() => stop.abort(), Math.max(0, remaining));
  const stopped = () => signal.aborted || Date.now() >= deadline;

  // A hung worker must not delay deletion once its UID is known.
  async function interruptible<T>(work: () => Promise<T>, until = signal): Promise<T | false> {
    if (stopped() || until.aborted) return false;
    const ended = Promise.withResolvers<false>();
    const abort = () => ended.resolve(false);
    until.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([ended.promise, work()]);
    } finally {
      until.removeEventListener("abort", abort);
    }
  }

  async function current() {
    const row = await store.getRun(run);
    return row?.state === "running" && row.ownerId === ownerId && row.taskId === taskId
      && row.runId === runId && row.attempt === attempt && row.sha === sha;
  }

  type Check = (signal: AbortSignal) => Promise<boolean>;
  const access: Check = s => authorize(run, s);

  async function bounded(check: Check, parent = signal) {
    const limit = new AbortController();
    const until = AbortSignal.any([parent, limit.signal]);
    const budget = check === access ? Math.min(options.accessTimeoutMs ?? 5000, 15000) : 5000;
    const timeout = setTimeout(() => limit.abort(), budget);
    try {
      return await interruptible(() => check(until), until) === true && !until.aborted;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function permitted() {
    return await bounded(access) && await bounded(current) && !stopped();
  }

  async function cancel(): Promise<Result> {
    stop.abort();
    if (await store.cancelAttempt(run)) return "cancelled";
    const row = await store.getRun(run);
    return row?.state === "cancelled" && row.attempt === attempt && row.sha === sha ? "cancelled" : "failed";
  }

  // Independent loops keep API stops responsive during slow authorization checks.
  function watch(interval: number, check: Check) {
    const done = new AbortController();
    const until = AbortSignal.any([signal, done.signal]);
    let poll = setTimeout(inspect, interval);
    async function inspect() {
      const allowed = await bounded(check, until);
      if (until.aborted || stopped()) return;
      if (!allowed) stop.abort();
      else poll = setTimeout(inspect, interval);
    }
    return () => { clearTimeout(poll); done.abort(); };
  }

  try {
    if (await store.claim(run) !== true) return "not_claimed";
    if (!await permitted() || stopped()) return await cancel();

    let uid: string | undefined;
    let result: Step = false;
    let cleanupFailed = false;
    const stopPolling = watch(1000, current);
    const stopChecking = watch(5000, access);
    try {
      // Wait for a late create response so cancellation cannot orphan a new Sandbox.
      uid = await sandbox.create(run, deadline, signal);
      if (typeof uid !== "string" || !uid.trim()) {
        uid = undefined;
        cleanupFailed = true;
      } else if (!await permitted()) {
        stop.abort();
      } else {
        const created = uid;
        result = await interruptible(() => sandbox.execute(run, created, signal));
      }
    } catch {
      result = false;
    } finally {
      stopPolling();
      stopChecking();
      if (uid) {
        try { await sandbox.remove(run, uid); } catch { cleanupFailed = true; }
      }
    }

    if (cleanupFailed) {
      await store.finish(run, "failed").catch(() => false);
      return "cleanup_failed";
    }
    if ((result && !await permitted()) || stopped()) return await cancel();
    // The store evaluates the guard under the Run lock and again just before COMMIT.
    const canAdvance = () => !stopped();
    if (result === "proposed" && attempt === 0 && store.propose) {
      if (await store.propose(run, canAdvance) === true) return "retryable";
      return stopped() ? await cancel() : "failed";
    }
    if (result === "retry" && attempt < 2 && store.retry) {
      if (await store.retry(run, canAdvance) === true) return "retryable";
      return stopped() ? await cancel() : "failed";
    }
    if (result !== true) {
      await store.finish(run, "failed");
      return "failed";
    }
    const finished = await store.finish(run, "succeeded", canAdvance);
    if (finished === true) return "succeeded";
    return stopped() ? await cancel() : "failed";
  } catch {
    // In particular, a lost commit response never grants authority to start or publish.
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}
