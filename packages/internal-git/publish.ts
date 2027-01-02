import { isDeepStrictEqual } from "node:util";
import { isUtf8 } from "node:buffer";
import { matches, snapshot, type Draft, type Checks } from "./draft.ts";
import { githubTransport } from "./github.ts";
import { publishBranch, type openRepository } from "./repository.ts";
import { submissions, type Submission } from "./submission.ts";

type Publication = { action: "publish-draft"; draft: Draft };
type Options = {
  workspace: Awaited<ReturnType<typeof openRepository>>;
  checks: Checks;
  consumePublication(id: string, actorId: string, signal: AbortSignal): Promise<Publication | undefined>;
  credential(actorId: string, signal: AbortSignal): Promise<string>;
};
const error = () => Error("GitHub request unavailable");
const maxResponse = 512 * 1024;

// The origin and REST paths are selected internally. Never follow a redirect with the authorization header.
async function request(token: string, method: "GET" | "POST", path: string, signal: AbortSignal, body?: unknown) {
  const until = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const result = await fetch("https://api.github.com" + path, {
    method, redirect: "error", cache: "no-store", credentials: "omit", signal: until,
    headers: {
      Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
      "User-Agent": "Iris-Submission", "X-GitHub-Api-Version": "2026-03-10",
      ...(method === "POST" && { "Content-Type": "application/json" }),
    }, body: method === "POST" ? JSON.stringify(body) : undefined,
  });
  const reader = result.body?.getReader();
  if (!reader) throw error();
  try {
    if (result.status !== (method === "POST" ? 201 : 200) || result.redirected ||
        !/^application\/json(?:\s*;|$)/i.test(result.headers.get("content-type") ?? "")) throw error();
    let length = 0;
    const data = Buffer.allocUnsafe(maxResponse);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > maxResponse) throw error();
      data.set(value, length);
      length += value.byteLength;
    }
    until.throwIfAborted();
    const bytes = data.subarray(0, length);
    if (!isUtf8(bytes)) throw error();
    return JSON.parse(bytes.toString()) as unknown;
  } finally { await reader.cancel().catch(() => {}); }
}

// Management host only. Ordinary Iris acknowledgments do not have the required action.
// Bind the complete approval (including CI, task and attempt) before asking for the person's credential.
export async function submitGitHub(options: Options, expected: Draft, approvalId: string, actorId: string,
  parent: AbortSignal): Promise<Submission> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(120_000)]);
  const deny = (): Submission => ({ status: signal.aborted ? "cancelled" : "denied" });
  try {
    const pinned = snapshot(expected);
    if (!pinned || actorId !== pinned.ownerId || signal.aborted || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(approvalId)) return deny();
    let token: string | undefined, pushAttempted = false, postAttempted = false;
    const confirm = async (until: AbortSignal) => {
      until.throwIfAborted();
      if (await options.checks.canWrite(pinned) !== true) throw error();
      until.throwIfAborted();
      const live = await options.checks.current(pinned);
      if (!live || !matches(pinned, live)) throw error();
      until.throwIfAborted();
    };
    const transport = githubTransport(pinned, {
      async request(method, path, until, body) {
        if (!token) throw error();
        if (method === "POST") {
          await confirm(until);
          until.throwIfAborted();
          postAttempted = true;
        }
        return request(token, method, path, until, body);
      },
      async publish(branch, until) {
        if (!token) throw error();
        await confirm(until);
        until.throwIfAborted();
        pushAttempted = true;
        return publishBranch(options.workspace, branch, token, until);
      },
    });
    const api = submissions({
      checks: options.checks, transport,
      async consume(id, actor) {
        const record = await options.consumePublication(id, actor, signal);
        if (signal.aborted || record?.action !== "publish-draft" || !isDeepStrictEqual(snapshot(record.draft), pinned)) return;
        const value = await options.credential(actor, signal);
        if (signal.aborted || typeof value !== "string" || !/^gho_[a-zA-Z0-9]{36}$/.test(value)) return;
        token = value;
        return pinned;
      },
    });
    try {
      const outcome = await api.submit(approvalId, actorId, signal);
      if (outcome.status === "branch_unknown" && !pushAttempted) return deny();
      if (outcome.status === "draft_unknown" && !postAttempted) return { status: "branch_only", head: outcome.head };
      return outcome;
    } finally { token = undefined; }
  } catch { return deny(); }
}
