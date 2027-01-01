import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runWithKiro } from "./kiro-bridge.ts";
import { prepareWorkspace, readSource, replaceOperator, verifyWorkspace } from "./kiro-fixture.ts";
import { networkGuard } from "../sandbox/resources.ts";

export const binaries = [
  ["kiro-cli", "148fd3efeb86d73e6bbdf143482b5c4c0be511637e6cbe596164248301685ae5"],
  ["kiro-cli-chat", "ca82b4b38aa880a47bedb24e6a759dd1951de6dabf8063687b73b25c22ef6da1"],
] as const;

export type Inside = (args: string[], input?: string | number) => string;

// Hash and transfer the same open file. Do not enumerate the install directory,
// follow symlinks or include configuration, CLI state or a credential store.
export async function stageBinaries(inside: Inside, kind: "kiro" | "codex" = "kiro",
  acp = join(homedir(), ".local/lib/node_modules/@agentclientprotocol/codex-acp")) {
  const files = kind === "kiro" ? binaries.map(([name, digest]) => [name, digest, join(homedir(), ".local/bin", name)]) : [
    ["codex-acp.mjs", "a9ba016bbf8fff2ff4f070bd9937d143660838f0612133dfb73793cc47291df3", join(acp, "dist/index.js")],
    ["codex", "fd1a66f8a2b9da897fab5da8918ed8fa34c821e16ab15c1ecf3dc82dce89d3f4",
      join(acp, "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex")],
  ];
  for (const [name, digest, path] of files) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      assert.ok(info.isFile() && info.size < 320 * 1024 * 1024);
      const hash = createHash("sha256");
      for await (const data of createReadStream(path, { fd, autoClose: false, start: 0 })) hash.update(data);
      assert.ok(hash.digest("hex") === digest, "Unexpected harness executable: " + name);
      inside(["sh", "-ec", `${networkGuard("iris-kiro")}
        umask 077
        cd /work/bin
        set -C
        cat > "$1"
        echo "$2  $1" | sha256sum --check --status
        chmod 700 "$1"`, "stage", name, digest], fd);
    } finally {
      closeSync(fd);
    }
  }
}

export function parseOffline(text: string) {
  const report = JSON.parse(text);
  assert.ok(report.version === "kiro-cli 2.37.0" && report.settings === 3 && report.prompts === 0);
  assert.ok(Array.isArray(report.acp) && report.acp.length === 2);
  const acp = ["v2", "v3"].map((engine, i) => {
    const item = report.acp[i];
    assert.ok(item.engine === engine && item.status === "auth-required"
      && Number.isSafeInteger(item.elapsedMs) && item.elapsedMs >= 0 && item.elapsedMs <= 16_000);
    return { engine, status: "auth-required", elapsedMs: Number(item.elapsedMs) };
  });
  return { version: "kiro-cli 2.37.0", settings: 3, prompts: 0, acp };
}

export function checkEgress(inside: Inside, control: string, port: 8080 | 3000 = 8080) {
  assert.match(control, /^10\.244\.0\.\d{1,3}$/);
  const first = inside(["node", "-e", `
    const client = require("node:net").connect(Number(process.argv[2]), process.argv[1]);
    client.on("connect", () => process.exit(1));
    client.on("error", () => process.exit(2));
    client.setTimeout(2000, () => { client.destroy(); console.log("timeout"); });`, control, String(port)]);
  assert.equal(first.trim(), "timeout");
  console.log("Harness Pod: initial control connection timed out");
}

export async function checkKiroPod(inside: Inside, control: string, mode: "fixed" | "repair" | "cancel" = "fixed") {
  checkEgress(inside, control);
  await stageBinaries(inside);
  const script = readFileSync(new URL("./kiro-offline.mjs", import.meta.url), "utf8");
  console.log(parseOffline(inside(["node", "--input-type=module", "-"], script)));
  const base = prepareWorkspace(inside);
  const actor = mode !== "fixed" ? "kiro-cli" : "fixed-control";
  console.log({ ...base, actor });
  if (mode !== "fixed") {
    const result = await runWithKiro(inside, mode === "cancel");
    if (result === "cancelled") {
      console.log({ sha: base.sha, state: "cancelled", unchanged: true, actor });
      return;
    }
    assert.equal(result.sha, base.sha);
    console.log({ sha: result.sha, passed: result.passed, external: "verified", actor });
    return;
  }
  assert.ok(readSource(inside).includes("return a - b;"));
  replaceOperator(inside);
  const result = verifyWorkspace(inside);
  assert.equal(result.sha, base.sha);
  console.log({ sha: result.sha, passed: result.passed, external: "verified", actor });
}
