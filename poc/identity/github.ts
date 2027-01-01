import { readFileSync } from "node:fs";

export const fixture = readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8");
// The deterministic bundle produced by poc/fixture/export.ts. Never resolve a floating branch.
export const fixtureSha = "9f0ca5e58f04ec765c0dba574806e34e365fafe5";

export type Actor = "A" | "B";
export type Failure = "no_access" | "reauthenticate" | "unavailable" | "unexpected_fixture";
export type ReadResult = { ok: true; file: string } | { ok: false; reason: Failure };
export type Read = (actor: Actor) => Promise<ReadResult>;

type Settings = {
  repo: string;
  ref: string;
  users: Record<Actor, { id: string; token: string }>;
};
type Send = (url: string, options: RequestInit) => Promise<Response>;
type Denied = Extract<ReadResult, { ok: false }>;
const unexpected = { ok: false, reason: "unexpected_fixture" } as const;
const reauthenticate = { ok: false, reason: "reauthenticate" } as const;

function failure(status: number, resource = false): Denied {
  if (status === 401) return reauthenticate;
  // A 403 may indicate rate limiting. Do not count it as a successful revocation test.
  if (resource && status === 404) return { ok: false, reason: "no_access" };
  return { ok: false, reason: "unavailable" };
}

// Never fall back to gh, an installation token, or the operator's credentials.
export function github({ repo, ref, users }: Settings, send: Send = fetch): Read {
  const ids = { A: users.A.id, B: users.B.id };
  if (!/^[a-z\d-]+\/[a-z\d_][a-z\d._-]*$/i.test(repo) || !/^[a-f0-9]{40}$/.test(ref)
      || (ids.A && ids.A === ids.B) || users.A.token === users.B.token
      || ![users.A, users.B].every(u => (u.id === "" || /^[1-9]\d*$/.test(u.id))
        && /^ghu_[a-zA-Z0-9_]+$/.test(u.token))) {
    throw new Error("Check the private fixture repo, base SHA and both GitHub App test identities.");
  }

  function get(actor: Actor, path: string, accept = "application/vnd.github+json") {
    return send("https://api.github.com" + path, {
      method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + users[actor].token, Accept: accept, "X-GitHub-Api-Version": "2026-03-10" },
    });
  }

  async function identify(actor: Actor): Promise<Denied | undefined> {
    const me = await get(actor, "/user");
    if (me.status !== 200) return failure(me.status);
    const { id } = await me.json();
    if (!Number.isSafeInteger(id) || id <= 0 || (ids[actor] && ids[actor] !== String(id))) return reauthenticate;
    ids[actor] = String(id);
    if (ids.A === ids.B) return reauthenticate;
  }

  // One setup check per pair. Never use A's token to inspect B's repositories.
  async function prerequisites(): Promise<Denied | undefined> {
    const invalid = await identify("A") ?? await identify("B");
    if (invalid) return invalid;
    let appId: number | undefined;
    for (const actor of ["A", "B"] as const) {
      const response = await get(actor, "/user/installations?per_page=100");
      if (response.status !== 200) return failure(response.status);
      const { installations, total_count } = await response.json();
      if (!Array.isArray(installations) || installations.length !== total_count) return unexpected;
      if (actor === "A") {
        const owner = repo.split("/")[0].toLowerCase();
        const matches = installations.filter(i => i.account?.login?.toLowerCase() === owner);
        const app = matches[0];
        if (matches.length !== 1 || app.account.type !== "Organization" || app.repository_selection !== "selected"
            || app.suspended_at !== null || !Number.isSafeInteger(app.app_id) || app.app_id <= 0
            || app.permissions?.contents !== "read" || app.permissions.metadata !== "read"
            || Object.values(app.permissions).some(permission => permission !== "read")) return unexpected;
        appId = app.app_id;
      } else if (total_count === 0) {
        console.warn("B の一覧は空です。同じ検証用 App で発行したトークンかは発行元で確認してください。");
      }
      if (installations.some(i => i.app_id !== appId)) return unexpected;
    }
  }

  let setup: Promise<Denied | undefined> | undefined;
  return async actor => {
    try {
      // The first call verifies both accounts. Every later call revalidates its own actor.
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
      const permissions = info.permissions;
      if (info.private !== true || (info.visibility !== undefined && info.visibility !== "private")
          || info.full_name?.toLowerCase() !== repo.toLowerCase()
          || permissions?.pull !== true || permissions.push !== false
          || permissions.admin || permissions.maintain || permissions.triage) return unexpected;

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
