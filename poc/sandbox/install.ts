import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { installAdmission, type Kubectl } from "./admission.ts";
import { checkWorkloads, installWorkloads, type Profile } from "./workloads.ts";
import { checkAccess, controller, roles, system } from "./access.ts";
import { namespace, release, releaseSha256 } from "./resources.ts";

export function controllerManifest() {
  const yaml = execFileSync("curl", ["-q", "-fsSL", "--max-time", "60", "--proto", "=https",
    "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/" + release + "/sandbox.yaml"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  assert.equal(createHash("sha256").update(yaml).digest("hex"), releaseSha256);
  return yaml;
}

// Extract only complete documents from this exact, digest-pinned release.
// The upstream ClusterRole and ClusterRoleBinding are never submitted.
export function scopedManifest(manifest: string) {
  assert.equal(createHash("sha256").update(manifest).digest("hex"), releaseSha256);
  const docs = manifest.split(/^---[ \t]*$/m);
  function document(kind: string) {
    const matches = docs.filter(doc => doc.split("\n").includes("kind: " + kind));
    assert.equal(matches.length, 1);
    return matches[0];
  }
  const flag = "        - --leader-elect=true";
  const deployment = document("Deployment");
  assert.equal(deployment.split(flag).length, 2);
  return {
    base: ["Namespace", "ServiceAccount", "CustomResourceDefinition"].map(document).join("\n---\n"),
    deployment: deployment.replace(flag, flag + "\n        - --namespace=" + namespace
      + "\n        - --leader-election-namespace=" + system),
  };
}

export function installController(kubectl: Kubectl, manifest: string, profile: Profile) {
  const { base, deployment } = scopedManifest(manifest);
  kubectl(["apply", "--server-side", "-f", "-"], base);
  kubectl(["wait", "crd/sandboxes.agents.x-k8s.io", "--for=condition=Established", "--timeout=60s"]);
  kubectl(["create", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: {
    name: namespace, labels: { "pod-security.kubernetes.io/enforce": "restricted" },
  } }));
  installAdmission(kubectl);
  installWorkloads(kubectl, profile);
  kubectl(["create", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: roles() }));
  checkAccess(kubectl);
  checkWorkloads(kubectl, profile);
  kubectl(["apply", "--server-side", "-f", "-"], deployment);
  kubectl(["-n", system, "rollout", "status", "deployment/" + controller, "--timeout=150s"]);
}
