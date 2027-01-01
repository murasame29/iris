import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { probeKiro } from "./kiro.ts";
import { freeUsage, parseFreeUsage } from "./kiro-usage.ts";

const header = "Estimated Usage | resets on 2030-01-01 | KIRO FREE";
const plan = "Credits (12.50 of 50 covered in plan), 25%";
const usage = [header, "Bonus credits", "Example: 0.00/100 credits used, expires in 30 days",
  plan, "Additional credits:", "3 of 20 credits, expires Jan 31, 2030 (active)"].join("\n");
const denied = /^Error: Could not confirm remaining Kiro Free plan credits\.$/;

test("only the Free plan row counts, independent of bonus and additional credits", () => {
  const colored = usage.replace("FREE", "\x1b[32mFREE\x1b[0m").replaceAll(" ", "  ").replaceAll("\n", "\r\n");
  assert.deepEqual(parseFreeUsage(colored), { used: 12.50, total: 50 });
  assert.deepEqual(parseFreeUsage(header + "\nCredits (0 of 50 covered in plan), 0%"), { used: 0, total: 50 });
});

test("missing, ambiguous or exhausted plan details fail without quoting CLI output", () => {
  for (const text of [
    "", plan, usage.replace(plan, ""), usage.replace("FREE", "PRO+"), usage.replace("FREE", "FREE TRIAL"),
    usage + "\n" + header, usage + "\n" + header.replace("FREE", "POWER"), usage + "\n" + plan,
    usage + "\nCredits (changed)", plan + "\n" + header, "x".repeat(128 * 1024) + usage,
    ...["50", "51", "-1", "0.001", "NaN", "1e1"].map(value => usage.replace("12.50", value)),
  ]) assert.throws(() => parseFreeUsage(text + "\ndummy-secret"), denied);
});

test("the usage probe isolates the agent, runs only the version and usage checks, and cleans up", t => {
  const calls: string[][] = [];
  let root = "";
  t.mock.method(childProcess, "spawnSync", (_cli: string, args: string[], options: childProcess.SpawnSyncOptions) => {
    calls.push(args);
    root = options.env!.HOME!;
    const cwd = join(root, "work");
    assert.equal(options.cwd, cwd);
    assert.equal(options.env!.KIRO_API_KEY, undefined);
    assert.ok(options.timeout! <= 45_000 && options.maxBuffer! <= 128 * 1024);
    assert.deepEqual(readdirSync(cwd), [".kiro"]);
    const agent = JSON.parse(readFileSync(join(cwd, ".kiro/agents/iris-check.json"), "utf8"));
    assert.deepEqual([agent.tools, agent.allowedTools, agent.mcpServers, agent.includeMcpJson, agent.resources, agent.hooks],
      [[], [], {}, false, [], {}]);
    return { status: 0, stdout: Buffer.from(calls.length === 1 ? "kiro-cli 2.37.0" : usage), stderr: Buffer.alloc(0) };
  });
  assert.deepEqual(freeUsage(), { used: 12.50, total: 50 });
  assert.deepEqual(calls, [["--version"], ["chat", "--agent-engine", "v2", "--agent", "iris-check",
    "--trust-tools=", "--no-interactive", "/usage"]]);
  assert.ok(root && !existsSync(root));
});

test("a changed version halts before /usage and child errors remain private", t => {
  const cli = t.mock.method(childProcess, "spawnSync", () => ({
    status: 0, stdout: Buffer.from("kiro-cli 2.38.0"), stderr: Buffer.alloc(0),
  }));
  assert.throws(freeUsage, denied);
  assert.equal(cli.mock.callCount(), 1);
  cli.mock.mockImplementation(() => { throw new Error("dummy-secret"); });
  assert.throws(freeUsage, denied);
});

test("invoking the usage script without the explicit option cannot contact the CLI", () => {
  const result = childProcess.spawnSync(process.execPath, [join(import.meta.dirname, "kiro-usage.ts")],
    { env: { HOME: "/nonexistent", PATH: "" }, encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
});

test("every prompt path checks the plan and refuses a low or unknown balance before starting ACP", async t => {
  const calls: string[] = [];
  let report = "";
  t.mock.method(childProcess, "spawnSync", (_cli: string, args: string[]) => {
    calls.push(args.at(-1)!);
    return { status: 0, stdout: Buffer.from(args[0] === "--version" ? "kiro-cli 2.37.0" : report),
      stderr: Buffer.alloc(0) };
  });
  for (const mode of ["once", "cancel"] as const) {
    report = usage.replace("12.50", "49.01");
    await assert.rejects(probeKiro(mode), /Insufficient included Kiro credits/);
    report = usage.replace("KIRO FREE", "KIRO PRO");
    await assert.rejects(probeKiro(mode), denied);
  }
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ["--version", "/usage"]).flat());
});

test("a stopped or expired dispatch cannot run a usage command or reach ACP", async t => {
  const cli = t.mock.method(childProcess, "spawnSync", () => { throw Error("unexpected CLI"); });
  for (const control of [
    { signal: AbortSignal.abort(), deadline: Date.now() + 60_000 },
    { signal: new AbortController().signal, deadline: Date.now() - 1 },
  ]) assert.deepEqual(await probeKiro("once", undefined, control), { status: "cancelled", prompts: 0 });
  assert.equal(cli.mock.callCount(), 0);
});
