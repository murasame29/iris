// Run in the fixed success job only. This is Gitea 29's single-file Actions v4 protocol.
import { createHash } from "node:crypto";

const service = "http://gitea:3000/twirp/github.actions.results.api.v1.ArtifactService/";

export async function upload(sha: string, runId: string, token: string, send = fetch) {
  if (!/^[a-f0-9]{40}$/.test(sha) || !/^[1-9]\d*$/.test(runId) || !token) throw Error("job identity");
  const identity = { workflowRunBackendId: runId, name: "iris.json" };
  const data = JSON.stringify({ sha, runId, result: "passed" });
  async function rpc(action: string, fields: object) {
    const response = await send(service + action, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ ...identity, ...fields }),
    });
    if (response.status !== 200) throw Error(action + "-" + response.status);
    const result = await response.json();
    if (result.ok !== true) throw Error(action);
    return result;
  }
  const created = await rpc("CreateArtifact", { version: 4, mimeType: "application/json" });
  const target = new URL(created.signedUploadUrl);
  if (target.origin + target.pathname !== service + "UploadArtifact" || target.username || target.password
      || !target.searchParams.get("sig") || target.searchParams.get("artifactName") !== identity.name) {
    throw Error("upload-target");
  }
  target.searchParams.set("comp", "block");
  // The signed URL is the only authorization for this one block.
  const put = await send(target, { method: "PUT", redirect: "error", signal: AbortSignal.timeout(5000), body: data });
  if (put.status !== 201) throw Error("block-" + put.status);
  const result = await rpc("FinalizeArtifact", {
    size: String(Buffer.byteLength(data)), hash: "sha256:" + createHash("sha256").update(data).digest("hex"),
  });
  if (!/^[1-9]\d*$/.test(result.artifactId)) throw Error("finalize-id");
}

// Only the fresh disposable fixture is in scope. Fail the job if its read-only
// token can create a file, even when access to the unrelated repo was denied.
export async function checkWrite(token: string, send = fetch) {
  if (!token) throw Error("missing job token");
  const response = await send("http://gitea:3000/api/v1/repos/iris/add/contents/denied.txt", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { Authorization: "token " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ message: "deny this write", content: "ZHVtbXkK" }),
  });
  if (response.status !== 403) throw Error("write-" + response.status);
}

if (import.meta.main) {
  try {
    const { GITHUB_SHA, GITHUB_RUN_ID, ACTIONS_RUNTIME_TOKEN, JOB_TOKEN } = process.env;
    await checkWrite(JOB_TOKEN ?? "");
    console.log("IRIS_ARTIFACT write-denied-403");
    await upload(GITHUB_SHA ?? "", GITHUB_RUN_ID ?? "", ACTIONS_RUNTIME_TOKEN || JOB_TOKEN || "");
    console.log("IRIS_ARTIFACT uploaded");
  } catch (error) {
    const reason = error instanceof Error && /^(CreateArtifact|FinalizeArtifact|block|upload-target|finalize-id|write)(-\d+)?$/.test(error.message)
      ? error.message : "invalid";
    console.error("IRIS_ARTIFACT failed-" + reason);
    process.exitCode = 1;
  }
}
