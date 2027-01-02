// Only the manager registers drivers. A Run cannot supply a command, URL, environment or billing policy.
export const harnessIds = Object.freeze(["codex-acp", "kiro-cli", "kiro-crew", "ollama"] as const);
export type HarnessId = typeof harnessIds[number];
export type HarnessRequest = { harness: HarnessId; instruction: string };

export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === "string" && harnessIds.some(id => id === value);
}

export function isHarnessRequest(value: unknown): value is HarnessRequest {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(value, "harness") || !Object.hasOwn(value, "instruction") || Object.keys(value).length !== 2) return false;
  const { harness, instruction } = value as Record<string, unknown>;
  return isHarnessId(harness) && typeof instruction === "string" && instruction.trim().length > 0 &&
    instruction.isWellFormed() && !instruction.includes("\0") && Buffer.byteLength(instruction) <= 8192;
}

export type Proposal = { kind: "workspace" } | { kind: "replacement"; text: string };
export type Phase = "starting" | "editing" | "reviewing" | "verifying";
export type Input = Readonly<HarnessRequest & {
  sandboxUid: string; sha: string; deadline: number; signal: AbortSignal;
  reviewing(): void;
}>;

export type Driver = {
  billing: "offline" | "included";
  run(input: Input): Promise<Proposal>;
};
export type Registry = Partial<Record<HarnessId, Driver>>;
export type Result = "accepted" | "unavailable" | "denied" | "failed" | "cancelled" | "expired";

type Hooks = {
  // Recheck the exact Run, attempt, Sandbox UID and current owner permission.
  current(signal: AbortSignal): Promise<boolean>;
  // The receiver must independently validate the change. Never log driver text.
  accept(change: Readonly<Proposal>, signal: AbortSignal): Promise<boolean>;
  progress?(phase: Phase): void;
  // Only trusted management code may supply a grant. No payment authorization is implicit.
  grantIncluded?(id: HarnessId, signal: AbortSignal): Promise<boolean>;
};

function proposal(value: Proposal): Readonly<Proposal> | undefined {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "kind")) return;
  const keys = Object.keys(value).length;
  if (value.kind === "workspace" && keys === 1) return Object.freeze({ kind: "workspace" });
  if (value.kind === "replacement" && keys === 2 && Object.hasOwn(value, "text")) {
    const text = value.text;
    if (typeof text === "string" && text.length && text.isWellFormed() && !text.includes("\0") &&
        Buffer.byteLength(text) <= 256 * 1024) return Object.freeze({ kind: "replacement", text });
  }
}

export type Execution = {
  request: HarnessRequest; sandboxUid: string; sha: string; deadline: number; signal: AbortSignal;
};

// A dispatch is one attempt. The caller owns durable claims, cleanup and the final CI decision.
export function createHarnesses(registry: Registry) {
  const drivers = new Map<HarnessId, Driver>();
  for (const id of harnessIds) {
    if (!Object.hasOwn(registry, id)) continue;
    const driver = registry[id];
    if (!driver || !["offline", "included"].includes(driver.billing) || typeof driver.run !== "function") {
      throw Error("Invalid harness configuration");
    }
    drivers.set(id, { billing: driver.billing, run: driver.run.bind(driver) });
  }

  async function dispatch({ request, sandboxUid, sha, deadline, signal: parent }: Execution, hooks: Hooks): Promise<Result> {
    if (!isHarnessRequest(request) || typeof sandboxUid !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(sandboxUid)
        || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)
        || !Number.isSafeInteger(deadline) || deadline - Date.now() > 2 ** 31 - 1) return "denied";
    const { harness, instruction } = request;
    const driver = drivers.get(harness);
    if (!driver) return "unavailable";
    if (parent.aborted) return "cancelled";
    if (Date.now() >= deadline) return "expired";
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    parent.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
    const interrupted = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
    const active = () => !signal.aborted && Date.now() < deadline;
    async function wait<T>(start: () => Promise<T>) {
      if (!active()) throw Error("Stopped");
      const value = await Promise.race([start(), interrupted.promise]);
      if (!active()) throw Error("Stopped");
      return value as T;
    }
    const allowed = async () => (await wait(() => hooks.current(signal))) === true;
    try {
      if (!await allowed()) return "denied";
      if (driver.billing === "included" && (!hooks.grantIncluded ||
          await wait(() => hooks.grantIncluded!(harness, signal)) !== true || !await allowed())) return "denied";
      hooks.progress?.("starting");
      let editing = true;
      const input: Input = Object.freeze({
        harness, instruction, sandboxUid, sha, deadline, signal,
        reviewing() {
          if (active() && editing) {
            editing = false;
            hooks.progress?.("reviewing");
          }
        },
      });
      hooks.progress?.("editing");
      const change = proposal(await wait(() => driver.run(input)));
      editing = false;
      if (!change) return "failed";
      if (!await allowed()) return "denied";
      hooks.progress?.("verifying");
      if (await wait(() => hooks.accept(change, signal)) !== true) return "failed";
      return await allowed() ? "accepted" : "denied";
    } catch {
      return parent.aborted ? "cancelled" : !active() ? "expired" : "failed";
    } finally {
      clearTimeout(timer);
      parent.removeEventListener("abort", abort);
      abort();
    }
  }
  return { enabled: Object.freeze([...drivers.keys()]), dispatch };
}
export type Harnesses = ReturnType<typeof createHarnesses>;
