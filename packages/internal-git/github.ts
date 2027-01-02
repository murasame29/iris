import { isDeepStrictEqual as same } from "node:util";
import { snapshot, type Draft } from "./draft.ts";
import { approvedRefs, type Transport } from "./submission.ts";

type IO = {
  request(method: "GET" | "POST", path: string, signal: AbortSignal, body?: unknown): Promise<unknown>;
  publish(request: Parameters<Transport["createBranch"]>[0], signal: AbortSignal): Promise<"created" | "exists">;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("GitHub submission could not be confirmed");
}
function record(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

// Bind a transport to one consumed approval. Never forward instructions, diffs or logs to the PR body.
export function githubTransport(approved: Draft, io: IO): Transport {
  const d = snapshot(approved);
  check(d && /^[1-9][0-9]{0,15}$/.test(d.ownerId) && Number.isSafeInteger(Number(d.ownerId))
    && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/[a-z0-9_][a-z0-9._-]{0,99}$/i.test(d.repo)
    && !d.repo.includes("..") && !/\.git$/i.test(d.repo) && d.branch.length <= 160);
  const refs = approvedRefs(d);
  const branch = Object.freeze({ ...refs, onlyIfAbsent: true as const });
  const pull = Object.freeze({ ...refs, draft: true as const });
  const path = "/repos/" + d.repo;
  let login: string | undefined;
  let started = false, published = false, submitting = false;

  function actor(raw: unknown) {
    const user = record(raw);
    check(user.id === Number(refs.actorId) && user.type === "User" && typeof user.login === "string"
      && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i.test(user.login));
    login ??= user.login;
    check(login === user.login);
  }

  function repository(raw: unknown) {
    const repo = record(raw);
    check(repo.id === refs.repoId && repo.full_name === refs.repo);
    return repo;
  }

  async function inspect(signal: AbortSignal, withHead: boolean) {
    async function get(url: string) {
      signal.throwIfAborted();
      const result = await io.request("GET", url, signal);
      signal.throwIfAborted();
      return record(result);
    }
    actor(await get("/user"));
    const repo = repository(await get(path)), permissions = record(repo.permissions);
    const [owner, name] = refs.repo.split("/");
    check(record(repo.owner).login === owner && repo.name === name && repo.default_branch === refs.base
      && repo.private === false && repo.visibility === "public" && repo.fork === false
      && repo.archived === false && repo.disabled === false && permissions.pull === true && permissions.push === true);
    async function read(ref: string, sha: string) {
      const result = await get(path + "/git/ref/heads/" + ref);
      const commit = record(result.object);
      check(result.ref === "refs/heads/" + ref && commit.type === "commit" && commit.sha === sha);
    }
    await read(refs.base, refs.baseSha);
    if (withHead) await read(refs.head, refs.headSha);
    return refs;
  }

  return {
    async createBranch(input, signal) {
      check(!started && same(input, branch));
      started = true;
      await inspect(signal, false);
      signal.throwIfAborted();
      const status = await io.publish(branch, signal);
      signal.throwIfAborted();
      if (status === "exists") return "exists";
      check(status === "created");
      await inspect(signal, true);
      published = true;
      return { ...refs, created: true };
    },
    async readRefs(input, signal) {
      check(published && !submitting && same(input, refs));
      return inspect(signal, true);
    },
    async createDraft(input, signal) {
      check(published && !submitting && same(input, pull));
      submitting = true;
      await inspect(signal, true);
      signal.throwIfAborted();
      const result = record(await io.request("POST", path + "/pulls", signal, {
        base: refs.base, head: refs.head, draft: true, maintainer_can_modify: false,
        title: "Iris review " + refs.headSha.slice(0, 12),
        body: "Reviewed commit `" + refs.headSha + "` against `" + refs.baseSha + "`.\n\n" +
          "Iris checks passed (" + d.tests + "/" + d.tests + ").",
      }));
      signal.throwIfAborted();
      const number = result.number;
      check(result.state === "open" && result.draft === true && typeof number === "number"
        && Number.isSafeInteger(number) && number > 0 && result.html_url === "https://github.com/" + refs.repo + "/pull/" + number);
      actor(result.user);
      const base = record(result.base), head = record(result.head);
      repository(base.repo);
      repository(head.repo);
      check(base.ref === refs.base && base.sha === refs.baseSha && head.ref === refs.head && head.sha === refs.headSha);
      return { ...pull, number };
    },
  };
}
