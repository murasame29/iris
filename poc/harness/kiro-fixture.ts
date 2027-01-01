import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../ci/local.ts";
import { accepted, verify } from "../ci/verify.ts";
import { prepareFixture } from "../fixture/export.ts";

export type Inside = (args: string[], input?: string) => string;
const sha = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const fixed = original.replace("a - b", "a + b");
const diff = ["diff", "--full-index", "--no-ext-diff", "--no-textconv", "HEAD", "--"];
const sessions = new WeakMap<Inside, { bundle: Buffer; stamp: string; edited: boolean }>();

// Only fixed commands enter the Pod. Never run a candidate before validating its bytes,
// the original tests, and the Git metadata (including config, hooks, HEAD and index).
const program = String.raw`
process.on("uncaughtException", () => process.exit(1));
const fs = require("node:fs"), cp = require("node:child_process");
const [root, action, base, original, fixed, expected, patch] = process.argv.slice(1);
const check = ok => { if (!ok) process.exit(1); };
const git = (...args) => cp.execFileSync("git", args, {encoding:"utf8", stdio:["ignore","pipe","ignore"]});
process.chdir(root);
check(process.cwd() === root && ["home", "bin"].every(dir => fs.lstatSync(dir).isDirectory()));
if (action === "prepare") {
  check(fs.readdirSync(".").sort().join() === "bin,home");
  fs.writeFileSync("add.bundle", Buffer.from(fs.readFileSync(0, "ascii"), "base64"), {flag:"wx"});
  try { git("clone", "-q", "add.bundle", "tree"); } finally { fs.unlinkSync("add.bundle"); }
  git("-C", "tree", "remote", "remove", "origin");
}
check(fs.readdirSync(".").sort().join() === "bin,home,tree" && fs.lstatSync("tree").isDirectory());
process.chdir("tree");
check(fs.readdirSync(".").sort().join() === ".git,add.js,add.test.js,package.json");
const hash = require("node:crypto").createHash("sha256");
function inspect(path) {
  const stat = fs.lstatSync(path);
  hash.update(JSON.stringify([path, stat.ino, stat.mode]));
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(path).sort()) inspect(path + "/" + name);
  } else {
    check(stat.isFile() && stat.nlink === 1 && stat.size < 1024 * 1024);
    if (path !== "./add.js") hash.update(fs.readFileSync(path));
  }
}
inspect(".");
const stamp = hash.digest("hex");
check(action === "prepare" || stamp === expected);
const source = fs.readFileSync("add.js", "utf8");
check(source === original || source === fixed);
if (action === "read") process.stdout.write(source);
if (action === "replace") {
  const candidate = fs.readFileSync(0, "utf8");
  check(source === original && candidate === fixed);
  fs.writeFileSync("add.js", candidate);
}
if (action === "prepare" || action === "verify") {
  const before = action === "prepare";
  check(source === (before ? original : fixed));
  check(git("rev-parse", "HEAD").trim() === base && git(...${JSON.stringify(diff)}) === patch);
  const tmp = fs.mkdtempSync(root + "/tap-");
  try {
    const file = tmp + "/result.tap";
    const run = cp.spawnSync(process.execPath, ["--test", "--test-isolation=none", "--test-reporter=tap",
      "--test-reporter-destination=" + file, "add.test.js"], {stdio:"ignore", timeout:10000});
    check(!run.error && run.status === (before ? 1 : 0));
    const counts = fs.readFileSync(file, "utf8").match(/^# (tests|pass|fail) \d+$/gm);
    check(counts?.join() === (before ? "# tests 2,# pass 0,# fail 2" : "# tests 2,# pass 2,# fail 0"));
  } finally { fs.rmSync(tmp, {recursive:true, force:true}); }
  process.stdout.write(stamp);
}
`;

function invoke(inside: Inside, action: "prepare" | "read" | "replace" | "verify", stamp = "", patch = "", input?: string) {
  try {
    return inside(["/usr/bin/env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "GIT_ALLOW_PROTOCOL=file",
      "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_OPTIONAL_LOCKS=0",
      "node", "-e", program, "/work", action, sha, original, fixed, stamp, patch], input);
  } catch {
    throw new Error("Fixture operation rejected: " + action);
  }
}

function session(inside: Inside) {
  const saved = sessions.get(inside);
  if (!saved) throw new Error("Fixture is not initialized");
  return saved;
}

export function prepareWorkspace(inside: Inside) {
  // prepareFixture itself executes the local tests. Check those inputs before exporting.
  const digest = createHash("sha256");
  for (const name of ["add.js", "add.test.js", "package.json"]) {
    const file = new URL("../../fixtures/add/" + name, import.meta.url);
    if (!lstatSync(file).isFile()) throw new Error("Invalid fixture file");
    digest.update(readFileSync(file)).update("\0");
  }
  if (digest.digest("hex") !== "61ea8db876f4aed17c130d1e21425c2d548f4cfd2e0eeb4e573451736eeea1d7") {
    throw new Error("Untrusted fixture inputs");
  }
  const root = mkdtempSync("/tmp/iris-kiro-base-");
  try {
    const path = join(root, "add.bundle");
    if (sessions.has(inside) || prepareFixture(path).sha !== sha) throw new Error("Invalid fixture baseline");
    const bundle = readFileSync(path);
    const stamp = invoke(inside, "prepare", "", "", bundle.toString("base64"));
    if (!/^[a-f0-9]{64}$/.test(stamp)) throw new Error("Invalid fixture stamp");
    sessions.set(inside, { bundle, stamp, edited: false });
    return { sha, failed: 2 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function readSource(inside: Inside): string {
  const source = invoke(inside, "read", session(inside).stamp);
  if (source !== original && source !== fixed) throw new Error("Unknown fixture source");
  return source;
}

export function writeSource(inside: Inside, candidate: string): void {
  const saved = session(inside);
  if (saved.edited) throw new Error("Edit already requested");
  saved.edited = true;
  if (candidate !== fixed) throw Error("Unexpected fixture edit");
  invoke(inside, "replace", saved.stamp, "", candidate);
}

export function replaceOperator(inside: Inside) {
  writeSource(inside, fixed);
}

export function verifyWorkspace(inside: Inside) {
  const { bundle, stamp } = session(inside);
  const root = mkdtempSync("/tmp/iris-kiro-verify-");
  try {
    // Verify the exact bytes read back from the Pod before executing any test on the host.
    const candidate = invoke(inside, "read", stamp);
    if (candidate !== fixed) throw Error("Unexpected fixture edit");
    writeFileSync(join(root, "add.bundle"), bundle);
    git(root, "clone", "-q", "add.bundle", "tree");
    const tree = join(root, "tree");
    writeFileSync(join(tree, "add.js"), candidate);
    const patch = git(tree, ...diff);
    if (!patch || invoke(inside, "verify", stamp, patch) !== stamp
        || !accepted({ sha, runId: "trusted" }, verify(tree, "trusted"))) throw new Error("Verification failed");
    return { sha, passed: 2, patch };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
