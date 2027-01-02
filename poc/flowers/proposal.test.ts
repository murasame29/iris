import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEdit } from "../harness/kiro-edit.ts";
import { sandboxEdit, singleEdit } from "./proposal.ts";

function roundTrip(source: string, candidate: string) {
  const edit = singleEdit(source, candidate);
  assert.deepEqual(sandboxEdit(source, candidate), edit);
  assert.deepEqual(Object.keys(edit).sort(), ["after", "before"]);
  assert.ok(edit.before && edit.before.isWellFormed() && edit.after.isWellFormed());
  assert.ok(Buffer.byteLength(edit.before) <= 8192 && Buffer.byteLength(edit.after) <= 8192);
  assert.equal(source.indexOf(edit.before), source.lastIndexOf(edit.before));
  assert.equal(applyEdit(source, JSON.stringify(edit)), candidate);
  return edit;
}

test("only the unique changed span is sent, preserving literal text and Unicode boundaries", () => {
  assert.deepEqual(roundTrip("return a - b;\r\n", "return a + b;\r\n"), { before: "-", after: "+" });
  assert.deepEqual(roundTrip("顔😀です", "顔😃です"), { before: "😀", after: "😃" });
  assert.deepEqual(roundTrip("a😀b", "a🨀b"), { before: "😀", after: "🨀" });
  roundTrip("漢字\r\n", "漢字\n");
  roundTrip("a\u0301", "á");
  roundTrip("一二三", "一$&\n\"三");
});

test("insertions, deletions and overlapping repetitions use unique surrounding context", () => {
  assert.deepEqual(roundTrip("abc", "Xabc"), { before: "a", after: "Xa" });
  assert.deepEqual(roundTrip("abc", "abcX"), { before: "c", after: "cX" });
  assert.deepEqual(roundTrip("abc", "ac"), { before: "b", after: "" });
  assert.deepEqual(roundTrip("aaaa", "aaXa"), { before: "aaaa", after: "aaXa" });
  roundTrip("foo foo foo", "foo fox foo");
  roundTrip("😀😀", "😀😁😀");
  const repeated = "a".repeat(31_000);
  for (const [a, b] of [["!" + repeated, "!a" + repeated], [repeated + "!", repeated + "a!"]]) {
    assert.equal(roundTrip(a, b).before, "!");
    roundTrip(b, a);
  }
});

test("the full texts and both sides of the edit must fit their UTF-8 byte limits", () => {
  const part = "😀".repeat(2048);
  roundTrip(part, "x".repeat(8192));
  roundTrip("a".repeat(32767) + "!", "a".repeat(32767) + "?");
  roundTrip("a", "a" + "b".repeat(8191));
  for (const [a, b] of [
    [part + "a", "x"], ["x", part + "a"], ["a", "a" + part],
    ["😀".repeat(8192) + "x", "x"], ["x", "あ".repeat(11000)],
    ["a".repeat(8193), "a".repeat(8192)], ["a".repeat(8193), "a".repeat(8194)],
    ["x" + part + "y", "z" + part + "w"],
    ["\x01".repeat(8192), "\x02".repeat(8192)],
  ]) assert.throws(() => singleEdit(a, b));
});

test("empty, malformed, unchanged and credential-bearing texts are rejected without disclosure", () => {
  assert.throws(() => singleEdit("same", "same"));
  for (const text of ["", "x\0", "\ud800", "x\udfff", "ghp_" + "Z".repeat(36), "Bearer " + "W".repeat(32)]) {
    for (const [a, b] of [[text, "ok"], ["ok", text]]) {
      assert.throws(() => singleEdit(a, b), { message: "Invalid sandbox edit" });
    }
  }
});

test("large changes use a bounded whole candidate without relaxing the single-edit protocol", () => {
  const readme = Array.from({ length: 350 }, (_, i) => `- Task ${i}: review the old implementation.\n`).join("");
  const updated = readme.replaceAll("old", "new");
  for (const [source, candidate] of [
    [readme, updated], ["あ", "😀".repeat(8192)], ["a".repeat(32768), "a".repeat(32767)],
    ["\x01".repeat(8192), "\x02".repeat(8192)],
  ]) {
    assert.throws(() => singleEdit(source, candidate));
    assert.deepEqual(sandboxEdit(source, candidate), { candidate });
  }
  assert.throws(() => sandboxEdit(readme, readme));
  for (const invalid of ["", "x\0", "\ud800", "x\udfff", "あ".repeat(10923),
    "ghp_" + "W".repeat(36), "Bearer " + "A".repeat(32)]) {
    for (const [a, b] of [[invalid, readme], [readme, invalid]]) {
      assert.throws(() => sandboxEdit(a, b), { message: "Invalid sandbox edit" });
    }
  }
});
