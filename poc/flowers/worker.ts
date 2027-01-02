import { staticChecks } from "../ci/isolated.ts";
import { credentials } from "../harness/kiro-edit.ts";

// Only fixed program text goes in argv. The manager sends one JSON.stringify record on stdin.
const frame = String.raw`
import { constants, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
function requireValue(ok) { if (!ok) throw Error(); }
const bounded = (s, bytes) => typeof s === "string" && s.isWellFormed() && Buffer.byteLength(s) <= bytes;
async function request(edit = false) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    // An edit may contain two 32 KiB texts, each escaped to six bytes per byte, plus metadata.
    size += chunk.length;
    requireValue(size <= (edit ? 385 : 320) * 1024);
    chunks.push(chunk);
  }
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  const line = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const data = JSON.parse(line);
  const keys = ["nonce", "path", "source"];
  if (edit) keys.push(...(Object.hasOwn(data, "candidate") ? ["candidate"] : ["before", "after"]));
  requireValue(data && typeof data === "object" && !Array.isArray(data)
    && Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key))
    && JSON.stringify(data) === line);
  const { nonce, path, source } = data;
  requireValue(typeof nonce === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(nonce)
    && bounded(path, 240) && /^(?:[a-z0-9_-][a-z0-9._-]*\/)*[a-z0-9_-][a-z0-9._-]*\.(?:md|txt|ts|js)$/i.test(path)
    && bounded(source, 32768));
  return data;
}

// Each sandbox starts with its own empty mounted working directory. Never reuse a directory or link.
function materialize(path, initial) {
  requireValue(readdirSync(".").length === 0);
  let folder = "workspace";
  mkdirSync(folder, { mode: 0o700 });
  for (const component of path.split("/").slice(0, -1)) {
    folder += "/" + component;
    mkdirSync(folder, { mode: 0o700 });
  }
  const file = "workspace/" + path;
  writeFileSync(file, initial, { flag: "wx", mode: 0o600 });
  return file;
}

function readBack(file, expected) {
  const data = readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  requireValue(data.equals(Buffer.from(expected)));
  return data.toString("utf8");
}
`;

export const editWorker = frame + String.raw`
const credentials = [${credentials.join(", ")}];
const safe = (s, bytes) => bounded(s, bytes) && !s.includes("\0") && !credentials.some(pattern => pattern.test(s));
try {
  const data = await request(true);
  const { nonce, path, source: initial, before, after } = data;
  requireValue(initial && safe(initial, 32768));
  const file = materialize(path, initial);
  const source = readBack(file, initial);
  let edited = data.candidate;
  if (!Object.hasOwn(data, "candidate")) {
    requireValue(before && safe(before, 8192) && safe(after, 8192) && before !== after);
    const i = source.indexOf(before);
    requireValue(i >= 0 && i === source.lastIndexOf(before));
    edited = source.slice(0, i) + after + source.slice(i + before.length);
  }
  requireValue(edited && edited !== source && safe(edited, 32768));
  writeFileSync(file, edited, { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
  const text = readBack(file, edited);
  console.log(JSON.stringify({ nonce, text }));
} catch { process.exitCode = 1; }
`;

export const checkWorker = frame + String.raw`
import { stripTypeScriptTypes } from "node:module";
import { createContext, SourceTextModule } from "node:vm";
try {
  const { nonce, path, source: initial } = await request();
  const source = readBack(materialize(path, initial), initial);
  const kind = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  ${staticChecks}
  let tests = 2, passed = Number(clean) + Number(valid);
  if (path === "fixtures/add/add.js") {
    tests += 2;
    // Only these embedded, byte-identical programs may run. Never evaluate the parsed input module.
    const original = "export function add(a, b) {\n  return a - b;\n}\n";
    const fixed = original.replace("a - b", "a + b");
    const pinned = [original, fixed].find(program => program === source);
    if (pinned) {
      const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
      const module = new SourceTextModule(pinned, { context });
      await module.link(() => { throw Error(); });
      await module.evaluate({ timeout: 500 });
      const { add } = module.namespace;
      passed += Number(add(2, 3) === 5) + Number(add(2, -3) === -1);
    }
  }
  console.log(JSON.stringify({ nonce, tests, passed }));
} catch { process.exitCode = 1; }
`;
