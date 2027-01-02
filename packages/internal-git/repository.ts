import { isUtf8 } from "node:buffer";
import childProcess, { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transport } from "./submission.ts";

type Repository = { id: number; name: string; branch: string; sha: string; ownerId?: string; canPush?: boolean };
type Branch = Parameters<Transport["createBranch"]>[0];
type Publish = (request: Branch, credential: string, signal: AbortSignal) => Promise<"created" | "exists">;
const publishers = new WeakMap<object, Publish>();
const branchRef = "refs/heads/iris";
const maxFile = 32 * 1024;
const maxBatch = 8 * 1024 * 1024;
const revision = /^[0-9a-f]{40}$/;
const limits = ["--fsize=33554432", "--as=1073741824", "--core=0", "--", "/usr/bin/git"];
const gitOptions = ["--git-dir=.", "--no-pager", "--no-replace-objects", "--literal-pathspecs",
  "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null", "-c", "credential.helper=",
  "-c", "http.followRedirects=false", "-c", "fetch.fsckObjects=true", "-c", "fetch.unpackLimit=1",
  "-c", "pack.threads=1", "-c", "user.name=Iris", "-c", "user.email=iris@example.invalid"];

function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid repository or edit");
}

export function eligible(path: string) {
  return path.length <= 240 && /^(?:[a-z0-9_-][a-z0-9._-]*\/)*[a-z0-9_-][a-z0-9._-]*\.(?:md|txt|ts|js)$/i.test(path)
    && !/(?:^|[./_-])(?:lock|lockfile|vendor|vendored|dist|build|out|coverage|generated|min|node_modules|target)(?:$|[./_-])/i.test(path)
    && !/(?:secret|credential|password|passwd|private|token|api[._-]?key|id_rsa|id_ed25519|\.pem\b|(?:^|[./_-])(?:env|keys?|auth|certs?)[./_-])/i.test(path);
}

function environment(root: string, protocol = "") {
  return { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, LC_ALL: "C", GIT_ALLOW_PROTOCOL: protocol,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", GIT_NO_LAZY_FETCH: "1" };
}

// Git starts a remote helper and an indexer. Stop the entire private process group before cleanup.
async function fetchBranch(root: string, name: string, branch: string, signal: AbortSignal) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  check(!stop.aborted);
  await new Promise<void>((resolve, reject) => {
    const child = childProcess.spawn("/usr/bin/prlimit", [...limits, ...gitOptions, "fetch",
      "--quiet", "--no-tags", "--depth=1", "--no-recurse-submodules", "--no-auto-maintenance",
      "--no-write-fetch-head", "https://github.com/" + name + ".git", "refs/heads/" + branch + ":" + branchRef],
    { cwd: root, detached: true, stdio: "ignore", env: environment(root, "https") });
    const kill = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    stop.addEventListener("abort", kill, { once: true });
    child.once("error", reject);
    child.once("close", code => {
      stop.removeEventListener("abort", kill);
      if (code === 0 && !stop.aborted) resolve();
      else reject(Error("Fetch failed"));
    });
  });
}

// Kept out of the workspace interface and the resident RPC. Only the manager supplies credentials.
export async function publishBranch(workspace: Awaited<ReturnType<typeof openRepository>>,
  request: Branch, credential: string, signal: AbortSignal): Promise<"created" | "exists"> {
  try {
    const publish = publishers.get(workspace);
    check(publish && typeof credential === "string" && /^gho_[a-zA-Z0-9]{36}$/.test(credential) && !signal.aborted);
    return await publish(request, credential, signal);
  } catch { throw Error("Branch publication not confirmed"); }
}

async function push(root: string, name: string, target: string, sha: string, credential: string, signal: AbortSignal) {
  const ref = "refs/heads/" + target, src = sha + ":" + ref;
  const url = "https://github.com/" + name + ".git";
  const until = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const { stdout, code } = await new Promise<{ stdout: string; code: number | null }>((resolve, reject) => {
    until.throwIfAborted();
    // Empty lease = expected old OID zero. Even a fast-forward must fail if the ref exists.
    const child = childProcess.spawn("/usr/bin/prlimit", [...limits, ...gitOptions, "push", "--porcelain",
      "--no-verify", "--no-follow-tags", "--no-recurse-submodules", "--force-with-lease=" + ref + ":", url, src],
    { cwd: root, detached: true, stdio: ["ignore", "pipe", "ignore"], env: {
      ...environment(root, "https"), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http." + url + ".extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + credential).toString("base64"),
    } });
    let stdout = "", failed = false;
    const stop = () => {
      failed = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    };
    until.addEventListener("abort", stop, { once: true });
    child.once("error", stop);
    child.stdout.once("error", stop);
    child.stdout.on("data", (chunk: Buffer) => {
      if (failed) return;
      if (stdout.length + chunk.length > 4096) stop();
      else stdout += chunk.toString("latin1");
    });
    child.once("close", code => {
      until.removeEventListener("abort", stop);
      if (failed || until.aborted) reject(Error());
      else resolve({ stdout, code });
    });
  });
  const [destination, status, done, end, ...extra] = stdout.split("\n");
  check(!until.aborted && destination === "To " + url && done === "Done" && end === "" && !extra.length);
  if (code === 0 && status === "*\t" + src + "\t[new branch]") return "created" as const;
  check((code === 0 && status === "=\t" + src + "\t[up to date]") ||
    (code === 1 && status === "!\t" + src + "\t[rejected] (stale info)"));
  return "exists" as const;
}

export async function openRepository({ id, name, branch, sha: baseSha, ownerId, canPush }: Repository, signal: AbortSignal) {
  check(!signal.aborted && Number.isSafeInteger(id) && id > 0
    && typeof name === "string" && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_][a-z0-9._-]{0,99}$/i.test(name)
    && !name.includes("..") && !/\.git$/i.test(name)
    && typeof branch === "string" && /^[a-z0-9_][a-z0-9._/-]{0,159}$/i.test(branch)
    && typeof baseSha === "string" && revision.test(baseSha) && !/^0+$/.test(baseSha));
  const root = mkdtempSync(join(tmpdir(), "iris-public-"));
  let closed = false;
  let publishing: AbortController | undefined;
  function close() {
    if (closed) return;
    publishing?.abort();
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
    closed = true;
  }

  function git(args: string[], input?: string | Buffer, maxBuffer = 256 * 1024) {
    check(!closed);
    // Use a private descriptor rather than command arguments for file contents.
    const stdin = join(root, "input");
    let fd: number | undefined;
    try {
      if (input !== undefined) {
        writeFileSync(stdin, input, { mode: 0o600, flag: "wx" });
        fd = openSync(stdin, "r");
      }
      return execFileSync("/usr/bin/prlimit", [...limits, ...gitOptions, ...args], {
        cwd: root, env: environment(root), timeout: 5000, killSignal: "SIGKILL",
        stdio: [fd ?? "ignore", "pipe", "ignore"], maxBuffer,
      });
    } catch {
      throw Error("Internal Git operation failed");
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        rmSync(stdin);
      }
    }
  }
  function oid(args: string[], input?: string) {
    const value = git(args, input).toString().trim();
    check(revision.test(value));
    return value;
  }

  try {
    git(["init", "--bare", "--object-format=sha1", "--template=", "-b", "iris"]);
    git(["check-ref-format", "refs/heads/" + branch]);
    const config = readFileSync(join(root, "config"));
    await fetchBranch(root, name, branch, signal);
    let head = baseSha;
    let edited: string | undefined;
    function verify(expected: string) {
      check(!closed && expected === head && lstatSync(root).isDirectory()
        && readFileSync(join(root, "config")).equals(config)
        && readFileSync(join(root, "HEAD"), "utf8") === "ref: " + branchRef + "\n"
        && lstatSync(join(root, branchRef)).isFile() && readFileSync(join(root, branchRef), "utf8") === head + "\n"
        && !existsSync(join(root, "objects/info/alternates")) && !existsSync(join(root, "info/attributes"))
        && oid(["rev-parse", "--verify", "HEAD^{commit}"]) === head);
    }
    verify(baseSha);
    const listing = git(["ls-tree", "-rlz", "--full-tree", baseSha], undefined, 2 * 1024 * 1024);
    const entries = listing.toString().split("\0");
    check(entries.length <= 8193);
    const candidates = [];
    let total = 0;
    for (const entry of entries) {
      const match = /^100644 blob ([a-f0-9]{40}) +([0-9]+)\t(.+)$/.exec(entry);
      if (!match) continue;
      const [, sha, bytes, path] = match;
      const size = Number(bytes);
      if (size > maxFile || !eligible(path)) continue;
      total += size + 64;
      check(total <= maxBatch);
      candidates.push({ sha, path, size });
    }
    check(candidates.length > 0);
    // Read only bounded regular blobs, in a single process. Never treat blob data as a pathname.
    const batch = git(["cat-file", "--batch"], candidates.map(item => item.sha + "\n").join(""), maxBatch);
    const files = new Map<string, { base: string; current: string }>();
    let offset = 0;
    for (const { sha, path, size } of candidates) {
      const header = sha + " blob " + size + "\n";
      check(batch.toString("ascii", offset, offset + header.length) === header);
      offset += header.length;
      const data = batch.subarray(offset, offset + size);
      offset += size;
      check(batch[offset++] === 10 && !files.has(path));
      if (isUtf8(data) && !data.includes(0)) files.set(path, { base: sha, current: sha });
    }
    check(!signal.aborted && batch.length === offset && files.size > 0);

    function read(path: string) {
      const file = files.get(path);
      check(file);
      verify(head);
      const data = git(["cat-file", "blob", file.current], undefined, maxFile);
      check(isUtf8(data) && !data.includes(0) && oid(["hash-object", "--no-filters", "--stdin"], data.toString()) === file.current);
      return data.toString();
    }

    function diff(path: string, sha: string, blob: string) {
      const from = files.get(path)!.base;
      const args = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", baseSha, sha, "--"];
      const raw = git(["diff-tree", "-r", "--no-commit-id", "--no-abbrev", "-z", ...args]);
      check(raw.toString() === ":100644 100644 " + from + " " + blob + " M\0" + path + "\0");
      const patch = git(["diff", "--text", "--full-index", ...args]).toString();
      check(patch.startsWith("diff --git a/" + path + " b/" + path + "\nindex " + from + ".." + blob + " 100644\n"
        + "--- a/" + path + "\n+++ b/" + path + "\n@@ ") && patch.endsWith("\n"));
      return patch;
    }

    function commit(expectedHead: string, path: string, candidate: string) {
      const file = files.get(path);
      check(!publishing && file && (!edited || edited === path) && typeof candidate === "string"
        && candidate.length <= maxFile && Buffer.byteLength(candidate) <= maxFile
        && candidate.isWellFormed() && !candidate.includes("\0"));
      verify(expectedHead);
      const blob = oid(["hash-object", "-w", "--no-filters", "--stdin"], candidate);
      check(blob !== file.current && blob !== file.base);
      // Populate a disposable index from the real parent. No checkout, clean or smudge step.
      let tree;
      try {
        git(["read-tree", head]);
        git(["update-index", "--cacheinfo", "100644," + blob + "," + path]);
        tree = oid(["write-tree"]);
      } finally {
        rmSync(join(root, "index"), { force: true });
      }
      const next = oid(["commit-tree", tree, "-p", head, "-m", "Edit one file"]);
      check(oid(["rev-parse", "--verify", next + "^"]) === head);
      diff(path, next, blob);
      git(["update-ref", "--no-deref", branchRef, next, head]);
      head = next;
      edited = path;
      file.current = blob;
      return head;
    }

    function review(headSha: string) {
      check(edited && headSha !== baseSha);
      verify(headSha);
      git(["fsck", "--no-dangling", "--no-progress"]);
      const patch = diff(edited, headSha, files.get(edited)!.current);
      verify(headSha);
      return { baseSha, headSha, patch };
    }

    const workspace = { files: [...files.keys()], read, commit, review, close };
    publishers.set(workspace, async (request, credential, signal) => {
      const { actorId, repoId, repo, base, baseSha: start, head: target, headSha, onlyIfAbsent } = request;
      check(!closed && !publishing && Object.keys(request).length === 8
        && onlyIfAbsent === true && repoId === id && repo === name && base === branch
        && start === baseSha && headSha === head && typeof target === "string" && target !== branch
        && /^iris\/[a-f0-9]{64}$/.test(target) && typeof ownerId === "string" && /^[1-9][0-9]{0,15}$/.test(ownerId)
        && actorId === ownerId && canPush === true);
      review(headSha);
      publishing = new AbortController();
      try {
        return await push(root, name, target, headSha, credential, AbortSignal.any([signal, publishing.signal]));
      } finally { publishing = undefined; }
    });
    return workspace;
  } catch {
    close();
    throw Error("Public repository unavailable");
  }
}
