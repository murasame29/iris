import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "../identity/github.ts";
import { conversation, podAgent } from "./kiro.ts";
import { gate } from "./kiro-bridge.ts";

const socket = "/tmp/iris-kiro-tools-ABC123/pod.sock";
const corrected = fixture.replace("a - b", "a + b");
const rpc = (name: string, args: object = {}) => JSON.stringify({ name, arguments: args });
const read = rpc("read_add");
const write = rpc("write_add", { source: corrected });
const run = rpc("test_add");

function fake() {
  const events: string[] = [];
  const access = gate({
    read() { events.push("read"); return fixture; },
    write(source) { assert.equal(source, corrected); events.push("write"); },
    test() { events.push("test"); },
  });
  return { access, events };
}

test("the Kiro Pod agent has only three named MCP operations and a private socket", () => {
  const agent = podAgent(socket);
  assert.deepEqual(agent.tools, ["@iris/read_add", "@iris/write_add", "@iris/test_add"]);
  assert.deepEqual(agent.allowedTools, agent.tools);
  assert.deepEqual([agent.resources, agent.hooks, agent.includeMcpJson], [[], {}, false]);
  assert.deepEqual(Object.keys(agent.mcpServers), ["iris"]);
  assert.equal(agent.mcpServers.iris.args[1], socket);
  assert.doesNotMatch(JSON.stringify(agent), /KUBECONFIG|\.local\/share|--trust-all-tools|@builtin|\*/);
  for (const other of ["/var/run/docker.sock", socket + ".bak", socket + "/.."]) assert.throws(() => podAgent(other));
});

test("a single ordered read, exact edit and independently verified test are necessary for success", () => {
  for (const source of [corrected, corrected.trimEnd()]) {
    const { access, events } = fake();
    access.begin();
    assert.equal(access.accept(read), fixture);
    access.accept(rpc("write_add", { source }));
    assert.ok(!access.verified());
    access.accept(run);
    assert.ok(access.verified());
    assert.deepEqual(events, ["read", "write", "test"]);
    assert.throws(() => access.accept(run));
    assert.ok(!access.verified());
  }
});

test("a premature operation, arbitrary content, reordered call, or cancellation invalidates the turn", () => {
  for (const request of [read, run, "{", "null", rpc("shell"), rpc("write_add", { source: corrected, path: ".git/config" }),
    rpc("write_add", { source: corrected + "// extra" }), rpc("write_add", { source: fixture })]) {
    const { access, events } = fake();
    access.begin();
    access.accept(read);
    assert.throws(() => access.accept(request), /Rejected fixture/);
    assert.throws(() => access.accept(write));
    assert.throws(() => access.begin());
    assert.deepEqual(events, ["read"]);
  }
  const { access, events } = fake();
  assert.throws(() => access.accept(read));
  assert.throws(() => access.begin());
  const another = fake();
  another.access.begin();
  another.access.close();
  assert.throws(() => another.access.accept(read));
  assert.deepEqual(events.concat(another.events), []);
});

test("ACP completion and claims of success alone cannot approve a Pod edit", () => {
  const response = (id: number, result: object) => ({ jsonrpc: "2.0", id, result });
  for (const mode of ["wrong", "unchecked", "verified"]) {
    const { access } = fake();
    const sent: object[] = [];
    const turn = conversation("/empty", "once", msg => sent.push(msg), { socket, ...access });
    turn.receive(response(1, { protocolVersion: 1 }));
    const currentModeId = mode === "wrong" ? "default" : "iris-pod";
    const result = turn.receive(response(2, { modes: { currentModeId }, sessionId: "s" }));
    if (mode === "wrong") {
      assert.equal(result, "agent-unconfirmed");
      assert.equal(turn.prompts, 0);
      assert.throws(() => access.accept(read));
      continue;
    }
    assert.equal(turn.prompts, 1);
    assert.equal(sent.length, 3);
    assert.doesNotMatch(JSON.stringify(sent[2]), /return a [+-] b|pod\.sock|kubectl/);
    if (mode === "verified") for (const line of [read, write, run]) access.accept(line);
    assert.equal(turn.receive(response(3, { stopReason: "end_turn" })), mode === "verified" ? "verified" : "failed");
    assert.equal(turn.candidate, undefined);
  }
});

test("cancelling after read closes the write gate before the ACP reply and requires acknowledgement", () => {
  for (const reason of ["cancelled", "end_turn"]) {
    const { access, events } = fake();
    const sent: object[] = [];
    let cancel: (() => void) | undefined;
    const turn = conversation("/empty", "cancel", msg => sent.push(msg), {
      socket, ...access, begin(stop) { access.begin(); cancel = stop; },
    });
    const reply = (id: number, result: object) => turn.receive({ jsonrpc: "2.0", id, result });
    reply(1, { protocolVersion: 1 });
    reply(2, { sessionId: "s", modes: { currentModeId: "iris-pod" } });
    assert.equal(access.accept(read), fixture);
    assert.ok(cancel);
    cancel();
    cancel();
    assert.deepEqual(sent.slice(3), [{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } }]);
    assert.throws(() => access.accept(write));
    assert.equal(reply(3, { stopReason: reason }), reason === "cancelled" ? "cancelled" : "failed");
    assert.deepEqual(events, ["read"]);
    assert.equal(turn.candidate, undefined);
  }
});
