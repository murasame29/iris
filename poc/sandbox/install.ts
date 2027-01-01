import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { release, releaseSha256 } from "./resources.ts";

export function controllerManifest() {
  const yaml = execFileSync("curl", ["-q", "-fsSL", "--max-time", "60", "--proto", "=https",
    "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/" + release + "/sandbox.yaml"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  assert.equal(createHash("sha256").update(yaml).digest("hex"), releaseSha256);
  return yaml;
}

export function installController(kubectl: (args: string[], input?: string) => string, manifest: string) {
  kubectl(["apply", "--server-side", "-f", "-"], manifest);
  kubectl(["wait", "crd/sandboxes.agents.x-k8s.io", "--for=condition=Established", "--timeout=60s"]);
  kubectl(["-n", "agent-sandbox-system", "rollout", "status", "deployment/agent-sandbox-controller", "--timeout=150s"]);
}
