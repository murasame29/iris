import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectArtifact, signedPath } from "./artifact.ts";
import { checkWrite, upload } from "./upload.ts";

const sha = "a".repeat(40);
const local = "http://127.0.0.1:3131";
const service = "http://gitea:3000/twirp/github.actions.results.api.v1.ArtifactService/";
const target = service + "UploadArtifact?artifactName=iris.json&sig=dummy";
const raw = "/api/v1/repos/iris/add/actions/artifacts/7/zip/raw";

test("a single successful job uploads its own summary without sending credentials to the signed URL", async () => {
  const calls: string[] = [];
  await upload(sha, "2", "job-secret", async (url, init) => {
    const request = new URL(String(url));
    assert.equal(init?.redirect, "error");
    calls.push(request.pathname.split("/").at(-1)!);
    const authorization = new Headers(init?.headers).get("authorization");
    if (init?.method === "PUT") {
      assert.equal(authorization, null);
      assert.equal(request.searchParams.get("comp"), "block");
      assert.deepEqual(JSON.parse(String(init.body)), { sha, runId: "2", result: "passed" });
      return new Response(null, { status: 201 });
    }
    assert.equal(authorization, "Bearer job-secret");
    return Response.json({ ok: true, signedUploadUrl: target, artifactId: "7" });
  });
  assert.deepEqual(calls, ["CreateArtifact", "UploadArtifact", "FinalizeArtifact"]);
});

test("reject foreign upload and download destinations and unrelated artifact IDs", async () => {
  let calls = 0;
  await assert.rejects(upload(sha, "2", "job-secret", async () => {
    calls++;
    return Response.json({ ok: true, signedUploadUrl: target.replace("gitea:3000", "example.invalid") });
  }), /upload-target/);
  assert.equal(calls, 1);
  const valid = raw + "?sig=dummy&expires=42";
  assert.equal(signedPath("http://gitea:3000" + valid, local, raw), valid);
  for (const url of [raw, "https://example.invalid" + valid, valid.replace("/7/", "/8/")]) {
    assert.throws(() => signedPath(url, local, raw), /unexpected download target/);
  }
});

test("a mismatched SHA or ambiguous artifact list stops before any grants or downloads", async () => {
  const item = { id: 7, name: "iris.json", expired: false, workflow_run: { id: 2, head_sha: "b".repeat(40) } };
  for (const artifacts of [[item], [item, item], []]) {
    let calls = 0;
    await assert.rejects(inspectArtifact(local, sha, "2", ["a".repeat(48), "b".repeat(48)], async () => {
      calls++;
      return Response.json({ total_count: artifacts.length, artifacts });
    }), /unexpected artifact/);
    assert.equal(calls, 1);
  }
});

test("the read-only token must be explicitly denied a write to its own private repository", async () => {
  for (const status of [201, 401, 403, 404, 500]) {
    const result = checkWrite("job-secret", async (url, init) => {
      assert.equal(url, "http://gitea:3000/api/v1/repos/iris/add/contents/denied.txt");
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      return new Response(null, { status });
    });
    if (status === 403) await result;
    else await assert.rejects(result, /write-/);
  }
});

test("revoked access, an outstanding bearer URL and deletion are checked separately", async () => {
  const data = JSON.stringify({ sha, runId: "2", result: "passed" });
  const item = { id: 7, name: "iris.json", expired: false, size_in_bytes: Buffer.byteLength(data),
    workflow_run: { id: 2, head_sha: sha } };
  const location = "http://gitea:3000" + raw + "?sig=dummy&expires=42";
  for (const lastStatus of [404, 200]) {
    const replies = [
      Response.json({ total_count: 1, artifacts: [item] }), 404, 204, Response.json(item),
      new Response(null, { status: 302, headers: { location } }), new Response(data), 403, 204, 404, 404,
      new Response(data), 204, Response.json({ total_count: 0, artifacts: [] }), 404, 404, lastStatus,
    ];
    const probe = inspectArtifact(local, sha, "2", ["a".repeat(48), "b".repeat(48)], async (url, init) => {
      const target = new URL(String(url));
      assert.equal(target.origin, local);
      assert.equal(init?.redirect, "manual");
      assert.equal(new Headers(init?.headers).has("authorization"), target.pathname !== raw);
      const result = replies.shift();
      assert.ok(result);
      return result instanceof Response ? result : new Response(null, { status: result });
    });
    if (lastStatus === 200) await assert.rejects(probe, /deleted-link HTTP 200/);
    else assert.deepEqual(await probe, { artifact: 7, readerDelete: 403, revoked: 404,
      issuedLinkAfterRevoke: 200, deleted: 204, issuedLinkAfterDelete: 404 });
    assert.equal(replies.length, 0);
  }
});
