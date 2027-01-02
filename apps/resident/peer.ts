import { isUtf8 } from "node:buffer";
import type { Readable, Writable } from "node:stream";

export type Handler = (method: string, body: unknown, signal: AbortSignal) => Promise<unknown>;

const limit = 1024 * 1024;
const concurrency = 16;
const validMethod = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z][a-zA-Z0-9_.:/-]{0,95}$/.test(s);
const failure = () => Error("RPC unavailable");

// Each direction numbers its own requests consecutively. Terminal responses can be out of order.
function encode(frame: unknown[]) {
  const line = JSON.stringify(frame, (_key, value) => {
    if (typeof value === "function" || typeof value === "symbol" || value instanceof Error
        || (typeof value === "number" && !Number.isFinite(value))) throw failure();
    return value;
  });
  if (Buffer.byteLength(line) >= limit) throw failure();
  return Buffer.from(line + "\n");
}

export function peer(input: Readable, output: Writable, handle: Handler, signal: AbortSignal) {
  const ended = Promise.withResolvers<void>();
  const pending = new Map<number, ((ok: boolean, value?: unknown) => void) | undefined>();
  const running = new Map<number, AbortController>();
  const queue: Buffer[] = [];
  const bytes = Buffer.allocUnsafe(limit);
  let length = 0, sent = 0, received = 0;
  let stopped = false, writing = false;

  function close() {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", close);
    input.off("data", read);
    input.off("end", close);
    output.off("finish", close);
    output.off("drain", ready);
    queue.length = 0;
    for (const finish of pending.values()) finish?.(false);
    pending.clear();
    for (const controller of running.values()) controller.abort();
    running.clear();
    ended.resolve();
    input.destroy();
    output.destroy();
  }

  // Serialize writes and wait for drain when the stream signals backpressure.
  function ready() {
    writing = false;
    pump();
  }
  function pump() {
    if (stopped || writing || !queue.length) return;
    writing = true;
    try {
      const writable = output.write(queue.shift()!, error => {
        if (error) close();
        else if (writable) ready();
      });
      if (!writable && !stopped) output.once("drain", ready);
    } catch { close(); }
  }
  function send(frame: Buffer) {
    if (stopped) return;
    // Bound queued requests, cancellations and replies even if the other end stops reading.
    if (queue.length >= 3 * concurrency) return close();
    queue.push(frame);
    pump();
  }

  function call(method: string, body: unknown, until: AbortSignal): Promise<unknown> {
    const result = Promise.withResolvers<unknown>();
    // A disconnect can race the caller attaching a rejection handler.
    void result.promise.catch(() => {});
    try {
      if (stopped || until.aborted || !validMethod(method) || pending.size >= concurrency
          || sent === Number.MAX_SAFE_INTEGER) throw failure();
      const id = sent + 1;
      const request = encode(["call", id, method, body]);
      if (stopped || until.aborted || id !== sent + 1) throw failure();
      function cancel() {
        // Retain a bounded tombstone until the crossed reply or cancellation acknowledgment arrives.
        pending.set(id, undefined);
        result.reject(Error("RPC cancelled"));
        send(encode(["cancel", id]));
      }
      until.addEventListener("abort", cancel, { once: true });
      pending.set(id, (ok, value) => {
        until.removeEventListener("abort", cancel);
        if (ok) result.resolve(value);
        else result.reject(failure());
      });
      sent = id;
      send(request);
    } catch { result.reject(failure()); }
    return result.promise;
  }

  async function respond(id: number, method: string, body: unknown, controller: AbortController) {
    let reply: Buffer;
    try {
      const value = await handle(method, body, controller.signal);
      if (controller.signal.aborted) return;
      reply = encode(["ok", id, value]);
    } catch {
      reply = encode(["error", id]);
    } finally {
      running.delete(id);
    }
    if (!controller.signal.aborted) send(reply);
  }

  function receive(line: string) {
    const frame: unknown = JSON.parse(line);
    if (!Array.isArray(frame) || JSON.stringify(frame) !== line) throw failure();
    const [type, id, field, body] = frame;
    if (!Number.isSafeInteger(id) || id <= 0) throw failure();
    if (type === "call" && frame.length === 4 && validMethod(field) && id === received + 1) {
      received = id;
      if (running.size >= concurrency) return send(encode(["error", id]));
      const controller = new AbortController();
      running.set(id, controller);
      void respond(id, field, body, controller).catch(close);
    } else if (type === "cancel" && frame.length === 2 && id <= received) {
      // A cancellation may arrive after a terminal response has already been sent.
      const controller = running.get(id);
      if (controller && !controller.signal.aborted) {
        controller.abort();
        send(encode(["error", id]));
      }
    } else if (((type === "ok" && frame.length === 3) || (type === "error" && frame.length === 2)) && pending.has(id)) {
      const finish = pending.get(id);
      pending.delete(id);
      finish?.(type === "ok", field);
    } else throw failure();
  }

  function read(chunk: unknown) {
    try {
      const data = typeof chunk === "string" && chunk.isWellFormed() ? Buffer.from(chunk) : chunk;
      if (!Buffer.isBuffer(data) || data.includes(13)) throw failure();
      let start = 0;
      while (!stopped && start < data.length) {
        const newline = data.indexOf(10, start);
        const end = newline < 0 ? data.length : newline;
        if (length + end - start >= limit) throw failure();
        length += data.copy(bytes, length, start, end);
        if (newline < 0) break;
        if (!length || !isUtf8(bytes.subarray(0, length))) throw failure();
        const line = bytes.toString("utf8", 0, length);
        length = 0;
        receive(line);
        start = newline + 1;
      }
    } catch { close(); }
  }

  // Keep error listeners until destruction completes, including when a write fails asynchronously.
  for (const stream of new Set([input, output])) {
    stream.on("error", close);
    stream.once("close", () => { stream.off("error", close); close(); });
  }
  signal.addEventListener("abort", close, { once: true });
  input.once("end", close);
  output.once("finish", close);
  if (signal.aborted || !input.readable || !output.writable) close();
  else input.on("data", read);
  return { call, closed: ended.promise, close };
}
