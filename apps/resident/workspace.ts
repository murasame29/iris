import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isHarnessRequest, type HarnessRequest } from "../../packages/harness/index.ts";
import { eligible, openRepository } from "../../packages/internal-git/repository.ts";
import { githubCatalog, type Repository } from "../../packages/repositories/github.ts";
import { singleEdit } from "../../poc/flowers/proposal.ts";
import { containsCredential, editPrompt, kiroEditor } from "../../poc/harness/kiro-edit.ts";
import { ollamaEditor } from "../../poc/harness/ollama-edit.ts";
import type { LiveDependencies, Workspace } from "../../poc/web/live.ts";
import type { Handler } from "./peer.ts";

type Call = (method: string, body: unknown, signal: AbortSignal) => Promise<unknown>;
type Git = Awaited<ReturnType<typeof openRepository>>;
type Local = {
  catalog: ReturnType<typeof githubCatalog>;
  open(repo: Repository, signal: AbortSignal): Promise<Git>;
  kiro: typeof kiroEditor;
  ollama: typeof kiroEditor;
};
type Position = { id: string; repoId: number; sha: string };
type Remote = Position & { path?: string; source?: string; proposal?: string };
type Model = Position & { ticket: string; path: string; sourceDigest: string; request: HarnessRequest;
  sandboxUid: string; deadline: number };
type Methods = {
  list: Record<string, never>; current: Repository; open: Repository;
  read: Position & { path: string }; commit: Position & { path: string; digest: string };
  review: Position; close: { id: string }; model: Model; authorize: { proof: string };
};

const denied = "Workspace operation denied";
function check(ok: unknown): asserts ok { if (!ok) throw Error(denied); }
function shape(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v) && !/^0+$/.test(v);
const uid = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9-]{1,128}$/.test(v);
const number = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function text(value: unknown, limit = 32 * 1024): asserts value is string {
  check(typeof value === "string" && value && value.isWellFormed() && !value.includes("\0")
    && Buffer.byteLength(value) <= limit && !containsCredential(value));
}
function files(value: unknown): asserts value is string[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= 8192 && new Set(value).size === value.length);
  for (const name of value) {
    text(name, 240);
    check(eligible(name));
  }
}
function repositories(value: unknown): asserts value is Repository[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= 8);
  for (const r of value) {
    shape(r, ["id", "name", "branch", "sha", "ownerId", "canPush"]);
    text(r.name, 140);
    text(r.branch, 255);
    check(number(r.id) && sha(r.sha) && typeof r.canPush === "boolean"
      && typeof r.ownerId === "string" && /^[1-9][0-9]{0,15}$/.test(r.ownerId) && r.ownerId === value[0].ownerId
      && /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(r.name) && !r.name.includes("..")
      && /^[a-z0-9][a-z0-9._\/-]*$/i.test(r.branch) && !r.branch.includes("..") && !r.branch.includes("//"));
  }
  check(new Set(value.map(r => r.id)).size === value.length);
}
function review(value: unknown, base: string, head: string): asserts value is ReturnType<Git["review"]> {
  shape(value, ["baseSha", "headSha", "patch"]);
  text(value.patch, 256 * 1024);
  check(value.baseSha === base && value.headSha === head && head !== base
    && value.patch.startsWith("diff --git ") && value.patch.endsWith("\n"));
}

type Open = {
  repo: Repository; git: Git; head: string; stop: AbortController;
  path?: string; read?: string; proposal?: string; busy?: Promise<void>;
};

// Only this end has credentials. No RPC can supply a URL, command, configuration or source for inference.
export function localTools(names: string[], kiro: boolean, call: Call,
  deps: Local = { catalog: githubCatalog(names), open: openRepository, kiro: kiroEditor, ollama: ollamaEditor }) {
  const lifetime = new AbortController();
  const configured = names.map(name => name.toLowerCase());
  const pinned = new Map<number, Repository>();
  const work = new Map<string, Open>();
  const pending = new Set<Promise<unknown>>();
  const tickets = new Set<string>();
  let listing = false, opening = 0, modeling = false;

  async function current(repo: Repository, signal: AbortSignal) {
    signal.throwIfAborted();
    if (await deps.catalog.current(repo, signal).catch(() => false) !== true && !signal.aborted) lifetime.abort();
    signal.throwIfAborted();
  }

  async function execute(method: string, body: unknown, parent: AbortSignal): Promise<unknown> {
    const signal = AbortSignal.any([lifetime.signal, parent]);
    // Cleanup remains available after revocation, even though all reads are disabled.
    if (method !== "tools.close") signal.throwIfAborted();
    if (method === "tools.list") {
      shape(body, []);
      check(!listing && !pinned.size);
      listing = true;
      try {
        const rows = await deps.catalog.list(signal);
        signal.throwIfAborted();
        repositories(rows);
        check(rows.length === configured.length && rows.every((r, i) => r.name.toLowerCase() === configured[i]));
        for (const row of rows) pinned.set(row.id, Object.freeze({ ...row }));
        return [...pinned.values()];
      } finally { listing = false; }
    }
    if (method === "tools.current" || method === "tools.open") {
      const repo = pinned.get((body as Repository)?.id);
      check(repo && isDeepStrictEqual(repo, body));
      if (method === "tools.current") { await current(repo, signal); return true; }
      check(work.size + opening < 20);
      opening++;
      let git: Git | undefined;
      try {
        await current(repo, signal);
        git = await deps.open(repo, signal);
        await current(repo, signal);
        files(git.files);
        const id = randomUUID();
        const result = { id, files: [...git.files] };
        work.set(id, { repo, git, head: repo.sha, stop: new AbortController() });
        git = undefined;
        return result;
      } finally { opening--; git?.close(); }
    }

    const id = (body as Position)?.id;
    const entry = work.get(id);
    check(entry);
    if (method === "tools.close") {
      shape(body, ["id"]);
      // A cancelled RPC returns before the driver has necessarily reaped its child.
      // Retire the handle first and acknowledge close only after local cleanup.
      work.delete(id);
      entry.stop.abort();
      await entry.busy;
      entry.git.close();
      return true;
    }
    const keys = ["id", "repoId", "sha"];
    const model = method === "tools.model";
    check(model || method === "tools.read" || method === "tools.commit" || method === "tools.review");
    if (method !== "tools.review") keys.push("path");
    if (model) keys.push("ticket", "sourceDigest", "request", "sandboxUid", "deadline");
    if (method === "tools.commit") keys.push("digest");
    shape(body, keys);
    const { git, repo, head } = entry;
    check(!entry.busy && body.repoId === repo.id && body.sha === head && (!model || !modeling));
    const until = AbortSignal.any([signal, entry.stop.signal]);
    const done = Promise.withResolvers<void>();
    entry.busy = done.promise;
    if (model) modeling = true;
    try {
      if (method === "tools.review") {
        await current(repo, until);
        const result = git.review(head);
        review(result, repo.sha, head);
        return result;
      }
      const path = body.path;
      check(typeof path === "string" && git.files.includes(path) && (!entry.path || path === entry.path));
      if (method === "tools.read") {
        await current(repo, until);
        const source = git.read(path);
        text(source);
        entry.path = path;
        entry.read = source;
        return source;
      }
      check(entry.path === path && entry.read !== undefined);
      if (method === "tools.commit") {
        const change = entry.proposal;
        check(change && body.digest === digest(change));
        await current(repo, until);
        entry.proposal = entry.read = undefined;
        const next = git.commit(head, path, change);
        check(sha(next) && next !== head && next !== repo.sha);
        return entry.head = next;
      }

      const { ticket, request, sandboxUid, deadline } = body;
      check(uid(ticket) && !tickets.has(ticket) && tickets.size < 20
        && uid(sandboxUid) && isHarnessRequest(request) && number(deadline)
        && deadline > Date.now() && deadline - Date.now() <= 250_000 && !entry.proposal);
      const { harness, instruction } = request;
      check(harness === "ollama" || (harness === "kiro-cli" && kiro === true));
      const source = git.read(path);
      check(source === entry.read && digest(source) === body.sourceDigest);
      editPrompt({ path, source }, instruction);
      tickets.add(ticket); // Never replay a turn after an ambiguous result.
      const proof = digest(JSON.stringify(body));
      const active = AbortSignal.any([until, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
      await current(repo, active);
      entry.read = undefined;
      let asked = false, authorized = false;
      const driver = (harness === "kiro-cli" ? deps.kiro : deps.ollama)({ path, source }, async s => {
        if (asked || active.aborted || s.aborted || Date.now() >= deadline) return false;
        asked = true;
        const guard = AbortSignal.any([active, s]);
        await current(repo, guard);
        const ok = await call("tools.authorize", { proof }, guard);
        return authorized = ok === true && !guard.aborted && Date.now() < deadline;
      });
      check(driver.billing === (harness === "kiro-cli" ? "included" : "offline"));
      const proposal = await driver.run({ harness, instruction, sandboxUid, sha: head, deadline, signal: active, reviewing() {} });
      check(authorized && proposal.kind === "replacement" && !active.aborted && Date.now() < deadline);
      singleEdit(source, proposal.text);
      await current(repo, active);
      entry.read = source;
      entry.proposal = proposal.text;
      return { kind: "replacement", text: proposal.text };
    } finally {
      entry.busy = undefined;
      if (model) modeling = false;
      done.resolve();
    }
  }

  const handle: Handler = async (method, body, signal) => {
    const job = execute(method, body, signal);
    pending.add(job);
    try { return await job; }
    catch { throw Error(denied); }
    finally { pending.delete(job); }
  };
  async function close() {
    lifetime.abort();
    await Promise.allSettled([...pending]);
    const results = await Promise.allSettled([...work.values()].map(async entry => entry.git.close()));
    work.clear();
    if (results.some(r => r.status === "rejected")) throw Error(denied);
  }
  return { handle, close };
}

export function remoteTools(call: Call, signal: AbortSignal): { handle: Handler; deps: LiveDependencies } {
  const work = new WeakMap<Workspace, Remote>();
  let pending: { proof: string; authorize: Parameters<typeof kiroEditor>[1]; until: AbortSignal;
    asked: boolean; granted: boolean } | undefined;

  async function send<K extends keyof Methods>(op: K, body: Methods[K], parent = signal) {
    const until = AbortSignal.any([signal, parent]);
    try {
      until.throwIfAborted();
      const response = await call("tools." + op, body, until);
      until.throwIfAborted();
      return response;
    } catch { throw Error(denied); }
  }

  const handle: Handler = async (method, body, parent) => {
    shape(body, ["proof"]);
    const gate = pending;
    check(method === "tools.authorize" && gate && !gate.asked && body.proof === gate.proof);
    gate.asked = true;
    const until = AbortSignal.any([gate.until, parent, signal]);
    try {
      return gate.granted = !until.aborted && await gate.authorize(until) === true && !until.aborted && pending === gate;
    } catch { return false; }
  };

  const editor = (harness: "kiro-cli" | "ollama"): LiveDependencies["kiro"] => ({ workspace, path, source }, authorize) => ({
    billing: harness === "kiro-cli" ? "included" : "offline",
    async run(input) {
      const item = work.get(workspace);
      check(!pending && item && item.path === path && item.source === source && item.sha === input.sha
        && input.harness === harness && !item.proposal && uid(input.sandboxUid) && number(input.deadline)
        && input.deadline > Date.now() && input.deadline - Date.now() <= 250_000);
      editPrompt({ path, source }, input.instruction);
      const until = AbortSignal.any([input.signal, signal, AbortSignal.timeout(Math.max(0, input.deadline - Date.now()))]);
      const body: Model = { id: item.id, repoId: item.repoId, sha: item.sha, path, ticket: randomUUID(), sourceDigest: digest(source),
        sandboxUid: input.sandboxUid, deadline: input.deadline, request: { harness, instruction: input.instruction } };
      // One callback, bound to this entire request. No callback or file data goes on the return path.
      const gate = pending = { proof: digest(JSON.stringify(body)), authorize, until, asked: false, granted: false };
      try {
        const proposal = await send("model", body, until);
        shape(proposal, ["kind", "text"]);
        check(gate.granted && work.get(workspace) === item && item.sha === input.sha && !until.aborted
          && Date.now() < input.deadline && proposal.kind === "replacement");
        text(proposal.text);
        singleEdit(source, proposal.text);
        item.proposal = proposal.text;
        return { kind: "replacement", text: proposal.text };
      } finally { pending = undefined; }
    },
  });

  const deps: LiveDependencies = {
    catalog: {
      async list(s) {
        const repos = await send("list", {}, s);
        repositories(repos);
        return repos.map(r => Object.freeze({ ...r }));
      },
      async current(repo, s) {
        try { return await send("current", repo, s) === true; } catch { return false; }
      },
    },
    async open(repo, s) {
      const result = await send("open", repo, s);
      shape(result, ["id", "files"]);
      check(uid(result.id));
      files(result.files);
      const id = result.id, repoId = repo.id;
      const item: Remote = { id, repoId, sha: repo.sha };
      const workspace: Workspace = {
        files: [...result.files],
        async read(path) {
          check(work.has(workspace) && workspace.files.includes(path) && (!item.path || item.path === path));
          const source = await send("read", { id, repoId, sha: item.sha, path });
          text(source);
          item.path = path;
          item.source = source;
          return source;
        },
        async commit(head, path, candidate) {
          check(work.has(workspace) && head === item.sha && item.path === path && item.proposal === candidate && !!candidate);
          const next = await send("commit", { id, repoId, sha: head, path, digest: digest(candidate) });
          check(sha(next) && next !== head && next !== repo.sha);
          item.source = item.proposal = undefined;
          return item.sha = next;
        },
        async review(head) {
          check(work.has(workspace) && head === item.sha && head !== repo.sha);
          const result = await send("review", { id, repoId, sha: head });
          review(result, repo.sha, head);
          return result;
        },
        async close() {
          // A disconnected operator independently drains all local workspaces.
          if (work.delete(workspace) && !signal.aborted) check(await send("close", { id }) === true);
        },
      };
      work.set(workspace, item);
      return workspace;
    },
    kiro: editor("kiro-cli"), ollama: editor("ollama"),
    async check() { throw Error("Flowers grading required"); },
  };
  return { handle, deps };
}
