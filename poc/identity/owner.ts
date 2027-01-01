import { runSingleProbe } from "../e2e/run.ts";
import { deviceOwner } from "./device.ts";
import { fixture, fixtureSha, type ReadResult } from "./github.ts";
import { registration } from "./registration.ts";

type Expected = Awaited<ReturnType<typeof registration>>;
const denied = { ok: false, reason: "unavailable" } as const;

// gh is only used to check configuration and pin numeric IDs before login.
// This path uses the App user token for every request, even after losing access.
export function ownerAccess(repo: string, expected: Expected, token: string, send = fetch) {
  if (!/^[a-z\d-]+\/[a-z\d_][a-z\d._-]*$/i.test(repo) || !/^ghu_[a-zA-Z0-9_]+$/.test(token)) {
    throw Error("Invalid owner diagnostic settings");
  }
  const { appId, installationId, ownerId, repoId } = expected;
  async function get(path: string, raw = false) {
    const response = await send("https://api.github.com" + path, {
      method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + token, "X-GitHub-Api-Version": "2026-03-10",
        Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json" },
    });
    if (response.status !== 200 || response.redirected) throw Error("GitHub App access denied");
    return response;
  }
  let stopped = false;
  return async (): Promise<ReadResult> => {
    if (stopped) return denied;
    try {
      const me = await (await get("/user")).json();
      if (me.id !== ownerId) throw Error();
      const apps = await (await get("/user/installations?per_page=100")).json();
      if (!Array.isArray(apps.installations) || apps.total_count !== apps.installations.length) throw Error();
      const matches = apps.installations.filter((item: { id: number }) => item.id === installationId);
      const app = matches[0];
      if (matches.length !== 1 || app.app_id !== appId || app.account.type !== "Organization"
          || app.account.login.toLowerCase() !== repo.split("/")[0].toLowerCase() || app.suspended_at !== null
          || app.repository_selection !== "selected" || app.permissions.contents !== "read"
          || app.permissions.metadata !== "read" || Object.keys(app.permissions).length !== 2) throw Error();
      const list = await (await get("/user/installations/" + installationId + "/repositories?per_page=2")).json();
      const target = list.repositories?.[0];
      if (list.total_count !== 1 || !Array.isArray(list.repositories) || list.repositories.length !== 1
          || target.id !== repoId || target.full_name.toLowerCase() !== repo.toLowerCase()
          || target.private !== true || (target.visibility ?? "private") !== "private") throw Error();
      const file = await (await get("/repos/" + repo + "/contents/add.js?ref=" + fixtureSha, true)).text();
      if (file !== fixture || stopped) throw Error();
      return { ok: true, file };
    } catch {
      stopped = true;
      return denied;
    }
  };
}

if (import.meta.main) {
  const [mode, repo, slug, ...other] = process.argv.slice(2);
  if (!["--check", "--ci"].includes(mode) || !repo || !slug || other.length) {
    throw Error("usage: npm run poc:github:check -- OWNER/REPO APP_SLUG or npm run poc:github:owner -- OWNER/REPO APP_SLUG");
  }
  const expected = await registration(repo, slug);
  console.log(JSON.stringify({ registration: "passed", contents: "read", metadata: "read",
    selection: "selected", deviceLogin: "not tested", repositoryAccess: "not tested" }));
  if (mode === "--ci") {
    const token = await deviceOwner(repo, expected.clientId);
    await runSingleProbe(ownerAccess(repo, expected, token));
    console.log(JSON.stringify({ ownerCheck: "passed", twoIdentities: "not tested", revocation: "not tested" }));
  }
}
