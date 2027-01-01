import assert from "node:assert/strict";
import { test } from "node:test";
import { denyPending } from "./permission.ts";

const sessionId = "sess_1";
const reject = { optionId: "deny", name: "Reject", kind: "reject_once" };
const allow = { optionId: "approve", name: "Reject", kind: "allow_once" };
const request = (id: number | string, options = [allow, reject]) => ({
  jsonrpc: "2.0", id, method: "session/request_permission",
  params: { sessionId, toolCall: { toolCallId: "call_1", rawInput: "dummy-secret" }, options },
});
const cancelled = (id: number | string) => ({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
const cancel = { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } };

test("select only reject_once by kind and omit private payloads", () => {
  const replies = denyPending(sessionId, [request(5, [
    allow, { optionId: "remember", name: "dummy-secret", kind: "reject_always" }, reject,
  ])]);
  assert.deepEqual(replies, [{ jsonrpc: "2.0", id: 5, result: { outcome: { outcome: "selected", optionId: "deny" } } }]);
  assert.ok(!JSON.stringify(replies).includes("dummy-secret"));
});

test("missing one-time rejection cancels the turn and every pending request", () => {
  for (const options of [[], [allow], [{ ...allow, kind: "allow_always" }], [{ ...reject, kind: "reject_always" }]]) {
    assert.deepEqual(denyPending(sessionId, [request(0), request("r2", options)]),
      [cancel, cancelled(0), cancelled("r2")]);
  }
});

test("explicit cancellation sends a notification without an id, even when nothing is pending", () => {
  assert.deepEqual(denyPending(sessionId, [], true), [cancel]);
  assert.deepEqual(denyPending(sessionId, [request(1), request("1")], true), [cancel, cancelled(1), cancelled("1")]);
});

test("malformed, ambiguous and cross-session requests fail without reflecting inputs", () => {
  const one = request(1);
  for (const batch of [
    [null], [one, one], [{ ...one, id: null }], [{ ...one, id: 1.5 }], [request("bad\ndummy-secret")],
    [{ ...one, method: "session/prompt" }], [{ ...one, params: { ...one.params, sessionId: "sess_2" } }],
    [request(1, [allow, { ...reject, optionId: allow.optionId }])],
    [request(1, [{ ...reject, optionId: "dummy-secret\n" }])],
  ]) assert.throws(() => denyPending(sessionId, batch), { message: "Invalid ACP permission request" });
});
