import { readFileSync } from "node:fs";

export const fixture = readFileSync(new URL("../../fixtures/add/add.js", import.meta.url), "utf8");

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

// This probe accepts only two explicitly configured GitHub App user tokens.
// Never fall back to gh, an installation token, or the operator's credentials.
export function github(settings: Settings, send: Send = fetch): Read {
  const { repo, ref, users } = settings;
  if (!/^[a-z\d-]+\/[a-z\d_][a-z\d._-]*$/i.test(repo) || !/^[a-f0-9]{40}$/.test(ref)
      || users.A.id === users.B.id || users.A.token === users.B.token
      || ![users.A, users.B].every(u => /^[1-9]\d*$/.test(u.id) && /^ghu_[a-zA-Z0-9_]+$/.test(u.token))) {
    throw new Error("Check the private fixture repo, base SHA and both GitHub App test identities.");
  }
  return async actor => {
    const user = users[actor];
    const get = (path: string, accept = "application/vnd.github+json") =>
      send("https://api.github.com" + path, {
        method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
        headers: { Authorization: "Bearer " + user.token, Accept: accept, "X-GitHub-Api-Version": "2026-03-10" },
      });
    try {
      const me = await get("/user");
      if (me.status !== 200) return failure(me.status, false);
      if (String((await me.json()).id) !== user.id) return { ok: false, reason: "reauthenticate" };

      const path = "/repos/" + repo;
      const response = await get(path);
      if (response.status !== 200) return failure(response.status, true);
      const info = await response.json();
      if (info.private !== true || info.full_name?.toLowerCase() !== repo.toLowerCase()
          || info.permissions?.pull !== true || info.permissions?.push !== false) {
        return { ok: false, reason: "unexpected_fixture" };
      }

      // Repository metadata alone does not establish Contents access.
      const raw = await get(path + "/contents/add.js?ref=" + ref, "application/vnd.github.raw+json");
      if (raw.status !== 200) return failure(raw.status, true);
      const file = await raw.text();
      return file === fixture ? { ok: true, file } : { ok: false, reason: "unexpected_fixture" };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  };
}

function failure(status: number, resource: boolean): ReadResult {
  if (status === 401) return { ok: false, reason: "reauthenticate" };
  // A 403 may indicate rate limiting. Do not count it as a successful revocation test.
  if (resource && status === 404) return { ok: false, reason: "no_access" };
  return { ok: false, reason: "unavailable" };
}

export function githubFromEnv(): Read {
  const env = process.env;
  return github({
    repo: env.IRIS_TEST_REPO ?? "", ref: env.IRIS_TEST_SHA ?? "",
    users: {
      A: { id: env.IRIS_ID_A ?? "", token: env.IRIS_TOKEN_A ?? "" },
      B: { id: env.IRIS_ID_B ?? "", token: env.IRIS_TOKEN_B ?? "" },
    },
  });
}
