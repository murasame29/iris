// Only this parent has the disposable cluster's kubeconfig. The CLI can request
// three operations on a single fixture, with no caller-selected paths or commands.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fixture } from "../identity/github.ts";
import { readSource, writeSource, verifyWorkspace, type Inside } from "./kiro-fixture.ts";
import { freeUsage } from "./kiro-usage.ts";
import { probeKiro } from "./kiro.ts";

const fixed = fixture.replace("a - b", "a + b");
type Actions = { read(): string; write(source: string): void; test(): void };

export function gate(actions: Actions) {
  const names = ["read_add", "write_add", "test_add"];
  let next = -1;
  let closed = false;
  const completed: string[] = [];
  function reject(): never {
    closed = true;
    throw Error("Rejected fixture operation");
  }
  return {
    begin() {
      if (closed || next !== -1) reject();
      next = 0;
    },
    close() { closed = true; },
    verified: () => next === names.length && !closed,
    history: () => completed.slice(),
    accept(line: string) {
      try {
        const call = JSON.parse(line);
        if (closed || next < 0 || next >= names.length || !call || call.name !== names[next]
          || Object.keys(call).sort().join(",") !== "arguments,name") reject();
        const args = call.arguments;
        if (!args || typeof args !== "object" || Array.isArray(args)) reject();
        let text = "Updated add.js";
        if (next === 1) {
          if (Object.keys(args).length !== 1 || (args.source !== fixed && args.source !== fixed.slice(0, -1))) reject();
          actions.write(args.source.endsWith("\n") ? args.source : args.source + "\n");
        } else {
          if (Object.keys(args).length !== 0) reject();
          if (next === 0) {
            text = actions.read();
            if (text !== fixture) reject();
          } else {
            actions.test();
            text = "2 tests passed; the independent checkout also passed.";
          }
        }
        completed.push(names[next++]);
        return text;
      } catch { return reject(); }
    },
  };
}

export async function runWithKiro(inside: Inside, cancelAfterRead: boolean) {
  const usage = freeUsage();
  // This margin is a preflight check, not a provider-side spending limit.
  if (usage.total - usage.used < 1) throw Error("Insufficient included Kiro credits");
  let report: ReturnType<typeof verifyWorkspace> | undefined;
  let stop: (() => void) | undefined;
  const access = gate({
    read: () => readSource(inside),
    write: source => writeSource(inside, source),
    test: () => { report = verifyWorkspace(inside); },
  });
  const root = mkdtempSync("/tmp/iris-kiro-tools-");
  const path = join(root, "pod.sock");
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    const deny = () => { access.close(); socket.destroy(); };
    socket.on("error", deny);
    socket.setTimeout(25_000, deny);
    let buffer = "";
    socket.setEncoding("utf8").on("data", chunk => {
      buffer += chunk;
      if (buffer.length > 4096) return deny();
      if (!buffer.includes("\n")) return;
      if (buffer.indexOf("\n") !== buffer.length - 1) return deny();
      try {
        const text = access.accept(buffer);
        socket.end(JSON.stringify({ text }) + "\n");
        // Revoke all subsequent writes synchronously, before waiting for the CLI's acknowledgement.
        if (cancelAfterRead && access.history().length === 1) {
          access.close();
          stop?.();
        }
      }
      catch { deny(); }
    });
  });
  try {
    server.listen(path);
    await once(server, "listening");
    const start = performance.now();
    const result = await probeKiro(cancelAfterRead ? "cancel" : "once", {
      socket: path, ...access, begin(cancel) { access.begin(); stop = cancel; },
    });
    console.log({ actor: "kiro-cli", location: "WSL", target: "Sandbox", status: result.status,
      prompts: result.prompts, completed: access.history(), elapsedMs: Math.round(performance.now() - start) });
    if (cancelAfterRead) {
      assert.ok(result.status === "cancelled" && result.prompts === 1 && !report, "Missing Kiro cancellation");
      assert.deepEqual(access.history(), ["read_add"]);
      assert.ok(readSource(inside) === fixture, "Pod changed after cancellation");
      return "cancelled";
    }
    assert.ok(result.status === "verified" && result.prompts === 1 && report, "Kiro did not verify the edit");
    return report;
  } finally {
    access.close();
    for (const socket of clients) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}
