import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { Pool } from "pg";
import { localApp } from "../../poc/web/http.ts";
import { liveSession } from "../../poc/web/live.ts";
import { remoteFlowers } from "./adapter.ts";
import { peer } from "./peer.ts";
import { remoteTools } from "./workspace.ts";

export type Active = ReturnType<typeof localApp>;

function request(value: unknown, revision: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length !== (Object.hasOwn(value, "allowDraftPR") ? 4 : 3)) throw Error();
  const { names, kiro, revision: expected, allowDraftPR = false } = value as Record<string, unknown>;
  if (revision !== expected || typeof kiro !== "boolean" || !Array.isArray(names) || !names.length
      || typeof allowDraftPR !== "boolean" || (allowDraftPR && names.length !== 1)
      || names.length > 8 || !names.every(n => typeof n === "string" && /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/i.test(n))
      || new Set(names.map(n => n.toLowerCase())).size !== names.length) throw Error();
  return { names: names as string[], kiro, allowDraftPR };
}

// Only the private operator socket can attach credentials. One bridge owns one capability,
// one in-memory controller and its temporary workspaces. The database survives disconnections.
export function control(pool: Pool, revision: string, index: string, start = liveSession) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("Expected a release revision");
  let current: Active | undefined;
  let draining: Promise<void> | undefined;
  let stopped = false;
  let interrupt: (() => void) | undefined;

  function attach(socket: Duplex) {
    if (stopped || draining) { socket.destroy(); return; }
    const stop = new AbortController();
    const ended = Promise.withResolvers<void>();
    draining = ended.promise;
    const signal = stop.signal;
    let created: ReturnType<typeof start> | undefined;
    let tools: ReturnType<typeof remoteTools> | undefined;
    let expiry: NodeJS.Timeout;
    function reset(ms: number) {
      clearTimeout(expiry);
      expiry = setTimeout(() => stop.abort(), ms);
    }
    reset(15_000);
    const channel = peer(socket, socket, async (method, body, s) => {
      if (method === "session.ping" && created && body === null) {
        reset(45_000);
        return true;
      }
      if (method === "session.open" && !created) {
        try {
          const { names, kiro, allowDraftPR } = request(body, revision);
          reset(45_000);
          const lifetime = AbortSignal.any([s, signal]);
          tools = remoteTools(channel.call, signal, allowDraftPR);
          created = start(pool, names, kiro, lifetime, tools.deps, remoteFlowers(channel.call), true);
          const session = await created;
          lifetime.throwIfAborted();
          const launch = randomBytes(32).toString("hex");
          current = localApp(session, index, launch);
          return { launch, revision, ...(allowDraftPR && { allowDraftPR }) };
        } catch {
          stop.abort();
          throw Error("Session startup failed");
        }
      }
      if (created && tools && (method === "tools.authorize" || method === "tools.verifyPublication")) {
        return tools.handle(method, body, s);
      }
      throw Error();
    }, signal);
    interrupt = () => stop.abort();
    void channel.closed.then(async () => {
      current = undefined;
      stop.abort();
      clearTimeout(expiry);
      try {
        const session = await created;
        await session?.close();
      } catch {
        // Workspaces and Sandbox leases are also reclaimed independently by the operator.
        console.error("Iris session closed without a complete acknowledgment");
      } finally {
        interrupt = undefined;
        draining = undefined;
        ended.resolve();
      }
    });
  }

  return {
    active: () => current,
    attach,
    async close() { stopped = true; interrupt?.(); await draining; },
  };
}
