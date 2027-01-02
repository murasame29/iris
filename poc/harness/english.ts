// Only unambiguous whole-document requests opt into the stricter translation check.
// Match the selected file, not an arbitrary filename or a nested section mentioned in prose.
export function wholeEnglish(path: string, instruction: string): boolean {
  if (!/\.(md|txt)$/i.test(path)) return false;
  const name = path.toLowerCase();
  const file = name.split("/").at(-1)!;
  const names = [name, file, ...(file === "readme.md" ? ["readme"] : [])];
  const request = instruction.normalize("NFKC").toLowerCase().replace(/[`"'「」『』]/g, "")
    .trim().replace(/[。.!]+$/, "").replace(/\s+/g, " ");
  const english = request.match(/^(?:please )?(?:translate|rewrite|convert|change) (.+?) (?:from japanese )?(?:in|into|to) english(?:,? please)?$/);
  if (english) {
    const target = english[1].replace(/^(?:(?:all|every) (?:the )?(?:lines?|text) (?:of|in) |all of )?/, "")
      .replace(/^(?:the |this )?(?:entire |whole |full )?/, "");
    return names.includes(target) || ["file", "document", "text", "all lines", "every line", "everything"].includes(target);
  }

  let rest = request.replace(/[\s、,]/g, "");
  const target = [...names, ...names.map(n => "この" + n), "このファイル", "このドキュメント", "この文書", "この文章", "ファイル", "文書"]
    .find(n => rest.startsWith(n));
  if (target) rest = rest.slice(target.length).replace(/^(?:に対して|について|の内容を?|を|は|の)/, "");
  const scope = /^(?:すべての行|全ての行|全行|全文|全体|すべて|全て|全部)(?:を|は)?/;
  if (!target && !scope.test(rest)) return false;
  rest = rest.replace(scope, "");
  return /^(?:英訳|英語化|英語(?:に|へ)(?:翻訳|変換|訳|直)?|英語で書き直)(?:して(?:ほしい|欲しい|ください|下さい)?|する|を?お願いします)?$/.test(rest);
}

const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆ー]/u;
const ellipsis = /…|⋯|\.(?:\s*\.){2}|\b(?:omitted|tbd|todo)\b/i;
const lines = (s: string) => s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
const fence = (s: string) => s.trim().match(/^(`{3,}|~{3,})\s*(.*)$/)?.slice(1).join(" ");

// Japanese anchors point into existing documents. Preserve them verbatim but translate labels and titles.
function parts(line: string) {
  const links: string[] = [];
  function keep(_: string, prefix: string, target: string) {
    links.push(target);
    return prefix;
  }
  const visible = line
    .replace(/(\]\(\s*)(<[^>]+>|(?:[^()\s\\]|\\.|\([^()]*\))+)(?=\s*(?:(?:"[^"]*"|'[^']*')\s*)?\))/g, keep)
    .replace(/^(\s*\[[^\]]+\]:\s*)(<[^>]+>|\S+)/, keep)
    .replace(/(<)(https?:\/\/[^>\s]+)>/g, keep);
  const marker = visible.trimStart().match(/^(?:(?:>\s*)+)?(?:#{1,6}|[-*+]|\d+[.)])(?=\s|$)/)?.[0].replace(/\s/g, "");
  return { visible, marker, links: JSON.stringify(links) };
}

function incomplete(before: string, after: string) {
  if (japanese.test(after) || (ellipsis.test(after) && !ellipsis.test(before))) return true;
  const letters = (s: string) => s.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  const prior = letters(before), now = letters(after);
  if (prior && (!now || (prior >= 24 && now < prior / 3))) return true;
  // A retained product name or diagram identifier alone isn't a translation.
  const words = (s: string) => s.match(/[a-z]+/gi)?.join(" ").toLowerCase();
  return japanese.test(before) && (!words(after) || words(before) === words(after));
}

// Deterministic coverage and structure checks, not a semantic assessment of the translation.
export function remainingEnglish(source: string, candidate: string): number[] {
  const original = lines(source), edited = lines(candidate), missing: number[] = [];
  for (let i = 0; i < Math.max(original.length, edited.length); i++) {
    const a = original[i], b = edited[i];
    if (a === undefined || b === undefined || !a.trim() !== !b.trim()) { missing.push(i + 1); continue; }
    const left = parts(a), right = parts(b);
    const table = /^\s*\|.*\|\s*$/.test(left.visible);
    const before = table ? left.visible.split(/(?<!\\)\|/) : [left.visible];
    const after = table ? right.visible.split(/(?<!\\)\|/) : [right.visible];
    if (fence(a) !== fence(b) || left.marker !== right.marker || left.links !== right.links
        || before.length !== after.length || before.some((v, j) => incomplete(v, after[j]))) missing.push(i + 1);
  }
  return missing;
}
