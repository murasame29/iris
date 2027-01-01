import assert from "node:assert/strict";
import { Duplex, PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { serve } from "./kiro-tools.ts";

const path = "/tmp/iris-kiro-tools-aB12c3/pod.sock";
const rpc = (method: string, id?: number, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n";
const init = rpc("initialize", 0, { protocolVersion: "2024-11-05" });
const ready = init + rpc("notifications/initialized");
const read = rpc("tools/call", 1, { name: "read_add", arguments: {} });

// No real socket, subprocess, credentials or cluster.
async function exchange(input: string, response = '{"text":"ok"}\n') {
  const requests: string[] = [];
  const output = new PassThrough();
  const data = Buffer.from(input);
  await serve(path, Readable.from([data.subarray(0, 7), data.subarray(7)]), output, address => {
    assert.equal(address, path);
    const socket = new Duplex({
      read() {},
      write(chunk, _, done) {
        requests.push(chunk.toString());
        queueMicrotask(() => {
          assert.equal(socket.writableEnded, false);
          socket.push(Buffer.from(response).subarray(0, 4));
          socket.push(Buffer.from(response).subarray(4));
          socket.push(null);
        });
        done();
      },
    });
    return socket;
  });
  const raw = output.read()?.toString() ?? "";
  assert.doesNotMatch(raw, /private-diagnostic|pod\.sock/);
  return { requests, replies: raw.trim().split("\n").map((line: string) => JSON.parse(line)) };
}

test("negotiate MCP, list only the fixture tools and relay one compact request per socket", async () => {
  const calls = [
    { name: "read_add", arguments: {} },
    { name: "write_add", arguments: { source: "return a + b;\n" } },
    { name: "test_add", arguments: {} },
  ];
  const { requests, replies } = await exchange(ready + rpc("ping", 1) + rpc("tools/list", 2)
    + calls.map((params, i) => rpc("tools/call", i + 3, { ...params, _meta: { extra: "private-diagnostic" } })).join(""));
  assert.equal(replies[0].result.protocolVersion, "2024-11-05");
  assert.deepEqual(replies[1].result, {});
  assert.deepEqual(replies[2].result.tools.map((t: {name: string}) => t.name), calls.map(c => c.name));
  assert.equal(replies.length, 6);
  assert.deepEqual(requests, calls.map(c => JSON.stringify(c) + "\n"));
  for (const reply of replies.slice(3)) assert.deepEqual(reply.result, { content: [{ type: "text", text: "ok" }] });
});

test("refuse arbitrary socket paths, commands, files, extra arguments and tool notifications", async () => {
  for (const bad of ["/tmp/pod.sock", path + ".old", path.replace("aB12c3", "../etc"), path.replace("aB12c3", "12345")]) {
    await assert.rejects(serve(bad, Readable.from([]), new PassThrough()));
  }
  const invalid = [
    { name: "exec", arguments: { command: "private-diagnostic" } },
    { name: "read_add", arguments: { path: "/etc/passwd" } },
    { name: "write_add", arguments: { source: "x", path: "add.js" } },
    { name: "write_add", arguments: { source: 1 } },
    { name: "write_add", arguments: { source: "x".repeat(2049) } },
    { name: "test_add", arguments: [] }, { name: "test_add", command: "private-diagnostic" },
  ];
  const { requests, replies } = await exchange(init + read + rpc("notifications/initialized")
    + rpc("tools/call", undefined, { name: "read_add" }) + invalid.map((arg, i) => rpc("tools/call", i + 2, arg)).join(""));
  assert.deepEqual(requests, []);
  assert.equal(replies.length, invalid.length + 2);
  for (const reply of replies.slice(1)) assert.ok(reply.error);
});

test("truncated, oversized and malformed frames cannot dispatch or leak diagnostics", async () => {
  for (const data of [read.trimEnd(), "{private-diagnostic}\n", "a".repeat(8193) + "\n"]) {
    const { requests, replies } = await exchange(ready + data);
    assert.deepEqual(requests, []);
    assert.equal(replies[1].error.code, -32700);
  }
  for (const response of ["", '{"text":"private-diagnostic"}', "private-diagnostic\n", '{"error":"private-diagnostic"}\n',
    '{"text":"ok"}\n{"text":"extra"}\n', JSON.stringify({ text: "x".repeat(8192) }) + "\n"]) {
    const { replies } = await exchange(ready + read, response);
    assert.equal(replies[1].error.code, -32603);
  }
});
