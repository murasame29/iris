import { readFileSync } from "node:fs";

// Follow only the disposable Gitea instance's expected, signed download route.
// Keep its query in memory. No Authorization header or redirect goes to another host.
export function signedPath(location: string, local: string, expected: string) {
  const target = new URL(location, local);
  if (![local, "http://gitea:3000"].includes(target.origin) || target.username || target.password
      || target.pathname !== expected || !target.searchParams.get("sig") || !target.searchParams.get("expires")) {
    throw Error("unexpected download target");
  }
  return target.pathname + target.search;
}

export async function inspectArtifact(local: string, sha: string, runId: string, passwords: string[], send = fetch) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(local) || !/^[a-f0-9]{40}$/.test(sha)
      || !/^[1-9]\d*$/.test(runId) || passwords.length !== 2 || !passwords.every(p => /^[a-f0-9]{48}$/.test(p))) {
    throw Error("invalid probe configuration");
  }
  const repo = "/api/v1/repos/iris/add";
  const list = repo + "/actions/runs/" + runId + "/artifacts";
  const collaborator = repo + "/collaborators/observer";
  const expected = JSON.stringify({ sha, runId, result: "passed" });
  const owner = "Basic " + Buffer.from("iris:" + passwords[0]).toString("base64");
  const reader = "Basic " + Buffer.from("observer:" + passwords[1]).toString("base64");
  async function request(stage: string, path: string, auth: string, status: number[], method = "GET") {
    const headers = new Headers();
    if (auth) headers.set("Authorization", auth);
    if (method === "PUT") headers.set("Content-Type", "application/json");
    const response = await send(local + path, {
      method, headers, redirect: "manual", signal: AbortSignal.timeout(5000),
      body: method === "PUT" ? '{"permission":"read"}' : undefined,
    });
    if (!status.includes(response.status)) throw Error(stage + " HTTP " + response.status);
    return response;
  }

  const denied = [403, 404];
  const { total_count, artifacts } = await (await request("list", list, owner, [200])).json();
  if (total_count !== 1 || artifacts?.length !== 1) throw Error("unexpected artifact count");
  const info = artifacts[0];
  if (!Number.isSafeInteger(info.id) || info.id < 1 || info.name !== "iris.json" || info.expired !== false
      || info.workflow_run?.head_sha !== sha || String(info.workflow_run.id) !== runId
      || info.size_in_bytes !== Buffer.byteLength(expected)) throw Error("unexpected artifact metadata");
  const path = repo + "/actions/artifacts/" + info.id;
  const archive = path + "/zip";
  await request("before-grant", archive, reader, denied);
  await request("grant", collaborator, owner, [204], "PUT");
  const { id } = await (await request("metadata", path, reader, [200])).json();
  if (id !== info.id) throw Error("unexpected artifact id");
  const download = await request("download", archive, reader, [302]);
  const raw = signedPath(download.headers.get("location") ?? "", local, archive + "/raw");
  if (await (await request("body", raw, "", [200])).text() !== expected) throw Error("unexpected artifact content");
  const removeDenied = await request("reader-delete", path, reader, denied, "DELETE");
  await request("revoke", collaborator, owner, [204], "DELETE");
  await request("revoked-list", list, reader, denied);
  const revoked = await request("revoked-download", archive, reader, denied);
  // Gitea issues one-hour bearer links. Measure separately from permission-checked API calls.
  const retained = await request("existing-link", raw, "", [200, 403, 404]);
  if (retained.status === 200 && await retained.text() !== expected) throw Error("unexpected retained content");
  await request("owner-delete", path, owner, [204], "DELETE");
  const after = await (await request("after-delete", list, owner, [200])).json();
  if (after.total_count !== 0 || after.artifacts?.length !== 0) throw Error("artifact still listed");
  await request("deleted-metadata", path, owner, [404]);
  await request("deleted-download", archive, owner, [404]);
  await request("deleted-link", raw, "", [404]);
  return { artifact: id, readerDelete: removeDenied.status, revoked: revoked.status,
    issuedLinkAfterRevoke: retained.status, deleted: 204, issuedLinkAfterDelete: 404 };
}

if (import.meta.main) {
  const [, , local, sha, runId] = process.argv;
  try {
    console.log(await inspectArtifact(local, sha, runId, readFileSync(0, "utf8").trim().split("\n")));
  } catch (error) {
    const message = error instanceof Error && /^(?:[a-z-]+ HTTP \d+|(?:invalid|unexpected|artifact) [a-z ]+)$/.test(error.message)
      ? error.message : "unexpected response";
    console.error("Artifact probe failed: " + message);
    process.exitCode = 1;
  }
}
