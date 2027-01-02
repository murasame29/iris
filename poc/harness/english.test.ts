import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { remainingEnglish, wholeEnglish } from "./english.ts";

test("whole-document requests name this text file or explicitly request every line", () => {
  for (const request of [
    "README.mdに対して全行英語にして", "全行英語にして", "README.md を全て英訳してください",
    "このファイルを英語に翻訳", "README の全体を英語にしてください。", "すべての行を英訳してほしい", "このREADMEを英語に訳して",
    "translate the entire README.md into English", "Please translate this whole file from Japanese to English.",
    "Translate every line in `README.md` to English!", "Translate this document into English",
  ]) assert.equal(wholeEnglish("README.md", request), true, request);
  assert.ok(wholeEnglish("notes/manual.TXT", "notes/manual.txt を全文英訳してください"));
  assert.ok(wholeEnglish("docs/index.md", "この文書を英語にしてください"));
});

test("scoped, negated, additive, ambiguous and mismatched edits remain ordinary model instructions", () => {
  for (const request of [
    "英語にして", "README.md の見出しだけ英語にして", "README.mdの先頭3行を英訳してください",
    "全行英語にしないで", "全行英語にしてはいけません", "このファイルの英語の文法を確認して",
    "全行英語にして、日本語も残して", "README.md の例以外を全て英訳してください", "全部の表を英語にして",
    "Do not translate the entire README.md into English", "translate the first line of README.md into English",
    "Translate all headings into English", "Translate this file into English except the examples",
    "Explain how to translate README.md into English", "translate another.md into English", "translate to English",
  ]) assert.equal(wholeEnglish("README.md", request), false, request);
  for (const path of ["main.ts", "README.md.js", "sample.json"]) assert.ok(!wholeEnglish(path, "全行英語にして"));
});

const source = [
  "# 使い方", "", "- [詳細](guide.md#日本語の見出し) を参照。", "1. 始める", "```mermaid",
  '  Client["利用者"] --> DB["データベース"]', "  %% 保存処理", "```", "データを保存します。",
];
const translated = [
  "# Usage", "", "- See [details](guide.md#日本語の見出し).", "1. Start", "```mermaid",
  '  Client["User"] --> DB["Database"]', "  %% Save operation", "```", "Save the data.",
];

test("translate display text and fenced comments while preserving Japanese link anchors and line numbers", () => {
  const original = source.join("\n");
  assert.deepEqual(remainingEnglish(original, translated.join("\r\n") + "\r\n"), []);
  assert.deepEqual(remainingEnglish(original, original), [1, 3, 4, 6, 7, 9]);
  for (const [i, replacement] of [
    [0, "## Usage"], [0, "#"], [2, "See [details](guide.md#日本語の見出し)."],
    [2, "- See [details](guide.md#translated)."], [2, "- See [詳細](guide.md#日本語の見出し)."],
    [3, "2. Start"], [4, "```sh"], [5, 'Client[""] --> DB[""]'], [6, "  %% ..."], [7, "~~~"],
    [8, ""], [8, "…"], [8, "[omitted]"], [8, "Save this..."],
  ] as const) {
    assert.deepEqual(remainingEnglish(original, translated.with(i, replacement).join("\n")), [i + 1], replacement);
  }
  assert.deepEqual(remainingEnglish(original, translated.slice(0, -1).join("\n")), [9]);
  assert.deepEqual(remainingEnglish(original, [...translated, "Extra"].join("\n")), [10]);
  assert.deepEqual(remainingEnglish("| 名前 | 使い方 |", "| Name | Usage |"), []);
  assert.deepEqual(remainingEnglish("| 名前 | 使い方 |", "| Name | |"), [1]);
});

test("a partial three-line edit of the repository README still has outstanding work", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const original = readme.trimEnd().split(/\r?\n/);
  // Keep exercising the partial translation case even after the README itself has been translated.
  const headings = original.flatMap((s, i) => /^## /.test(s) ? [i] : []).slice(0, 4);
  assert.equal(headings.length, 4);
  for (const i of headings) if (!remainingEnglish(original[i], original[i]).length) original[i] += " 翻訳対象";
  const partial = [...original];
  for (const i of headings.slice(0, 3)) partial[i] = "## English section";
  const remaining = remainingEnglish(original.join("\n"), partial.join("\n"));
  for (const i of headings.slice(0, 3)) assert.ok(!remaining.includes(i + 1));
  assert.ok(remaining.includes(headings[3] + 1));
  assert.deepEqual(remainingEnglish("処理の実行前に現在のリポジトリと本人の権限を再確認してください。", "Iris."), [1]);
});
