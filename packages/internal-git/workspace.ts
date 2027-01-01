import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const baseSha = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";
const branch = "refs/heads/main";
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const fixed = original.replace("a - b", "a + b");
const wrong = original.replace("a - b", "a * b");

function check(condition: boolean) {
  if (!condition) throw new Error("Invalid fixture workspace or revision");
}

export function createWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "iris-internal-"));
  let closed = false;
  function close() {
    if (closed) return;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    closed = true;
  }

  // The broker creates every object directly. No checkout, index, target code or user Git settings.
  function git(args: string[], input?: string | Buffer) {
    check(!closed);
    const path = join(root, "stdin");
    let fd: number | undefined;
    try {
      // A private, short-lived file descriptor also works where synchronous stdin pipes are unavailable.
      if (input !== undefined) {
        writeFileSync(path, input, { flag: "wx", mode: 0o600 });
        fd = openSync(path, "r");
      }
      return execFileSync("git", ["--no-pager", "--git-dir=.", "--no-replace-objects",
        "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null",
        "-c", "user.name=Iris", "-c", "user.email=iris@example.invalid", ...args], {
        cwd: root, encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024, stdio: [fd ?? "ignore", "pipe", "ignore"],
        env: {
          PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
        },
      });
    } catch {
      throw new Error("Internal Git operation failed");
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        rmSync(path);
      }
    }
  }

  try {
    git(["init", "--bare", "--object-format=sha1", "--template=", "-b", "main"]);
    const config = readFileSync(join(root, "config"));
    const blob = (data: string | Buffer) => git(["hash-object", "-w", "--no-filters", "--stdin"], data).trim();
    const [source, test, pkg] = ["add.js", "add.test.js", "package.json"].map(name => {
      const file = new URL("../../fixtures/add/" + name, import.meta.url);
      const stat = lstatSync(file);
      check(stat.isFile() && stat.size <= 4096);
      return blob(readFileSync(file));
    });
    const listing = (js: string) => "100644 blob " + js + "\tadd.js\n100644 blob " + test
      + "\tadd.test.js\n100644 blob " + pkg + "\tpackage.json\n";
    const tree = (js: string) => git(["mktree"], listing(js)).trim();
    const base = git(["commit-tree", tree(source), "-m", "Broken addition"]).trim();
    check(base === baseSha);
    git(["update-ref", branch, base, "0".repeat(40)]);
    let head = base, current = source;

    function isCurrent() {
      try {
        return lstatSync(root).isDirectory() && readFileSync(join(root, "config")).equals(config)
          && readFileSync(join(root, "HEAD"), "utf8") === "ref: " + branch + "\n"
          && lstatSync(join(root, branch)).isFile() && readFileSync(join(root, branch), "utf8") === head + "\n"
          && !existsSync(join(root, "objects/info/alternates")) && !existsSync(join(root, "info/attributes"))
          && git(["rev-parse", "--verify", branch]).trim() === head;
      } catch {
        return false;
      }
    }

    function verify(expected: string) {
      check(!closed && expected === head && isCurrent());
      git(["fsck", "--strict", "--no-dangling", "--no-progress"]);
      check(git(["ls-tree", head]) === listing(current));
    }

    function commit(expectedHead: string, candidate: string) {
      check(candidate === fixed || candidate === wrong);
      verify(expectedHead);
      const js = blob(candidate);
      check(js !== current);
      const next = git(["commit-tree", tree(js), "-p", head, "-m", "Edit addition"]).trim();
      git(["update-ref", "--no-deref", branch, next, head]);
      head = next;
      current = js;
      return head;
    }

    function review(headSha: string) {
      check(headSha !== baseSha);
      verify(headSha);
      const patch = git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--full-index",
        "--no-color", baseSha, head, "--"]);
      check(patch.startsWith("diff --git a/add.js b/add.js\nindex " + source + ".." + current + " 100644\n"));
      check(isCurrent());
      return { baseSha, headSha, patch };
    }

    return { baseSha, commit, review, close };
  } catch {
    close();
    throw new Error("Cannot create fixture workspace");
  }
}
