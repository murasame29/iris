import { createHash } from "node:crypto";
import { matches, snapshot, type Checks, type Draft } from "./draft.ts";

export type Refs = Readonly<{
  actorId: string; repoId: number; repo: string;
  base: string; baseSha: string; head: string; headSha: string;
}>;
type Pull = Refs & { readonly draft: true };

export type Transport = {
  // Atomically require a missing ref. An existing ref cannot be updated, even by fast-forward.
  createBranch(request: Refs & { readonly onlyIfAbsent: true }, signal: AbortSignal): Promise<(Refs & { created: true }) | "exists">;
  readRefs(request: Refs, signal: AbortSignal): Promise<Refs | undefined>;
  createDraft(request: Pull, signal: AbortSignal): Promise<Pull & { number: number }>;
};

export type Submission =
  | { status: "denied" | "cancelled" }
  | { status: "branch_exists" | "branch_unknown" | "branch_only" | "draft_unknown"; head: string }
  | { status: "created"; head: string; number: number };

function same(want: Refs, got: Refs | undefined) {
  return got?.actorId === want.actorId && got.repoId === want.repoId && got.repo === want.repo
    && got.base === want.base && got.baseSha === want.baseSha && got.head === want.head && got.headSha === want.headSha;
}

export function approvedRefs(draft: Draft): Refs {
  // Stable per approved revision, independent of retries and free of user-supplied ref syntax.
  const key = JSON.stringify([draft.ownerId, draft.repoId, draft.runId, draft.attempt, draft.sha]);
  const head = "iris/" + createHash("sha256").update(key).digest("hex");
  if (head === draft.branch) throw Error("Invalid branch");
  return Object.freeze({ actorId: draft.ownerId, repoId: draft.repoId, repo: draft.repo,
    base: draft.branch, baseSha: draft.baseSha, head, headSha: draft.sha });
}

type Options = {
  consume(approvalId: string, actorId: string): Promise<Draft | undefined>;
  checks: Checks;
  transport: Transport;
};

// Each write is attempted at most once. Never compensate by deleting or updating a ref.
export function submissions({ consume, checks, transport }: Options) {
  async function submit(approvalId: string, actorId: string, signal: AbortSignal): Promise<Submission> {
    const stopped = Promise.withResolvers<undefined>();
    const abort = () => stopped.resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
    async function wait<T>(start: () => Promise<T>) {
      signal.throwIfAborted();
      const value = await Promise.race([start(), stopped.promise]);
      signal.throwIfAborted();
      return value;
    }

    let outcome: Submission = { status: "denied" };
    try {
      const approval = await wait(() => consume(approvalId, actorId));
      const draft = approval && snapshot(approval);
      if (!draft || draft.ownerId !== actorId) return outcome;
      const refs = approvedRefs(draft);
      const { head } = refs;

      const branch = await wait(() => {
        outcome = { status: "branch_unknown", head };
        return transport.createBranch(Object.freeze({ ...refs, onlyIfAbsent: true }), signal);
      });
      if (branch === "exists") return { status: "branch_exists", head };
      if (branch?.created !== true || !same(refs, branch)) return outcome;
      outcome = { status: "branch_only", head };

      if (await wait(() => checks.canWrite(draft)) !== true) return outcome;
      if (!same(refs, await wait(() => transport.readRefs(refs, signal)))) return outcome;
      const now = await wait(() => checks.current(draft));
      if (!now || !matches(draft, now)) return outcome;

      const pr = await wait(() => {
        outcome = { status: "draft_unknown", head };
        return transport.createDraft(Object.freeze({ ...refs, draft: true }), signal);
      });
      if (!pr || !same(refs, pr) || pr.draft !== true || !Number.isSafeInteger(pr.number) || pr.number <= 0) return outcome;
      return { status: "created", head, number: pr.number };
    } catch {
      return signal.aborted && outcome.status === "denied" ? { status: "cancelled" } : outcome;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return { submit };
}
