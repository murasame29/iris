import { ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { withResident } from "../../apps/resident/connect.ts";
import { addPath, context } from "../flowers/runtime.ts";
import { host } from "./http.ts";
import type { LiveConfig, ReviewRun } from "./types.ts";

const name = "murasame29/iris";
const origin = "http://" + host;
const tab = "X-Iris-Session";
const send = globalThis.fetch;
type Session = { cookie: string; [tab]: string };

let stage = "connect";
async function smoke(signal: AbortSignal) {
  let previous: Session | undefined, runId: string | undefined;
  let attempted = false, reconnected = false;
  // The CLI's only allowed fetch is the fixed tunnel below. Block even Ollama's tags
  // request if a slow poll loses the race with the baseline check.
  globalThis.fetch = async () => { attempted = true; throw Error(); };
  try {
    for (let i = 0; i < 2; i++) {
      stage = i ? "reconnect" : "connect";
      await withResident(async launch => {
        const url = new URL(launch);
        ok(url.origin === origin && /^#session=[a-f0-9]{64}$/.test(url.hash));
        const bearer = { authorization: "Bearer " + url.hash.slice("#session=".length) };
        async function api(path: string, status: number, headers: Record<string, string> = {}, body?: object) {
          const response = await send(origin + "/api/" + path, {
            method: body ? "POST" : "GET", redirect: "error", signal,
            headers: { origin, connection: "close", "content-type": "application/json", ...headers },
            body: body && JSON.stringify(body),
          });
          ok(response.status === status);
          return response;
        }

        stage = "probes";
        for (const path of ["/readyz", "/livez"]) {
          const response = await send(origin + path, { headers: { connection: "close" }, signal, redirect: "error" });
          ok(response.status === 204);
        }
        stage = "authentication";
        await api("config", 403);
        const login = await api("session", 204, bearer, {});
        await api("session", 403, bearer, {});
        const cookie = login.headers.getSetCookie()[0].split(";")[0];
        const key = login.headers.get(tab);
        ok(/^iris_local=[a-f0-9]{64}$/.test(cookie) && key && /^[a-f0-9]{64}$/.test(key));
        const auth = { cookie, [tab]: key };
        await api("config", 403, { cookie });
        await api("config", 403, { [tab]: key });
        const config = await (await api("config", 200, auth)).json() as LiveConfig;
        const [repo] = config.repositories;
        ok(config.runtime === "flowers" && config.persistent && config.models.join() === "ollama"
          && config.repositories.length === 1 && repo.name === name && repo.files.includes(addPath));
        async function current() {
          const runs = await (await api("runs", 200, auth)).json() as ReviewRun[];
          return runs.find(run => run.id === runId);
        }
        if (previous) {
          stage = "invalidation";
          await api("config", 403, previous);
          await api("config", 403, { ...previous, cookie });
          await api("config", 403, { ...previous, [tab]: key });
          ok(!await current());
          reconnected = true;
          return;
        }
        stage = "submission";
        previous = auth;
        const created = await api("runs", 201, { ...auth, "Idempotency-Key": randomUUID() }, {
          repoId: repo.id, baseSha: repo.sha, path: addPath, harness: "ollama",
          instruction: "Fix addition in add.js.",
        });
        const { id } = await created.json() as { id: string };
        ok(typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id));
        runId = id;
        stage = "baseline";
        try {
          // The first check starts after a real editor Sandbox has been provisioned.
          for (;;) {
            const run = await current();
            ok(run?.state === "running" && run.runtime === "flowers" && !run.archived && !run.checks.length);
            if (run.phase === "check") break;
            ok(run.phase === "fetch");
            await delay(500, undefined, { signal });
          }
        } finally {
          // Only the ID returned by this session's own creation request is eligible.
          await api("runs/" + id + "/cancel", 204, auth, {});
        }
        stage = "cancel";
        const stopped = await current();
        ok(stopped?.state === "cancelled" && stopped.endedAt && !stopped.headSha && !stopped.patch && !stopped.approved);
      }, { context, names: [name], kiro: false, signal });
      signal.throwIfAborted();
      ok(!attempted);
    }
    ok(reconnected && runId);
    console.log(JSON.stringify({ cancelled: runId, reconnected, model: false }));
  } finally { globalThis.fetch = send; }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--context" || args[1] !== context) throw Error("Expected --context admin@flowers");
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  try { await smoke(AbortSignal.any([stop.signal, AbortSignal.timeout(600_000)])); }
  catch { console.error("Resident check stopped at " + stage); process.exitCode = 1; }
}
