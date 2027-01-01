import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { agent, conversation } from "./kiro.ts";

const response = (id: number, result: object) => ({ jsonrpc: "2.0", id, result });
const session = { sessionId: "sess-1", modes: { currentModeId: "iris-add" } };
const completed = response(3, { stopReason: "end_turn" });
const fixed = "export function add(a, b) {\n  return a + b;\n}\n";
function update(text: string, sessionId = "sess-1") {
  return { jsonrpc: "2.0", method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } };
}
function start(mode: "once" | "check" | "cancel" = "once") {
  const sent: object[] = [];
  const turn = conversation("/scratch", mode, msg => sent.push(msg));
  assert.equal(turn.receive(response(1, { protocolVersion: 1 })), undefined);
  assert.deepEqual(sent, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/scratch", mcpServers: [] } },
  ]);
  return { sent, turn };
}

test("missing or extra flags never reach the CLI", () => {
  for (const flags of [[], ["--included-credits-only", "extra"]]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "kiro.ts"), ...flags],
      { env: { HOME: "/nonexistent" }, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
  }
});

test("agent check sends no prompts, including on a mode mismatch", () => {
  assert.deepEqual([agent.tools, agent.allowedTools, agent.resources, agent.hooks, agent.mcpServers, agent.includeMcpJson],
    [[], [], [], {}, {}, false]);
  const check = start("check").turn;
  assert.equal(check.receive(response(2, session)), "ready");
  assert.equal(check.prompts, 0);
  const wrong = start().turn;
  assert.equal(wrong.receive(response(2, { ...session, modes: { currentModeId: "default" } })), "agent-unconfirmed");
  assert.equal(wrong.prompts, 0);
});

test("exact streamed answer matches without any execution or additional prompt", () => {
  const { sent, turn } = start();
  assert.equal(turn.receive(response(2, session)), undefined);
  assert.match(JSON.stringify(sent[2]), /session\/prompt.*Two addition tests failed.*return a - b/);
  turn.receive(update(fixed.slice(0, 10)));
  turn.receive(update(fixed.slice(10)));
  assert.equal(turn.candidate, undefined);
  assert.equal(turn.receive(completed), "matched");
  assert.equal(turn.candidate, fixed);
  assert.equal(turn.receive(response(2, session)), "matched");
  assert.equal(turn.prompts, 1);
  assert.equal(sent.length, 3);
});

test("other sessions, altered text, repeated new-session replies and errors cannot match or retry", () => {
  for (const event of [update("dummy-secret"), update(fixed, "sess-2"), response(2, session),
    { jsonrpc: "2.0", id: 3, error: { message: "dummy-secret" } },
    { jsonrpc: "2.0", method: "_kiro.dev/mcp/server_initialized" },
    { jsonrpc: "2.0", id: 4, method: "fs/read_text_file" }]) {
    const { turn, sent } = start();
    turn.receive(response(2, session));
    turn.receive(event);
    assert.ok(["failed", "denied", "mismatch", "protocol-error"].includes(turn.receive(completed)!));
    assert.equal(turn.prompts, 1);
    assert.equal(turn.candidate, undefined);
    assert.ok(!JSON.stringify(sent).includes("dummy-secret"));
  }
});

test("a permission request cancels the turn without granting or exposing any tool input", () => {
  const { sent, turn } = start();
  turn.receive(response(2, session));
  const status = turn.receive({ jsonrpc: "2.0", id: 9, method: "session/request_permission",
    params: { sessionId: "sess-1", toolCall: { toolCallId: "call-1", rawInput: "dummy-secret" },
      options: [{ kind: "allow_once", name: "Allow", optionId: "yes" }] } });
  assert.equal(status, "denied");
  assert.deepEqual(sent.slice(3), [
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-1" } },
    response(9, { outcome: { outcome: "cancelled" } }),
  ]);
});

test("the cancel probe requests cancellation once and requires an explicit stop acknowledgement", () => {
  for (const stopReason of ["cancelled", "end_turn", "refusal"]) {
    const { sent, turn } = start("cancel");
    turn.cancel();
    assert.equal(sent.length, 2);
    turn.receive(response(2, session));
    turn.receive(update(fixed));
    turn.cancel();
    turn.cancel();
    assert.deepEqual(sent.slice(3), [
      { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-1" } },
    ]);
    turn.receive(update("late content"));
    assert.equal(turn.receive(response(3, { stopReason })), stopReason === "cancelled" ? "cancelled" : "failed");
    assert.equal(turn.candidate, undefined);
    assert.equal(turn.prompts, 1);
  }
});

test("an unsolicited cancel or a completed prompt cannot satisfy the cancellation test", () => {
  const { turn, sent } = start("cancel");
  turn.receive(response(2, session));
  assert.equal(turn.receive(response(3, { stopReason: "cancelled" })), "failed");
  turn.cancel();
  assert.equal(sent.length, 3);
});

test("external cancellation of an ordinary turn rejects late answers", () => {
  const { turn, sent } = start("once");
  turn.receive(response(2, session));
  turn.cancel();
  turn.receive(update(fixed));
  assert.equal(turn.receive(completed), "failed");
  assert.equal(turn.candidate, undefined);
  assert.deepEqual(sent.slice(3), [{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-1" } }]);
});
