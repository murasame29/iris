import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type Repository = {
  id: number; name: string; branch: string; sha: string; ownerId: string; canPush: boolean;
};

type Entry = { repo: Repository; namespaceId: number };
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

async function get(path: string, run: Read, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(Error());
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([stopped.promise, run(["api", "--hostname", "github.com", "--method", "GET",
      "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", path], signal)]);
    signal.throwIfAborted();
    if (typeof result !== "string" || Buffer.byteLength(result) > limit) throw Error();
    const data: unknown = JSON.parse(result);
    if (!object(data)) throw Error();
    return data;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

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
    if (old && (old.namespaceId !== owner.id || old.repo.id !== meta.id
        || old.repo.name !== canonical || old.repo.branch !== ref)) throw Error();

    // Resolve the branch explicitly, even if a tag has the same name.
    const head = await get(path + "/git/ref/heads/" + ref, run, signal);
    const commit = head.object;
    if (head.ref !== "refs/heads/" + ref || !object(commit) || commit.type !== "commit"
        || typeof commit.sha !== "string" || !/^[a-f0-9]{40}$/.test(commit.sha) || /^0+$/.test(commit.sha)) throw Error();

    return { namespaceId: owner.id, repo: Object.freeze({
      id: meta.id, name: canonical, branch: ref, sha: commit.sha, ownerId, canPush: permissions.push,
    }) };
  }

  async function scan(selected: string[], parent: AbortSignal, refresh: boolean) {
    const deadline = new AbortController();
    const signal = AbortSignal.any([parent, deadline.signal, closed.signal]);
    const timer = setTimeout(() => deadline.abort(), 30_000);
    try {
      const owner = await identify(signal);
      const entries = new Map<string, Entry>();
      for (const name of selected) entries.set(name, await inspect(name, owner, signal));
      // Each gh process resolves the active account independently.
      await identify(signal);
      signal.throwIfAborted();
      if (new Set([...entries.values()].map(item => item.repo.id)).size !== entries.size) throw Error();
      // Another first list may have established the pins while these requests were in flight.
      for (const [name, item] of entries) {
        const old = pins.get(name);
        if (old && (old.namespaceId !== item.namespaceId || old.repo.id !== item.repo.id
            || old.repo.name !== item.repo.name || old.repo.branch !== item.repo.branch)) throw Error();
      }
      if (refresh) for (const [name, entry] of entries) pins.set(name, entry);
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
    const entries = await scan(allowed, signal, true);
    if (closed.signal.aborted || signal.aborted) throw Error("GitHub repository access could not be verified");
    return [...entries.values()].map(item => item.repo);
  }

  async function current(repo: Repository, signal: AbortSignal) {
    try {
      const selected = allowed.find(name => pins.get(name)?.repo.id === repo.id);
      if (!selected || closed.signal.aborted || signal.aborted) return false;
      const prior = pins.get(selected)!;
      if (!same(prior.repo, repo)) return false;
      const fresh = (await scan([selected], signal, false)).get(selected)!;
      return !closed.signal.aborted && !signal.aborted && same(prior.repo, fresh.repo)
        && same(pins.get(selected)!.repo, fresh.repo) && same(repo, fresh.repo);
    } catch {
      return false;
    }
  }

  return { list, current };
}
