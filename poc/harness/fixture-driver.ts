import { createHarnesses, type HarnessId, type Input, type Proposal } from "../../packages/harness/index.ts";
import { fixture } from "../identity/github.ts";
import { prompt } from "./codex-local.ts";

export type Grant = "kiro-cli" | "kiro-crew";
export type Binding = Pick<Input, "sandboxUid" | "sha" | "deadline">;
export type FixtureDriver = {
  harness: HarnessId;
  billing: "offline" | "included";
  run(input: Input): Promise<string | undefined>;
};

// Only trusted management code selects a driver or supplies a grant, never the editing Pod.
export async function dispatchFixture(driver: FixtureDriver, binding: Binding,
  current: () => Promise<boolean>, parent: AbortSignal, grant?: Grant) {
  const { harness, billing } = driver;
  let pending: Promise<Proposal> | undefined;
  const gate = createHarnesses({ [harness]: {
    billing,
    run(input: Input) {
      pending = driver.run(input).then(text => {
        if (typeof text !== "string") throw Error("Missing repair");
        return { kind: "replacement" as const, text };
      });
      return pending;
    },
  } });
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const abort = () => stop.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    let candidate: string | undefined;
    const result = await gate.dispatch({ ...binding, request: { harness, instruction: prompt }, signal }, {
      current,
      grantIncluded: async id => id === grant,
      async accept(change) {
        if (change.kind !== "replacement" || change.text !== fixture.replace("a - b", "a + b")) return false;
        candidate = change.text;
        return true;
      },
    });
    // dispatch can return on abort before a local child has emitted close. These
    // fixed drivers enforce process timeouts and settle after their own cleanup.
    if (pending) await pending.catch(() => {});
    return result === "accepted" && !signal.aborted && Date.now() < binding.deadline ? candidate : undefined;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
