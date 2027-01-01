import { controllerReviews } from "../sandbox/access.ts";
import type { Kubectl } from "./cluster.ts";

const namespace = "iris-runs";

// SubjectAccessReviews query authorization only. They never create a workload
// or attempt exec, and do not establish whether Pod admission is enforced.
export async function checkSandboxAccess(k: Kubectl): Promise<void> {
  const reviews = controllerReviews(namespace, [
    [false, namespace, "", "pods", "create", "exec"],
    [false, namespace, "agents.x-k8s.io", "sandboxes", "create"],
  ]);
  for (const { args, review, expected } of reviews) {
    const { namespace: ns, verb, resource, subresource } = review.spec.resourceAttributes;
    const operation = [ns, verb, resource + (subresource ? "/" + subresource : "")].join(" ");
    let status;
    try {
      status = JSON.parse(await k(args, review))?.status;
    } catch {
      throw Error("Cannot verify Controller access: " + operation);
    }
    if (status?.allowed !== expected || (status.evaluationError !== undefined && status.evaluationError !== "")
        || (status.denied !== undefined && typeof status.denied !== "boolean") || (status.allowed && status.denied)) {
      throw Error("Unexpected Controller access: " + operation);
    }
  }
  console.error("Controller access checks passed", reviews.length);
}
