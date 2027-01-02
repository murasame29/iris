import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type Repository = {
  id: number; name: string; branch: string; sha: string; ownerId: string; canPush: boolean;
};

type Entry = { repo: Repository; namespaceId: number; namespaceType: "User" | "Organization" };
type Read = (args: string[], signal: AbortSignal) => Promise<string>;
const limit = 256 * 1024;
const execute = promisify(execFile);

const gh: Read = async (args, signal) => {
  // Use the local CLI login, never an environment token, repository context or debug configuration.
  const { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  const { stdout } = await execute("gh", args, {
    signal, cwd: "/", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: limit, encoding: "utf8",
    env: { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS,
      GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1" },
  });
  return stdout;
};

const account = (s: unknown): s is string => typeof s === "string" && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i.test(s);
const id = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function qualified(name: unknown): name is string {
  if (typeof name !== "string") return false;
  const parts = name.split("/");
  return parts.length === 2 && account(parts[0]) && /^[a-z0-9_.-]{1,100}$/i.test(parts[1])
    && parts[1] !== "." && parts[1] !== "..";
}
function branch(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && value !== "HEAD" && !value.includes("..")
    && value.split("/").every(part => /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(part)
      && !part.endsWith(".") && !part.endsWith(".lock"));
}

function same(a: Repository, b: Repository) {
  return a.id === b.id && a.name === b.name && a.branch === b.branch && a.sha === b.sha
    && a.ownerId === b.ownerId && a.canPush === b.canPush;
}

function get(path: string, run: Read, signal: AbortSignal) {
  return request(["api", "--hostname", "github.com", "--method", "GET",
    "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", path], run, signal);
}

async function request(args: string[], run: Read, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<void>();
  const abort = () => stopped.resolve();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([stopped.promise, run(args, signal)]);
    signal.throwIfAborted();
    if (typeof result !== "string" || Buffer.byteLength(result) > limit) throw Error();
    const data: unknown = JSON.parse(result);
    if (!object(data)) throw Error();
    return data;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Never interpolate a repository name into the operation. gh -f supplies raw string variables.
const currentQuery = `query IrisCurrent($owner: String!, $name: String!) {
  viewer { databaseId login }
  repository(owner: $owner, name: $name) {
    databaseId name nameWithOwner isPrivate visibility isArchived isDisabled isFork viewerPermission
    owner { __typename login ... on User { databaseId } ... on Organization { databaseId } }
    defaultBranchRef { name target { __typename ... on Commit { oid } } }
  }
}`;

export function githubCatalog(names: string[], run: Read = gh) {
  if (!Array.isArray(names) || names.length > 8 || !Array.from(names).every(qualified)
      || new Set(names.map(name => name.toLowerCase())).size !== names.length) {
    throw Error("Invalid GitHub repository configuration");
  }
  const allowed = [...names];
  const pins = new Map<string, Entry>();
  const closed = new AbortController();
  let actor: { id: number; login: string } | undefined;

  async function identify(signal: AbortSignal) {
    const user = await get("/user", run, signal);
    if (user.type !== "User" || !id(user.id) || !account(user.login)) throw Error();
    actor ??= { id: user.id, login: user.login };
    if (user.id !== actor.id || user.login !== actor.login) throw Error();
    return String(actor.id);
  }

  async function inspect(name: string, ownerId: string, signal: AbortSignal): Promise<Entry> {
    const path = "/repos/" + name;
    const meta = await get(path, run, signal);
    const { owner, permissions, default_branch: ref, full_name: canonical } = meta;
    if (!id(meta.id) || !qualified(canonical) || canonical.toLowerCase() !== name.toLowerCase()
        || !object(owner) || !id(owner.id) || !account(owner.login) || (owner.type !== "User" && owner.type !== "Organization")
        || typeof meta.name !== "string" || canonical !== owner.login + "/" + meta.name || !branch(ref)
        || meta.private !== false || meta.visibility !== "public" || meta.archived !== false
        || meta.disabled !== false || meta.fork !== false || !object(permissions)
        || permissions.pull !== true || typeof permissions.push !== "boolean") throw Error();

    const old = pins.get(name);
    if (old && (old.namespaceId !== owner.id || old.namespaceType !== owner.type || old.repo.id !== meta.id
        || old.repo.name !== canonical || old.repo.branch !== ref)) throw Error();

    // Resolve the branch explicitly, even if a tag has the same name.
    const head = await get(path + "/git/ref/heads/" + ref, run, signal);
    const commit = head.object;
    if (head.ref !== "refs/heads/" + ref || !object(commit) || commit.type !== "commit"
        || typeof commit.sha !== "string" || !/^[a-f0-9]{40}$/.test(commit.sha) || /^0+$/.test(commit.sha)) throw Error();

    return { namespaceId: owner.id, namespaceType: owner.type, repo: Object.freeze({
      id: meta.id, name: canonical, branch: ref, sha: commit.sha, ownerId, canPush: permissions.push,
    }) };
  }

  async function scan(parent: AbortSignal) {
    const deadline = new AbortController();
    const signal = AbortSignal.any([parent, deadline.signal, closed.signal]);
    const timer = setTimeout(() => deadline.abort(), 30_000);
    try {
      const owner = await identify(signal);
      const entries = new Map<string, Entry>();
      for (const name of allowed) entries.set(name, await inspect(name, owner, signal));
      // Each gh process resolves the active account independently.
      await identify(signal);
      signal.throwIfAborted();
      if (new Set([...entries.values()].map(item => item.repo.id)).size !== entries.size) throw Error();
      // Another first list may have established the pins while these requests were in flight.
      for (const [name, item] of entries) {
        const old = pins.get(name);
        if (old && (old.namespaceId !== item.namespaceId || old.namespaceType !== item.namespaceType
            || old.repo.id !== item.repo.id
            || old.repo.name !== item.repo.name || old.repo.branch !== item.repo.branch)) throw Error();
      }
      for (const [name, entry] of entries) pins.set(name, entry);
      return entries;
    } catch {
      if (!parent.aborted) closed.abort();
      throw Error("GitHub repository access could not be verified");
    } finally {
      clearTimeout(timer);
    }
  }

  async function list(signal: AbortSignal): Promise<Repository[]> {
    if (!allowed.length) return [];
    const entries = await scan(signal);
    if (closed.signal.aborted || signal.aborted) throw Error("GitHub repository access could not be verified");
    return [...entries.values()].map(item => item.repo);
  }

  async function current(repo: Repository, parent: AbortSignal) {
    if (!actor || !id(repo?.id) || closed.signal.aborted || parent.aborted) return false;
    const selected = allowed.find(name => pins.get(name)?.repo.id === repo.id);
    if (!selected) return false;
    const prior = pins.get(selected)!;
    if (!same(prior.repo, repo)) return false;
    const [owner, name] = prior.repo.name.split("/");
    const deadline = new AbortController();
    const signal = AbortSignal.any([parent, deadline.signal, closed.signal]);
    const timer = setTimeout(() => deadline.abort(), 10_000);
    try {
      const result = await request(["api", "graphql", "--hostname", "github.com", "--method", "POST",
        "-f", "query=" + currentQuery, "-f", "owner=" + owner, "-f", "name=" + name], run, signal);
      if (Object.hasOwn(result, "errors") || !object(result.data)) throw Error();
      const { viewer, repository: r } = result.data;
      if (!object(viewer) || viewer.databaseId !== actor.id || viewer.login !== actor.login
          || !object(r) || r.databaseId !== prior.repo.id || r.nameWithOwner !== prior.repo.name || r.name !== name
          || !object(r.owner) || r.owner.login !== owner || r.owner.databaseId !== prior.namespaceId
          || r.owner.__typename !== prior.namespaceType || r.isPrivate !== false || r.visibility !== "PUBLIC"
          || r.isArchived !== false || r.isDisabled !== false || r.isFork !== false) throw Error();
      const { defaultBranchRef: ref, viewerPermission: permission } = r;
      if (!object(ref) || ref.name !== prior.repo.branch || !object(ref.target) || ref.target.__typename !== "Commit"
          || typeof ref.target.oid !== "string" || !/^[a-f0-9]{40}$/.test(ref.target.oid) || /^0+$/.test(ref.target.oid)
          || typeof permission !== "string" || !["READ", "TRIAGE", "WRITE", "MAINTAIN", "ADMIN"].includes(permission)) throw Error();
      const canPush = ["WRITE", "MAINTAIN", "ADMIN"].includes(permission);
      // A moved HEAD or changed push access requires an explicit list refresh.
      signal.throwIfAborted();
      return ref.target.oid === prior.repo.sha && canPush === prior.repo.canPush
        && same(prior.repo, pins.get(selected)!.repo) && same(prior.repo, repo);
    } catch {
      if (!parent.aborted) closed.abort();
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return { list, current };
}
