import { runSingleProbe } from "../e2e/run.ts";
import { fixture, fixtureSha, type ReadResult } from "./github.ts";
import { ownerRepository } from "./registration.ts";

// Explicit single-owner diagnostic only. Never called from a GitHub App path.
// The gh login may have broader permissions. Only GET requests are made.
export function cliAccess(repo: string, run?: (args: string[]) => Promise<string>) {
  let pinned: { ownerId: number; orgId: number; repoId: number } | undefined;
  let stopped = false;
  const denied = { ok: false, reason: "unavailable" } as const;
  return async (): Promise<ReadResult> => {
    if (stopped) return denied;
    try {
      const { ownerId, orgId, repoId, get } = await ownerRepository(repo, run);
      pinned ??= { ownerId, orgId, repoId };
      if (stopped || pinned.ownerId !== ownerId || pinned.orgId !== orgId || pinned.repoId !== repoId) throw Error();
      const item = await get("/repos/" + repo + "/contents/add.js?ref=" + fixtureSha, "Cannot read fixture");
      if (stopped || item.path !== "add.js" || item.name !== "add.js" || item.type !== "file"
          || item.sha !== "29b385181d203ecb3e293909118bd66d5321dad4" || item.encoding !== "base64"
          || item.size !== Buffer.byteLength(fixture) || typeof item.content !== "string"
          || item.content.replaceAll("\n", "") !== Buffer.from(fixture).toString("base64")) throw Error();
      // Each gh process consults the current login. Check it again after the content request.
      const after = await get("/user", "Cannot verify GitHub CLI account");
      if (stopped || after.type !== "User" || after.id !== ownerId) throw Error();
      return { ok: true, file: Buffer.from(item.content, "base64").toString("utf8") };
    } catch {
      stopped = true;
      return denied;
    }
  };
}

if (import.meta.main) {
  const [flag, repo, ...other] = process.argv.slice(2);
  if (flag !== "--kind" || !repo || other.length) throw Error("usage: npm run poc:github:cli -- OWNER/REPO");
  await runSingleProbe(cliAccess(repo), "GitHub CLI owner");
  console.log(JSON.stringify({ cliOwnerCheck: "passed", appAuthorization: "not tested", revocation: "not tested" }));
}
