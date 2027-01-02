import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isHarnessRequest, type HarnessRequest } from "../../packages/harness/index.ts";
import { matches, snapshot, type Checks, type Current, type Draft } from "../../packages/internal-git/draft.ts";
import type { submitGitHub } from "../../packages/internal-git/publish.ts";
import { eligible, openRepository } from "../../packages/internal-git/repository.ts";
import { approvedRefs, type Submission } from "../../packages/internal-git/submission.ts";
import { githubCatalog, type Repository } from "../../packages/repositories/github.ts";
import { goalStep, kiroGoalEditor, type GoalProgress, type Observe } from "../../poc/harness/goal.ts";
import { remainingEnglish, wholeEnglish } from "../../poc/harness/english.ts";
import { sandboxEdit, singleEdit } from "../../poc/flowers/proposal.ts";
import { functional, workflowSha } from "../../poc/flowers/runtime.ts";
import { containsCredential, editPrompt, kiroEditor } from "../../poc/harness/kiro-edit.ts";
import { ollamaEditor } from "../../poc/harness/ollama-edit.ts";
import type { LiveDependencies, Workspace } from "../../poc/web/live.ts";
import type { Handler } from "./peer.ts";

type Call = (method: string, body: unknown, signal: AbortSignal) => Promise<unknown>;
type Git = Awaited<ReturnType<typeof openRepository>>;
type Publisher = { submit: typeof submitGitHub; credential: Parameters<typeof submitGitHub>[0]["credential"] };
type Local = {
  catalog: ReturnType<typeof githubCatalog>;
  open(repo: Repository, signal: AbortSignal): Promise<Git>;
  kiro: typeof kiroEditor;
  goal?: typeof kiroGoalEditor;
  ollama: typeof kiroEditor;
};
type Position = { id: string; repoId: number; sha: string };
type Remote = Position & { repo: Repository; path?: string; source?: string; proposal?: string };
type Publication = Position & { path: string; ticket: string; draft: Draft };
type Model = Position & { goal?: true; ticket: string; path: string; sourceDigest: string; request: HarnessRequest;
  sandboxUid: string; deadline: number };
type Methods = {
  list: Record<string, never>; current: Repository; open: Repository;
  read: Position & { path: string }; commit: Position & { path: string; digest: string };
  review: Position; close: { id: string }; model: Model; authorize: { proof: string };
  publish: Publication;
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

function approved(value: unknown, repo: Repository, head: string, path: string) {
  const d = snapshot(value as Draft);
  check(d && isDeepStrictEqual(d, value) && repo.canPush && d.ownerId === repo.ownerId
    && d.repoId === repo.id && d.repo === repo.name && d.branch === repo.branch && d.baseSha === repo.sha
    && d.sha === head && d.attempt === 1 && d.workflowSha === workflowSha && d.tests === (functional(repo.name, path) ? 4 : 2));
  return d;
}

function outcome(value: unknown, draft: Draft, confirmations: number): Submission {
  const status = (value as Submission)?.status;
  if (status === "denied" || status === "cancelled") {
    shape(value, ["status"]);
    return { status };
  }
  const { head } = approvedRefs(draft);
  shape(value, status === "created" ? ["status", "head", "number"] : ["status", "head"]);
  check(value.head === head && confirmations >= 2);
  if (status === "created") {
    check(confirmations === 4 && number(value.number));
    return { status, head, number: value.number };
  }
  check(status === "branch_exists" || status === "branch_unknown" || status === "branch_only" || status === "draft_unknown");
  return { status, head };
}

type Open = {
  repo: Repository; git: Git; head: string; stop: AbortController;
  path?: string; read?: string; proposal?: string; busy?: Promise<void>;
  submitted?: string; verifying?: boolean;
};

// Only this end has credentials. No RPC can supply a URL, command, configuration or source for inference.
export function localTools(names: string[], kiro: boolean, call: Call,
  deps: Local = { catalog: githubCatalog(names), open: openRepository, kiro: kiroEditor, goal: kiroGoalEditor, ollama: ollamaEditor },
  publisher?: Publisher) {
  check(!publisher || names.length === 1);
  const lifetime = new AbortController();
  const configured = names.map(name => name.toLowerCase());
  const pinned = new Map<number, Repository>();
  const work = new Map<string, Open>();
  const pending = new Set<Promise<unknown>>();
  const tickets = new Set<string>();
  const submissions = new Set<string>();
  let listing = false, opening = 0, modeling = false;

  async function current(repo: Repository, signal: AbortSignal) {
    signal.throwIfAborted();
    if (await deps.catalog.current(repo, signal).catch(() => false) !== true && !signal.aborted) lifetime.abort();
    signal.throwIfAborted();
  }

  async function publish(entry: Open, body: Publication, parent: AbortSignal) {
    const { git, repo, head } = entry;
    const { ticket, path } = body;
    check(publisher && uid(ticket) && entry.path === path && !entry.proposal && entry.submitted !== head);
    const draft = approved(body.draft, repo, head, path);
    check(!submissions.has(draft.runId) && submissions.size < 20);
    submissions.add(draft.runId);
    entry.submitted = head;
    const approvalId = "publish-" + draft.runId;
    const proof = digest(JSON.stringify(body));
    const signal = AbortSignal.any([parent, AbortSignal.timeout(125_000)]);
    let reserved = false, consumed = false, requested = false, confirmations = 0;
    // The initial reservation and every pre-write check must reach the same live server-side gate.
    async function verify(until: AbortSignal) {
      until.throwIfAborted();
      const sequence = confirmations + 1;
      check(!entry.verifying && sequence <= 4);
      entry.verifying = true;
      try {
        const response = await call("tools.verifyPublication", { proof, sequence }, until);
        shape(response, ["proof", "sequence", "current"]);
        const live = response.current as Current;
        check(response.proof === proof && response.sequence === sequence && !until.aborted && matches(draft, live));
        confirmations = sequence;
        return live;
      } finally { entry.verifying = false; }
    }
    await current(repo, signal);
    review(git.review(head), repo.sha, head);
    const result = await publisher.submit({
      workspace: git,
      async consumePublication(id, actor, s) {
        if (reserved || id !== approvalId || actor !== draft.ownerId) return;
        reserved = true;
        await verify(AbortSignal.any([signal, s]));
        consumed = true;
        return { action: "publish-draft", draft };
      },
      async credential(actor, s) {
        check(consumed && !requested && actor === draft.ownerId);
        requested = true;
        const until = AbortSignal.any([signal, s]);
        until.throwIfAborted();
        return publisher.credential(actor, until);
      },
      checks: {
        async canWrite(d) {
          check(requested && isDeepStrictEqual(d, draft));
          await current(repo, signal);
          return true;
        },
        async current(d) {
          check(requested && isDeepStrictEqual(d, draft));
          return verify(signal);
        },
      },
    }, draft, approvalId, draft.ownerId, signal);
    signal.throwIfAborted();
    return outcome(result, draft, confirmations);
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
    const publishing = method === "tools.publish";
    check(model || publishing || method === "tools.read" || method === "tools.commit" || method === "tools.review");
    if (method !== "tools.review") keys.push("path");
    if (publishing) keys.push("ticket", "draft");
    const guided = model && Object.hasOwn(body as object, "goal");
    if (model) keys.push("ticket", "sourceDigest", "request", "sandboxUid", "deadline", ...(guided ? ["goal"] : []));
    if (method === "tools.commit") keys.push("digest");
    shape(body, keys);
    const { git, repo, head } = entry;
    check(body.repoId === repo.id && body.sha === head && (!model || !modeling));
    const until = AbortSignal.any([signal, entry.stop.signal]);
    // The resident's evidence check reads this very workspace. No mutation may re-enter.
    if (method === "tools.review" && entry.verifying) {
      await current(repo, until);
      check(entry.verifying && entry.head === head);
      const result = git.review(head);
      review(result, repo.sha, head);
      return result;
    }
    check(!entry.busy);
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
      if (publishing) return await publish(entry, body as Publication, until);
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
      check(!guided || (body.goal === true && harness === "kiro-cli" && !!deps.goal));
      const source = git.read(path);
      check(source === entry.read && digest(source) === body.sourceDigest);
      editPrompt({ path, source }, instruction);
      tickets.add(ticket); // Never replay a turn after an ambiguous result.
      const proof = digest(JSON.stringify(body));
      const active = AbortSignal.any([until, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
      await current(repo, active);
      entry.read = undefined;
      let progress: GoalProgress | undefined, previous: GoalProgress | undefined;
      let asked = false, authorized = false;
      const permit = async (s: AbortSignal) => {
        if (asked || active.aborted || s.aborted || Date.now() >= deadline) return false;
        asked = true;
        authorized = false;
        if (guided) previous = goalStep(progress, previous);
        const guard = AbortSignal.any([active, s]);
        await current(repo, guard);
        const ok = await call("tools.authorize", { proof, ...(guided && { progress: previous }) }, guard);
        return authorized = ok === true && !guard.aborted && Date.now() < deadline;
      };
      const driver = guided ? deps.goal!({ path, source }, permit, step => {
        progress = step;
        asked = false;
      }) : (harness === "kiro-cli" ? deps.kiro : deps.ollama)({ path, source }, permit);
      check(driver.billing === (harness === "kiro-cli" ? "included" : "offline"));
      const proposal = await driver.run({ harness, instruction, sandboxUid, sha: head, deadline, signal: active, reviewing() {} });
      check(authorized && proposal.kind === "replacement" && !active.aborted && Date.now() < deadline);
      if (guided) {
        progress = goalStep(progress, previous, true);
        check(progress.stage === "met");
        sandboxEdit(source, proposal.text);
      } else singleEdit(source, proposal.text);
      if (guided && wholeEnglish(path, instruction)) check(!remainingEnglish(source, proposal.text).length);
      await current(repo, active);
      entry.read = source;
      entry.proposal = proposal.text;
      return { kind: "replacement", text: proposal.text, ...(guided && { progress }) };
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

export function remoteTools(call: Call, signal: AbortSignal, allowDraftPR = false): { handle: Handler; deps: LiveDependencies } {
  const work = new WeakMap<Workspace, Remote>();
  const submitted = new Set<string>();
  let publication: { proof: string; draft: Draft; checks: Checks; until: AbortSignal; confirmations: number;
    checking: boolean; failed: boolean } | undefined;
  type Gate = { proof: string; authorize: Parameters<typeof kiroEditor>[1]; until: AbortSignal;
    asked: boolean; granted: boolean; observe?: Observe; progress?: GoalProgress };
  let pending: Gate | undefined;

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
    if (method === "tools.verifyPublication") {
      shape(body, ["proof", "sequence"]);
      const gate = publication;
      check(gate && !gate.checking && !gate.failed && body.proof === gate.proof
        && body.sequence === gate.confirmations + 1 && body.sequence <= 4);
      const until = AbortSignal.any([parent, signal, gate.until]);
      gate.checking = true;
      try {
        until.throwIfAborted();
        check(await gate.checks.canWrite(gate.draft) === true && !until.aborted);
        const current = await gate.checks.current(gate.draft);
        check(current && matches(gate.draft, current) && !until.aborted && publication === gate);
        return { proof: gate.proof, sequence: ++gate.confirmations, current };
      } catch { gate.failed = true; throw Error(denied); }
      finally { gate.checking = false; }
    }
    const gate = pending;
    shape(body, gate?.observe ? ["proof", "progress"] : ["proof"]);
    check(method === "tools.authorize" && gate && !gate.asked && body.proof === gate.proof);
    gate.asked = true;
    gate.granted = false;
    const until = AbortSignal.any([gate.until, parent, signal]);
    try {
      const step = gate.observe ? goalStep(body.progress, gate.progress) : undefined;
      gate.granted = !until.aborted && await gate.authorize(until) === true && !until.aborted && pending === gate;
      if (gate.granted && step) {
        gate.progress = step;
        gate.observe!(step);
        gate.asked = false;
      }
      return gate.granted;
    } catch { return false; }
  };

  const editor = (harness: "kiro-cli" | "ollama"): LiveDependencies["kiro"] => ({ workspace, path, source }, authorize, observe) => ({
    billing: harness === "kiro-cli" ? "included" : "offline",
    async run(input) {
      const item = work.get(workspace);
      check(!pending && item && item.path === path && item.source === source && item.sha === input.sha
        && input.harness === harness && !item.proposal && uid(input.sandboxUid) && number(input.deadline)
        && input.deadline > Date.now() && input.deadline - Date.now() <= 250_000);
      editPrompt({ path, source }, input.instruction);
      const until = AbortSignal.any([input.signal, signal, AbortSignal.timeout(Math.max(0, input.deadline - Date.now()))]);
      check(!observe || harness === "kiro-cli");
      const body: Model = { ...(observe && { goal: true }), id: item.id, repoId: item.repoId, sha: item.sha, path, ticket: randomUUID(), sourceDigest: digest(source),
        sandboxUid: input.sandboxUid, deadline: input.deadline, request: { harness, instruction: input.instruction } };
      // Each round trips through the live Run's authorization gate, bound to this request and turn.
      const gate: Gate = { proof: digest(JSON.stringify(body)), authorize, until, asked: false, granted: false, observe };
      pending = gate;
      try {
        const proposal = await send("model", body, until);
        shape(proposal, observe ? ["kind", "text", "progress"] : ["kind", "text"]);
        check(gate.granted && work.get(workspace) === item && item.sha === input.sha && !until.aborted
          && Date.now() < input.deadline && proposal.kind === "replacement");
        text(proposal.text);
        if (observe) {
          const final = goalStep(proposal.progress, gate.progress, true);
          check(final.stage === "met");
          sandboxEdit(source, proposal.text);
          if (wholeEnglish(path, input.instruction)) check(!remainingEnglish(source, proposal.text).length);
          observe(final);
        } else singleEdit(source, proposal.text);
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
      const item: Remote = { id, repoId, sha: repo.sha, repo: Object.freeze({ ...repo }) };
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
  if (allowDraftPR === true) deps.publish = async (workspace, expected, checks, parent) => {
    const item = work.get(workspace);
    if (!item?.path || item.proposal || publication || submitted.has(expected.runId) || submitted.size >= 20) {
      return { status: "denied" };
    }
    const draft = approved(expected, item.repo, item.sha, item.path);
    const { head } = approvedRefs(draft);
    const body: Publication = { id: item.id, repoId: item.repoId, sha: item.sha, path: item.path, ticket: randomUUID(), draft };
    const until = AbortSignal.any([signal, parent, AbortSignal.timeout(130_000)]);
    submitted.add(draft.runId);
    if (until.aborted) return { status: "draft_unknown", head };
    const gate = publication = { proof: digest(JSON.stringify(body)), draft, checks, until,
      confirmations: 0, checking: false, failed: false };
    try {
      const result = await send("publish", body, until);
      check(work.get(workspace) === item && item.sha === draft.sha && !gate.checking && !until.aborted);
      return outcome(result, draft, gate.confirmations);
    } catch {
      // A lost response can follow either write. The journal must never imply a safe retry.
      return { status: "draft_unknown", head };
    } finally { publication = undefined; }
  };
  return { handle, deps };
}
