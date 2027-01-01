import { readFileSync } from "node:fs";

export const fixture = readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8");
// The deterministic bundle produced by poc/fixture/export.ts. Never resolve a floating branch.
export const fixtureSha = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";

export type Actor = "A" | "B";
export type Failure = "no_access" | "reauthenticate" | "unavailable" | "unexpected_fixture";
export type ReadResult = { ok: true; file: string } | { ok: false; reason: Failure };
export type Read = (actor: Actor) => Promise<ReadResult>;

type User = { id: string; token: string };
type Registration = { appId: number; installationId: number; repoId: number; ownerId: number };
type Settings = {
  repo: string;
  ref: string;
  users: Record<Actor, User>;
};
type Send = (url: string, options: RequestInit) => Promise<Response>;
type Denied = Extract<ReadResult, { ok: false }>;
const unexpected = { ok: false, reason: "unexpected_fixture" } as const;
const reauthenticate = { ok: false, reason: "reauthenticate" } as const;

function validId(id: unknown): id is number {
  return Number.isSafeInteger(id) && Number(id) > 0;
}

function readOnly(permissions?: Record<string, unknown>) {
  return permissions?.pull === true && permissions.push === false
    && !permissions.admin && !permissions.maintain && !permissions.triage;
}

function failure(status: number, resource = false): Denied {
  if (status === 401) return reauthenticate;
  // A 403 may indicate rate limiting. Do not count it as a successful revocation test.
  if (resource && status === 404) return { ok: false, reason: "no_access" };
  return { ok: false, reason: "unavailable" };
}

export function github({ repo, ref, users }: Settings, send: Send = fetch): Read {
  return access(repo, ref, users.A, users.B, send);
}

// One participating member. The owner's preflight pins IDs, never credentials.
export function memberAccess(repo: string, expected: Registration, user: User, send: Send = fetch): Read {
  const { appId, installationId, repoId, ownerId } = expected;
  if (![appId, installationId, repoId, ownerId].every(validId)) throw Error("Invalid registration IDs");
  return access(repo, fixtureSha, user, undefined, send, { appId, installationId, repoId, ownerId });
}

async function appGet(send: Send, token: string | undefined, path: string, accept = "application/vnd.github+json") {
  if (!token) throw Error("Missing user token");
  const response = await send("https://api.github.com" + path, {
    method: "GET", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(5000),
    headers: { Authorization: "Bearer " + token, Accept: accept, "X-GitHub-Api-Version": "2026-03-10" },
  });
  if (response.redirected) throw Error("Unexpected GitHub redirect");
  return response;
}

// Probe denial as the former member only. A 404 cannot verify the repository
// ID or installation by itself, so the owner checks those independently.
export function removedMemberAccess(repo: string, expected: Registration, user: User, send: Send = fetch): Read {
  const { appId, installationId, repoId, ownerId } = expected;
  const { token } = user;
  let id = user.id;
  if (typeof repo !== "string" || !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}\/[a-z\d_][a-z\d._-]{0,99}$/i.test(repo)
      || ![appId, installationId, repoId, ownerId].every(validId)
      || typeof id !== "string" || (id !== "" && !/^[1-9]\d*$/.test(id))
      || typeof token !== "string" || !/^ghu_[a-zA-Z0-9_]+$/.test(token)) throw Error("Invalid member denial settings");
  const owner = repo.split("/")[0].toLowerCase();
  const unavailable = { ok: false, reason: "unavailable" } as const;
  return async actor => {
    if (actor !== "B") return unavailable;
    try {
      const me = await appGet(send, token, "/user");
      if (me.status !== 200) return failure(me.status);
      const current = (await me.json()).id;
      if (!validId(current) || current === ownerId || (id && id !== String(current))) return reauthenticate;
      id = String(current);

      const list = await appGet(send, token, "/user/installations?per_page=100");
      if (list.status !== 200) return failure(list.status);
      const { installations, total_count } = await list.json();
      if (!Array.isArray(installations) || installations.length !== total_count || total_count > 100) return unexpected;
      const seen = new Set<number>();
      for (const item of installations) {
        const account = item?.account;
        if (!validId(item?.id) || seen.has(item.id) || item.app_id !== appId || !validId(account?.id)
            || typeof account.login !== "string" || !account.login) return unexpected;
        seen.add(item.id);
        if (item.id !== installationId && account.login.toLowerCase() !== owner) continue;
        if (item.id !== installationId || account.login.toLowerCase() !== owner || account.type !== "Organization"
            || item.suspended_at !== null || item.repository_selection !== "selected"
            || item.permissions?.contents !== "read" || item.permissions.metadata !== "read"
            || Object.keys(item.permissions).length !== 2) return unexpected;
      }
      const result = await appGet(send, token, "/repos/" + repo);
      return result.status === 200 ? unexpected : failure(result.status, true);
    } catch {
      return unavailable;
    }
  };
}

// Never fall back to gh, an installation token, or the operator's credentials.
function access(repo: string, ref: string, a: User, b: User | undefined, send: Send, expected?: Registration): Read {
  const actors: Actor[] = expected ? ["A"] : ["A", "B"];
  const ids = { A: a.id, B: b?.id };
  // Keep each /user check and the subsequent GETs on the same credentials,
  // even if the caller reuses its settings for a new session.
  const tokens = { A: a.token, B: b?.token };
  if (typeof repo !== "string" || !/^[a-z\d-]+\/[a-z\d_][a-z\d._-]*$/i.test(repo) || !/^[a-f0-9]{40}$/.test(ref)
      || (ids.A && ids.A === ids.B) || tokens.A === tokens.B
      || !actors.every(actor => {
        const id = ids[actor], token = tokens[actor];
        return typeof id === "string" && (id === "" || /^[1-9]\d*$/.test(id))
          && typeof token === "string" && /^ghu_[a-zA-Z0-9_]+$/.test(token);
      })) {
    throw new Error(expected ? "Check the private fixture and GitHub App member."
      : "Check the private fixture repo, base SHA and both GitHub App test identities.");
  }
  const owner = repo.split("/")[0].toLowerCase();
  let orgId: number | undefined;
  let repoId = expected?.repoId;

  function get(actor: Actor, path: string, accept?: string) {
    return appGet(send, tokens[actor], path, accept);
  }

  async function identify(actor: Actor): Promise<Denied | undefined> {
    const me = await get(actor, "/user");
    if (me.status !== 200) return failure(me.status);
    const { id } = await me.json();
    if (!validId(id) || id === expected?.ownerId || (ids[actor] && ids[actor] !== String(id))) return reauthenticate;
    ids[actor] = String(id);
    if (ids.A === ids.B) return reauthenticate;
  }

  // One setup check per session. Never use A's token to inspect B's repositories.
  async function prerequisites(): Promise<Denied | undefined> {
    for (const actor of actors) {
      const invalid = await identify(actor);
      if (invalid) return invalid;
    }
    let appId: number | undefined;
    let installationId: number | undefined;
    for (const actor of actors) {
      const response = await get(actor, "/user/installations?per_page=100");
      if (response.status !== 200) return failure(response.status);
      const { installations, total_count } = await response.json();
      if (!Array.isArray(installations) || installations.length !== total_count || total_count > 100
          || installations.some(i => !validId(i?.id) || !validId(i?.app_id))) return unexpected;
      // An App can be installed in many organizations. B may see a different
      // subset, but any shared target must be the exact same installation.
      const matches = installations.filter(i => i.account?.login?.toLowerCase() === owner
        || i.id === expected?.installationId || (actor === "B" && (i.id === installationId || i.account?.id === orgId)));
      if (matches.length > 1 || (actor === "A" && !matches.length)) return unexpected;
      const target = matches[0];
      if (target) {
        const account = target.account;
        if (account?.type !== "Organization" || account.login?.toLowerCase() !== owner || !validId(account.id)
            || target.repository_selection !== "selected" || target.suspended_at !== null
            || target.permissions?.contents !== "read" || target.permissions.metadata !== "read"
            || Object.keys(target.permissions).length !== 2) return unexpected;
        if (actor === "A") {
          appId = target.app_id;
          installationId = target.id;
          orgId = account.id;
        } else if (installationId !== target.id || orgId !== account.id) return unexpected;
      } else if (total_count === 0) {
        console.warn("B の一覧は空です。同じ検証用 App で発行したトークンかは発行元で確認してください。");
      }
      if (installations.some(i => i.app_id !== appId)) return unexpected;
    }
    if (expected) {
      if (appId !== expected.appId || installationId !== expected.installationId) return unexpected;
      const response = await get("A", "/user/installations/" + installationId + "/repositories?per_page=2");
      if (response.status !== 200) return failure(response.status);
      const { total_count, repositories } = await response.json();
      if (total_count !== 1 || !Array.isArray(repositories) || repositories.length !== 1) return unexpected;
      const target = repositories[0];
      if (target?.id !== repoId || target.full_name?.toLowerCase() !== repo.toLowerCase()
          || target.private !== true || (target.visibility !== undefined && target.visibility !== "private")
          || (target.owner !== undefined && target.owner?.id !== orgId)
          || (target.permissions !== undefined && !readOnly(target.permissions))) return unexpected;
    }
  }

  let setup: Promise<Denied | undefined> | undefined;
  return async actor => {
    if (actor !== "A" && actor !== "B") return reauthenticate;
    if (actor === "B" && expected) return { ok: false, reason: "unavailable" };
    try {
      // The first call verifies all participants. Later calls revalidate the current actor.
      const first = !setup;
      setup ??= prerequisites();
      const invalid = await setup ?? (first ? undefined : await identify(actor));
      if (invalid) return invalid;
      const path = "/repos/" + repo;
      const response = await get(actor, path);
      if (response.status !== 200) return failure(response.status, true);
      // A metadata-visible B is not the required no-access user, even if Contents returns 404.
      if (actor === "B") return unexpected;
      const info = await response.json();
      // Recreating a repository under the same name must not authorize an
      // existing task, even if the new repository reuses the fixture commit.
      if (!validId(info.id) || (repoId !== undefined && info.id !== repoId) || info.owner?.id !== orgId
          || info.private !== true || (info.visibility !== undefined && info.visibility !== "private")
          || info.full_name?.toLowerCase() !== repo.toLowerCase() || !readOnly(info.permissions)) return unexpected;
      repoId = info.id;

      const raw = await get(actor, path + "/contents/add.js?ref=" + ref, "application/vnd.github.raw+json");
      // A missing file alone does not establish removal of repository access.
      if (raw.status !== 200) return failure(raw.status);
      const file = await raw.text();
      return file === fixture ? { ok: true, file } : unexpected;
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };
}

export function githubFromEnv(): Read {
  const env = process.env;
  return github({
    repo: env.IRIS_TEST_REPO ?? "", ref: env.IRIS_TEST_SHA ?? fixtureSha,
    users: {
      A: { id: env.IRIS_ID_A ?? "", token: env.IRIS_TOKEN_A ?? "" },
      B: { id: env.IRIS_ID_B ?? "", token: env.IRIS_TOKEN_B ?? "" },
    },
  });
}
