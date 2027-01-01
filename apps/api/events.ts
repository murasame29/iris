import type { Run, RunRef } from "../../packages/tasks/store.ts";

type Snapshot = Pick<Run, "state" | "attempt" | "sha">;
const encoder = new TextEncoder();
const headers = { "Cache-Control": "no-store" };

export function runEvents() {
  const active = new Set<{ ref: RunRef; stop: () => void }>();

  function revoke(ref: RunRef) {
    for (const connection of active) {
      if (connection.ref.taskId === ref.taskId && connection.ref.runId === ref.runId
          && connection.ref.ownerId === ref.ownerId) connection.stop();
    }
  }

  async function open(request: Request, ref: RunRef, permitted: (request: Request) => Promise<boolean>,
    read: () => Promise<Snapshot | undefined>) {
    if (request.headers.get("Last-Event-ID") === "terminal" || request.signal.aborted) {
      return new Response(null, { status: 204, headers });
    }
    if (active.size >= 4) return new Response(null, { status: 429, headers });
    const lifetime = new AbortController();
    const session = new Request(request, { signal: lifetime.signal });
    const closed = Promise.withResolvers<undefined>();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(stop, 60_000);
    const connection = { ref, stop };
    active.add(connection);
    request.signal.addEventListener("abort", stop, { once: true });

    function stop() {
      if (session.signal.aborted) return;
      lifetime.abort();
      request.signal.removeEventListener("abort", stop);
      clearTimeout(deadline);
      clearTimeout(poll);
      active.delete(connection);
      closed.resolve(undefined);
      controller?.close();
    }

    async function sample() {
      if (!await permitted(session) || session.signal.aborted) return;
      return read();
    }

    // Empty 204 tells EventSource to stop reconnecting. Never resume from a cached event.
    let snapshot = await Promise.race([sample(), closed.promise]).catch(() => undefined);
    if (!snapshot || session.signal.aborted) {
      stop();
      return new Response(null, { status: 204, headers });
    }

    let last: string | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      async pull(c) {
        try {
          while (!session.signal.aborted) {
            if (!snapshot) {
              const wait = new Promise<void>(resolve => { poll = setTimeout(resolve, 5_000); });
              await Promise.race([wait, closed.promise]);
              if (session.signal.aborted) return;
              snapshot = await Promise.race([sample(), closed.promise]);
              if (!snapshot || session.signal.aborted) return stop();
            }
            const { state, attempt, sha } = snapshot;
            snapshot = undefined;
            const data = JSON.stringify({ state, attempt, sha });
            if (data === last) continue;
            // A slow database read or a slow consumer may outlive the original grant.
            if (!await Promise.race([permitted(session), closed.promise]) || session.signal.aborted) return stop();
            last = data;
            const terminal = state === "succeeded" || state === "failed" || state === "cancelled";
            const prefix = terminal ? "id: terminal\n" : "";
            c.enqueue(encoder.encode(prefix + "data: " + data + "\n\n"));
            if (terminal) stop();
            return;
          }
        } catch {
          stop();
        }
      },
      cancel() { controller = undefined; stop(); },
    }, { highWaterMark: 0 });
    return new Response(stream, { headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8" } });
  }

  return { open, revoke };
}
