import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accepted, verify, type Report } from "./verify.ts";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Iris", "-c", "user.email=iris@example.invalid", ...args], {
    cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "file", GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    },
  });
}

// Only the broker may push. Compare the exact tree to the trusted base before publication.
export function allowed(cwd: string, base: string, sha: string): boolean {
  const changes = git(cwd, "diff", "--no-renames", "--name-only", "-z", base, sha).split("\0").filter(Boolean);
  return changes.every(path => path === "add.js" || path === "README.md")
    && ["add.js", ...changes].every(path =>
      git(cwd, "ls-tree", sha, "--", path).startsWith("100644 blob "));
}

export function runProbe() {
  const root = mkdtempSync(join(tmpdir(), "iris-ci-"));
  const remote = join(root, "task.git");
  const writer = join(root, "writer");
  const workflow = ".gitea/workflows/test.yml";
  try {
    git(root, "init", "--bare", "-b", "main", remote);
    git(root, "init", "-b", "main", writer);
    for (const name of ["add.js", "add.test.js", "package.json"]) {
      copyFileSync(join(import.meta.dirname, "../../fixtures/add", name), join(writer, name));
    }
    mkdirSync(join(writer, ".gitea/workflows"), { recursive: true });
    copyFileSync(join(import.meta.dirname, "../gitea/check.yaml"), join(writer, workflow));

    function commit(message: string): string {
      git(writer, "add", ".");
      git(writer, "commit", "-m", message);
      return git(writer, "rev-parse", "HEAD").trim();
    }
    const base = commit("Broken addition");
    function publish(sha: string) {
      if (!allowed(writer, base, sha)) return false;
      git(writer, "push", remote, `${sha}:refs/heads/main`);
      return true;
    }

    // Clone without shared objects, then discard the entire checkout after this run.
    function run(sha: string, negativeControl = false): Report {
      const cwd = mkdtempSync(join(root, "checkout-"));
      try {
        git(cwd, "clone", "--no-local", "--no-checkout", remote, ".");
        git(cwd, "checkout", "--detach", sha);
        const report = verify(cwd, randomUUID(), negativeControl);
        if (report.sha !== sha) throw new Error("Unexpected checkout");
        return report;
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    if (!publish(base)) throw new Error("Invalid fixture");
    const broken = run(base);
    const source = join(writer, "add.js");
    writeFileSync(source, readFileSync(source, "utf8").replace("a - b", "a + b"));
    const fix = commit("Fix addition");
    if (!publish(fix)) throw new Error("Rejected fixture fix");
    const fixed = run(fix);
    const empty = run(fix, true);

    writeFileSync(join(writer, "README.md"), "No source changes.\n");
    const docs = commit("Documentation only");
    if (!publish(docs)) throw new Error("Rejected documentation change");
    const filtered = !git(writer, "diff", "--name-only", fix, docs, "--", "add.js");
    const skipped: Report = filtered
      ? { sha: docs, runId: randomUUID(), status: "skipped", tests: 0, passed: 0, exit: null, log: [] }
      : run(docs);

    writeFileSync(join(writer, workflow), "name: untrusted\n");
    const blocked = !publish(commit("Try to replace the test workflow"));
    const unchanged = git(remote, "rev-parse", "main").trim() === docs;
    rmSync(writer, { recursive: true, force: true });
    const restored = run(fix);
    return {
      broken, fixed, empty, skipped, restored,
      staleRejected: !accepted({ sha: docs, runId: fixed.runId }, fixed),
      workflowRejected: blocked && unchanged,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const probe = runProbe();
  console.log(JSON.stringify(probe, null, 2));
  if (probe.broken.status !== "failed" || probe.fixed.status !== "passed"
      || probe.empty.status !== "empty" || probe.skipped.status !== "skipped"
      || probe.restored.status !== "passed" || probe.restored.sha !== probe.fixed.sha
      || !probe.staleRejected || !probe.workflowRejected) process.exitCode = 1;
}
