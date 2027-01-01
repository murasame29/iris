import type { Actor, Failure, Read, ReadResult } from "./github.ts";

type Action = "fetch" | "diff" | "logs" | "stream" | "instruct" | "cancel" | "retry" | "push";
type Denial = Failure | "not_owner" | "read_only" | "discarded";
type Result = { ok: true; value: string } | { ok: false; reason: Denial };
type Audit = {
  actor: Actor; task: string; target: string; action: Action;
  allowed: boolean; reason: Denial | "verified";
};

// A fixed in-memory edit. Only the fixture text crosses this interface.
function edit(file: string) {
  const before = file.split("\n")[1];
  const after = before.replace("a - b", "a + b");
  return {
    diff: ["--- a/add.js", "+++ b/add.js", "@@ -2 +2 @@", "-" + before, "+" + after, ""].join("\n"),
    logs: "add.js edited",
  };
}

// One probe instance per task. The caller supplies the authenticated actor,
// never an owner or a repository from an agent-provided task body.
export function task(owner: Actor, id: string, read: Read, audit: (event: Audit) => void) {
  let copy: ReturnType<typeof edit> | undefined;
  const lifetime = new AbortController();
  async function request(actor: Actor, action: Action): Promise<Result> {
    function record(result: Result) {
      audit({ actor, task: id, target: "private-fixture/add.js", action,
        allowed: result.ok, reason: result.ok ? "verified" : result.reason });
      return result;
    }
    if (actor !== owner) return record({ ok: false, reason: "not_owner" });
    if (action === "push") return record({ ok: false, reason: "read_only" });
    if (lifetime.signal.aborted || (!copy && action !== "fetch")) return record({ ok: false, reason: "discarded" });
    let result: ReadResult;
    try { result = await read(actor); }
    catch { result = { ok: false, reason: "unavailable" }; }
    if (!result.ok) {
      copy = undefined;
      lifetime.abort();
      return record(result);
    }
    // A concurrent failed check permanently invalidates this instance.
    if (lifetime.signal.aborted) return record({ ok: false, reason: "discarded" });
    copy ??= edit(result.file);
    const value = action === "diff" ? copy.diff :
      action === "logs" || action === "stream" ? copy.logs : "authorized";
    return record({ ok: true, value });
  }

  async function* stream(actor: Actor) {
    while (true) {
      const event = await request(actor, "stream");
      if (!event.ok) return event.reason;
      // Another operation may have revoked the task while this event was queued.
      if (lifetime.signal.aborted) return "discarded";
      yield event.value;
    }
  }
  return { request, stream, signal: lifetime.signal };
}
