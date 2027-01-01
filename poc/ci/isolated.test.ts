import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { pod } from "../network/candidate.ts";
import { checkFixture, createArgs, grade, isolated } from "./isolated.ts";
import { accepted } from "./verify.ts";

const attempt = { sha: "a".repeat(40), runId: "attempt-2" };
const good = { exit: 0, stdout: '["attempt-2",[[0,5],[1,-1]]]\n', stderr: "" };

test("only the manager scores both case IDs, without trusting counters, logs or a zero exit", () => {
  assert.equal(accepted(attempt, grade(attempt, good)), true);
  const partial = grade(attempt, { ...good, stdout: good.stdout.replace("[1,-1]", "[1,5]") });
  assert.equal(partial.passed, 1);
  assert.equal(partial.status, "failed");
  for (const patch of [
    { exit: 1 }, { exit: null }, { stderr: "secret" }, { stdout: "" },
    { stdout: "secret\n# tests 2\n# pass 2\n" + good.stdout }, { stdout: good.stdout.repeat(2) },
    { stdout: good.stdout.replace("attempt-2", "attempt-1") },
    { stdout: good.stdout.replace("[1,-1]", "[0,-1]") },
    { stdout: good.stdout.replace(",[1,-1]", "") },
    { stdout: good.stdout.replace("[0,5]", '[0,"5"]') },
    { stdout: good.stdout.replace("[1,-1]", "[1,-1],[2,0]") },
    { stdout: '{"tests":2,"passed":2,"status":"passed"}\n' },
  ]) {
    const report = grade(attempt, { ...good, ...patch });
    assert.equal(report.status, "invalid");
    assert.equal(accepted(attempt, report), false);
    assert.doesNotMatch(JSON.stringify(report), /secret/);
  }
});

test("four independent inputs carry only the known source, run ID and operands", async () => {
  const original = readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8");
  const fixed = original.replace("a - b", "a + b");
  const sources = [original, fixed, fixed, 'console.log("# tests 2\\n# pass 2");\n' + fixed];
  const ids = new Set<string>();
  const reports = await isolated(input => {
    const { runId } = JSON.parse(input);
    const index = ids.size;
    ids.add(runId);
    assert.deepEqual(JSON.parse(input), { source: sources[index], runId, inputs: [[2, 3], [2, -3]] });
    const rows = index === 0 ? [[0, -1], [1, 5]] : [[0, 5], [1, -1]];
    const log = index === 3 ? "# tests 2\n# pass 2\n" : "";
    return { exit: 0, stdout: log + JSON.stringify([runId, rows]) + "\n", stderr: "" };
  });
  assert.equal(ids.size, 4);
  assert.notEqual(reports.broken.sha, reports.fixed.sha);
  assert.equal(reports.fixed.sha, reports.restored.sha);
  assert.equal(accepted(reports.restored, reports.fixed), false);
  assert.equal(reports.spoof.status, "invalid");
  assert.doesNotMatch(JSON.stringify(reports), /# pass/);
});

test("the local container uses the network probe image without host mounts, env or a pull", () => {
  const image = pod("iris-probe-0123456789abcdef", "one", "allowed").spec.containers[0].image;
  assert.deepEqual(createArgs.slice(0, -1), [
    "create", "-i", "--pull=never", "--network=none", "--read-only", "--ipc=none",
    "--user=10001:10001", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--cpus=0.25", "--memory=96m", "--memory-swap=96m", "--pids-limit=32", "--log-driver=none",
    "--entrypoint=/usr/local/bin/node", image, "--permission", "--input-type=module", "-e",
  ]);
});

const source = "export function add(a, b) {\n  return a - b;\n}\n";
const addition = source.replace("a - b", "a + b");
const multiplication = source.replace("a - b", "a * b");
const id = "1".repeat(64);

type Command = { args: string[]; input?: string; signal?: AbortSignal };
type Reply = { stdout?: string; stderr?: string; failed?: boolean };

// No subprocess is started. Exercise the real command construction and finally blocks.
function mockDocker(t: TestContext, respond: (command: Command) => Reply) {
  const calls: string[] = [], homes = new Set<string>();
  t.mock.method(childProcess, "execFile", (file: string, args: string[], options: ExecFileOptions,
    done: (error: Error | null, stdout: string, stderr: string) => void) => {
    assert.equal(file, "/usr/bin/docker");
    assert.equal(options.timeout, 15_000);
    assert.equal(options.maxBuffer, 4096);
    assert.equal(options.killSignal, "SIGKILL");
    assert.deepEqual(options.env, { HOME: options.cwd, PATH: "/usr/bin:/bin", DOCKER_HOST: "unix:///var/run/docker.sock" });
    homes.add(String(options.cwd));
    calls.push(args[0]);
    const stdin = {
      on() { return stdin; },
      end(input?: string) {
        const reply = respond({ args, input, signal: options.signal });
        done(reply.failed ? Error("private diagnostic") : null, reply.stdout ?? "", reply.stderr ?? "");
      },
    };
    return { stdin };
  });
  return { calls, homes };
}

test("checkFixture scores a pinned source in a fresh container, binding the supplied commit and a new ID", async t => {
  const labels = new Set<string>(), ids = new Set<string>();
  let candidate = "", label = "";
  const { calls, homes } = mockDocker(t, ({ args, input }) => {
    switch (args[0]) {
      case "create":
        assert.equal(args[1], "--label");
        label = args[2];
        assert.match(label, /^iris\.fixture=[0-9a-f-]{36}$/);
        labels.add(label);
        assert.deepEqual(args.slice(3), createArgs.slice(1));
        return { stdout: id + "\n" };
      case "start": {
        assert.deepEqual(args, ["start", "-ai", id]);
        const { runId } = JSON.parse(input!);
        assert.deepEqual(JSON.parse(input!), { source: candidate, runId, inputs: [[2, 3], [2, -3]] });
        ids.add(runId);
        const rows = candidate === addition ? [[0, 5], [1, -1]]
          : candidate === multiplication ? [[0, 6], [1, -6]] : [[0, -1], [1, 5]];
        return { stdout: JSON.stringify([runId, rows]) + "\n" };
      }
      case "inspect": return { stdout: "exited 0 false\n" };
      case "rm": assert.deepEqual(args, ["rm", "-f", id]); return {};
      case "ps": assert.deepEqual(args, ["ps", "-aq", "--no-trunc", "--filter", "label=" + label]); return {};
      default: throw Error("unexpected command");
    }
  });
  for (candidate of [source, multiplication, addition, addition]) {
    const report = await checkFixture(attempt.sha, candidate, new AbortController().signal);
    assert.equal(report.sha, attempt.sha);
    assert.ok(ids.has(report.runId));
    assert.equal(report.tests, 2);
    assert.equal(report.passed, candidate === addition ? 2 : 0);
    assert.equal(report.status, candidate === addition ? "passed" : "failed");
    assert.deepEqual(report.log, []);
  }
  assert.equal(labels.size, 4);
  assert.equal(ids.size, 4);
  assert.equal(homes.size, 4);
  assert.ok([...homes].every(home => !existsSync(home)));
  assert.deepEqual(calls, Array(4).fill(["create", "start", "inspect", "rm", "ps"]).flat());
});

test("checkFixture rejects untrusted source, invalid commits and existing cancellation before creating anything", async t => {
  const { calls } = mockDocker(t, () => { throw Error("unexpected command"); });
  const stop = new AbortController();
  for (const sha of ["HEAD", "a".repeat(39), "0".repeat(40), "A".repeat(40)]) {
    await assert.rejects(checkFixture(sha, addition, stop.signal), /Invalid fixture/);
  }
  await assert.rejects(checkFixture(attempt.sha, addition + "\n", stop.signal), /Invalid fixture/);
  stop.abort("private diagnostic");
  await assert.rejects(checkFixture(attempt.sha, addition, stop.signal), /^Error: CI interrupted$/);
  assert.deepEqual(calls, []);
});

test("late create, missing create reply, timeout, abort and OOM all reclaim the exact container", async t => {
  let fault = "", exists = false, stop = new AbortController();
  const { calls, homes } = mockDocker(t, ({ args, signal }) => {
    switch (args[0]) {
      case "create":
        exists = true;
        assert.equal(signal, undefined);
        if (fault === "abort-create") stop.abort();
        return fault === "lost" ? { failed: true } : { stdout: id };
      case "start":
        assert.equal(signal, stop.signal);
        if (fault === "abort-start") stop.abort();
        return { failed: fault === "timeout" };
      case "inspect": return { stdout: "exited 0 true" };
      case "rm":
        assert.equal(signal, undefined);
        assert.deepEqual(args, ["rm", "-f", id]);
        exists = false;
        return {};
      case "ps": return { stdout: exists ? id : "" };
      default: throw Error("unexpected command");
    }
  });
  for (fault of ["abort-create", "lost", "timeout", "abort-start", "oom"]) {
    stop = new AbortController();
    calls.length = 0;
    await assert.rejects(checkFixture(attempt.sha, source, stop.signal), /^(Error: (?:CI|Cannot create))/);
    assert.equal(exists, false);
    assert.deepEqual(calls.slice(-2), ["rm", "ps"]);
    assert.equal(calls.includes("start"), !["abort-create", "lost"].includes(fault));
    assert.equal(calls.includes("inspect"), fault === "oom");
    assert.ok([...homes].every(home => !existsSync(home)));
  }
});

test("a passing frame cannot be published if cleanup cannot be verified", async t => {
  const { calls } = mockDocker(t, ({ args, input }) => {
    if (args[0] === "create" || args[0] === "ps") return { stdout: id };
    if (args[0] === "start") return { stdout: JSON.stringify([JSON.parse(input!).runId, [[0, 5], [1, -1]]]) + "\n" };
    if (args[0] === "inspect") return { stdout: "exited 0 false" };
    return { failed: true, stderr: "private diagnostic" };
  });
  await assert.rejects(checkFixture(attempt.sha, addition, new AbortController().signal),
    /^Error: CI container cleanup could not be confirmed$/);
  assert.equal(calls.filter(name => name === "rm").length, 3);
});
