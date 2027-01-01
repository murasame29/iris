import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { Actor } from "./github.ts";
import type { task } from "./task.ts";

// The caller supplies the actor from the authenticated session. A wake-up carries no data
// and is followed by a fresh authorization before the next event is written.
export async function serveEvents(response: ServerResponse, subject: ReturnType<typeof task>,
  actor: Actor, next: (signal: AbortSignal) => Promise<void>) {
  const client = new AbortController();
  const signal = AbortSignal.any([subject.signal, client.signal]);
  const disconnect = () => client.abort();
  function finish() {
    if (response.destroyed || response.writableEnded) return;
    // EventSource stops reconnecting on HTTP 204. Never replay a cached log.
    if (!response.headersSent) response.writeHead(204, { "Cache-Control": "no-store" });
    response.end();
  }

  if (signal.aborted || response.destroyed || response.writableEnded) return finish();
  response.once("close", disconnect);
  response.once("error", disconnect);
  signal.addEventListener("abort", finish, { once: true });
  try {
    for await (const value of subject.stream(actor)) {
      if (signal.aborted) break;
      if (!response.headersSent) response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store",
      });
      if (!response.write("data: " + JSON.stringify(value) + "\n\n")) {
        await once(response, "drain", { signal });
      }
      if (signal.aborted) break;
      await next(signal);
      if (signal.aborted) break;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener("abort", finish);
    response.off("close", disconnect);
    response.off("error", disconnect);
    finish();
  }
}
