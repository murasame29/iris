import { eligible } from "../../packages/internal-git/repository.ts";
import { CleanupError } from "../../poc/ci/isolated.ts";
import type { Report } from "../../poc/ci/verify.ts";
import { functional, type Flowers, type Stage } from "../../poc/flowers/runtime.ts";
import { containsCredential } from "../../poc/harness/kiro-edit.ts";
import type { Handler } from "./peer.ts";

export type Call = (method: string, body: unknown, signal: AbortSignal) => Promise<unknown>;
const cleanupMs = 180_000;
const cleanup = () => new CleanupError("Sandbox removal could not be confirmed");
const invalid = () => Error("Invalid or interrupted Sandbox operation");
const uid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const repo = (value: unknown): value is string => typeof value === "string" &&
  /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/(?!(?:\.|\.\.)$)[a-z0-9_.-]{1,100}$/i.test(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length <= 32768 &&
  value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= 32768 && !containsCredential(value);
const path = (value: unknown): value is string => typeof value === "string" && eligible(value) && !containsCredential(value);

function requireValid(value: unknown): asserts value {
  if (!value) throw invalid();
}
function fields(body: unknown, ...keys: string[]): asserts body is Record<string, unknown> {
  requireValid(body && typeof body === "object" && !Array.isArray(body) &&
    Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key)));
}

function report(value: unknown, id: string, sha: string, name: string, file: string): Report {
  fields(value, "sha", "runId", "tests", "passed", "exit", "status", "log");
  const tests = functional(name, file) ? 4 : 2;
  const { passed, status } = value;
  requireValid(value.sha === sha && value.runId === id && value.tests === tests && typeof passed === "number"
    && Number.isInteger(passed) && passed >= 0 && passed <= tests && value.exit === 0
    && status === (passed === tests ? "passed" : "failed") && Array.isArray(value.log) && value.log.length === 0);
  return { sha, runId: id, tests, passed, exit: 0, status: passed === tests ? "passed" : "failed", log: [] };
}

export function remoteFlowers(call: Call): Flowers {
  async function remove(uid: string) {
    try {
      requireValid(await call("sandbox.remove", { uid }, AbortSignal.timeout(cleanupMs)) === true);
    } catch { throw cleanup(); }
  }
  return {
    async prepare(signal) {
      requireValid(await call("sandbox.prepare", {}, signal) === true && !signal.aborted);
    },
    async create(stage, deadline, signal) {
      const remaining = deadline - Date.now();
      requireValid(!signal.aborted && Number.isSafeInteger(deadline) && remaining > 3000 && remaining <= 280_000);
      // Don't lose a late UID by abandoning the RPC when the Run is cancelled.
      let id: unknown;
      try { id = await call("sandbox.create", { stage, deadline }, AbortSignal.timeout(remaining + cleanupMs)); }
      catch { throw cleanup(); }
      if (!uid(id)) throw cleanup();
      if (signal.aborted || Date.now() >= deadline) {
        await remove(id);
        throw invalid();
      }
      return id;
    },
    async edit(uid, path, source, candidate, signal) {
      const result = await call("sandbox.edit", { uid, path, source, candidate }, signal);
      requireValid(!signal.aborted && result === candidate);
      return candidate;
    },
    async check(uid, stage, sha, name, path, source, signal) {
      const result = await call("sandbox.check", { uid, stage, sha, name, path, source }, signal);
      requireValid(!signal.aborted);
      return report(result, uid, sha, name, path);
    },
    remove,
  };
}

type Lease = {
  stage: Stage; deadline: number; timer: NodeJS.Timeout; used: boolean;
  work?: Promise<unknown>; removal?: Promise<void>;
};

export function localFlowers(runtime: Flowers, names: string[]): { handle: Handler; close(): Promise<void> } {
  requireValid(Array.isArray(names) && names.length > 0 && names.length <= 8 && Array.from(names).every(repo));
  const allowed = new Set(names.map(name => name.toLowerCase()));
  requireValid(allowed.size === names.length);
  const stop = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const leases = new Map<string, Lease>();
  const removed = new Set<string>();
  let prepared = false, preparing = false, creating = 0, unconfirmed = false;
  let closing: Promise<void> | undefined;

  // Cancellation and the controller's finally block can request the same removal.
  async function remove(id: string) {
    if (removed.has(id)) return;
    const lease = leases.get(id);
    if (!lease) throw cleanup();
    return lease.removal ??= (async () => {
      clearTimeout(lease.timer);
      await lease.work?.catch(() => {});
      try { await runtime.remove(id); }
      catch { lease.removal = undefined; throw cleanup(); }
      leases.delete(id);
      removed.add(id);
    })();
  }

  async function dispatch(method: string, body: unknown, parent: AbortSignal) {
    if (method === "sandbox.remove") {
      fields(body, "uid");
      requireValid(uid(body.uid));
      await remove(body.uid);
      return true;
    }
    const signal = AbortSignal.any([parent, stop.signal]);
    signal.throwIfAborted();
    if (method === "sandbox.prepare") {
      fields(body);
      requireValid(!preparing && !prepared);
      preparing = true;
      try {
        await runtime.prepare(signal);
        signal.throwIfAborted();
        prepared = true;
        return true;
      } finally { preparing = false; }
    }
    requireValid(prepared && !unconfirmed);
    if (method === "sandbox.create") {
      fields(body, "stage", "deadline");
      const { stage, deadline } = body;
      const now = Date.now();
      requireValid((stage === "edit" || stage === "baseline" || stage === "check") &&
        typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > now + 3000 && deadline <= now + 280_000);
      // A single live Run needs the editor, baseline and final verifier at most.
      requireValid(leases.size + creating < 3 && leases.size + creating + removed.size < 60);
      creating++;
      try {
        const until = AbortSignal.any([signal, AbortSignal.timeout(deadline - now)]);
        let id: string;
        try { id = await runtime.create(stage, deadline, until); }
        catch (error) { if (error instanceof CleanupError) unconfirmed = true; throw error; }
        if (!uid(id) || leases.has(id) || removed.has(id)) {
          unconfirmed = true;
          throw cleanup();
        }
        // A lost reply must not leave an unclaimed lease until the connection closes.
        const timer = setTimeout(() => { void remove(id).catch(() => {}); }, Math.max(0, deadline - Date.now()));
        timer.unref();
        leases.set(id, { stage, deadline, timer, used: false });
        if (until.aborted || Date.now() >= deadline) {
          await remove(id);
          throw invalid();
        }
        return id;
      } finally { creating--; }
    }
    if (method === "sandbox.edit") fields(body, "uid", "path", "source", "candidate");
    else if (method === "sandbox.check") fields(body, "uid", "stage", "sha", "name", "path", "source");
    else throw invalid();
    const { uid: id, path: file, source, stage, sha, name, candidate } = body;
    requireValid(uid(id) && path(file) && text(source));
    const lease = leases.get(id);
    const now = Date.now();
    requireValid(lease && !lease.used && !lease.removal && lease.deadline > now);
    const until = AbortSignal.any([signal, AbortSignal.timeout(lease.deadline - now)]);
    let invoke: () => Promise<unknown>;
    if (method === "sandbox.edit") {
      requireValid(lease.stage === "edit" && source && text(candidate) && candidate && candidate !== source);
      invoke = async () => {
        requireValid(await runtime.edit(id, file, source, candidate, until) === candidate);
        return candidate;
      };
    } else {
      requireValid((stage === "baseline" || stage === "check") && stage === lease.stage &&
        typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) && !/^0+$/.test(sha) &&
        repo(name) && allowed.has(name.toLowerCase()) && functional(name, file) === functional(name.toLowerCase(), file));
      invoke = async () => report(await runtime.check(id, stage, sha, name, file, source, until), id, sha, name, file);
    }
    lease.used = true;
    try {
      lease.work = invoke();
      const value = await lease.work;
      requireValid(!until.aborted && Date.now() < lease.deadline && !lease.removal);
      return value;
    } catch (error) {
      await remove(id);
      throw error;
    } finally { lease.work = undefined; }
  }

  const handle: Handler = async (method, body, signal) => {
    requireValid(!stop.signal.aborted);
    const work = Promise.resolve().then(() => dispatch(method, body, signal));
    pending.add(work);
    try { return await work; }
    catch (error) { throw error instanceof CleanupError ? cleanup() : invalid(); }
    finally { pending.delete(work); }
  };
  function close() {
    return closing ??= (async () => {
      stop.abort();
      await Promise.allSettled([...pending]);
      const results = await Promise.allSettled([...leases.keys()].map(remove));
      if (unconfirmed || results.some(result => result.status === "rejected")) throw cleanup();
    })();
  }
  return { handle, close };
}
