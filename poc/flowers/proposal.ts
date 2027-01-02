import { applyEdit, containsCredential } from "../harness/kiro-edit.ts";

const invalid = "Invalid sandbox edit";
const maxEdit = 8 * 1024;

function checked(value: string) {
  if (typeof value !== "string" || !value || value.length > 32 * 1024 || !value.isWellFormed()
      || value.includes("\0") || Buffer.byteLength(value) > 32 * 1024 || containsCredential(value)) throw Error(invalid);
  return Buffer.from(value);
}

// Equal prefixes are adjacent in suffix order, including overlapping matches.
// Avoid rescanning the whole file for every possible window in repetitive input.
function uniqueWindow(bytes: Buffer) {
  const tails = Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + maxEdit)).sort(Buffer.compare);
  const rank = new Uint32Array(bytes.length);
  tails.forEach((tail, i) => { rank[tail.byteOffset - bytes.byteOffset] = i; });
  return (start: number, end: number) => {
    const part = bytes.subarray(start, end);
    const matches = (i: number) => tails[i]?.subarray(0, part.length).equals(part);
    return !matches(rank[start] - 1) && !matches(rank[start] + 1);
  };
}

// Both ends of the single replacement must be UTF-8 code point boundaries.
function compactEdit(source: string, candidate: string) {
  const old = checked(source), next = checked(candidate);
  const delta = next.length - old.length;
  let limit = Math.min(maxEdit, maxEdit - delta);
  if (source === candidate) throw Error(invalid);
  if (limit < Math.max(1, -delta)) return;

  // Prefix and suffix may overlap. A repeated insertion can have several valid positions.
  let prefix = 0, suffix = old.length;
  while (prefix < Math.min(old.length, next.length) && old[prefix] === next[prefix]) prefix++;
  while (suffix > Math.max(0, -delta) && old[suffix - 1] === next[suffix + delta - 1]) suffix--;
  if (suffix - prefix > limit) return;

  const unique = uniqueWindow(old);
  const boundary = (i: number) => i === old.length || (old[i] & 0xc0) !== 0x80;
  let best: { start: number; end: number } | undefined;
  // If a window was not unique, dropping its first character cannot make it unique.
  // Keep the right edge moving forward and look only for shorter valid spans.
  let end = suffix;
  for (let start = Math.max(0, suffix - limit); start <= prefix && start < old.length; start++) {
    if (!boundary(start)) continue;
    end = Math.max(end, start + 1, start - delta);
    while (end <= old.length && end - start <= limit) {
      if (boundary(end) && unique(start, end)) {
        best = { start, end };
        limit = end - start - 1;
        break;
      }
      end++;
    }
    if (limit < Math.max(1, -delta)) break;
  }
  if (!best) return;
  const edit = {
    before: old.toString("utf8", best.start, best.end),
    after: next.toString("utf8", best.start, best.end + delta),
  };
  const encoded = JSON.stringify(edit);
  if (Buffer.byteLength(encoded) > 64 * 1024) return;
  if (containsCredential(edit.before) || containsCredential(edit.after)
      || applyEdit(source, encoded) !== candidate) throw Error(invalid);
  return edit;
}

// The single-replacement model protocol never accepts a whole-file response.
export function singleEdit(source: string, candidate: string): { before: string; after: string } {
  const edit = compactEdit(source, candidate);
  if (!edit) throw Error(invalid);
  return edit;
}

// A validated large change may have no unique 8 KiB replacement window.
export function sandboxEdit(source: string, candidate: string): ReturnType<typeof singleEdit> | { candidate: string } {
  return compactEdit(source, candidate) ?? { candidate };
}
