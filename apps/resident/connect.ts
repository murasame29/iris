import { execFile, spawn } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { flowersRuntime, context } from "../../poc/flowers/runtime.ts";
import { host } from "../../poc/web/http.ts";
import { localFlowers } from "./adapter.ts";
import { publication } from "./credentials.ts";
import { identity } from "./identity.ts";
import { peer, type Handler } from "./peer.ts";
import { localTools } from "./workspace.ts";

const exec = promisify(execFile);
const args = ["--context=" + context, "-n", "iris"];
// Pin both artifacts outside the cluster before granting access to the operator's tools.
const revision = "6d342b03cf8c7ee84a86d9aa4cbac2aee768a530";
const digest = "sha256:173923a71b3fc9a9da13fe54d95d54b4df6591568f182f17ef0d5bc46ea00b72";
const environment = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: process.env.KUBECONFIG, LANG: "C" });

async function target(signal: AbortSignal) {
  const { stdout } = await exec("kubectl", [...args, "--request-timeout=12s", "get",
    "deployment.apps,replicaset.apps,pods", "-l", "app.kubernetes.io/name=iris-resident", "-o", "json"],
    { env: environment(), signal, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" });
  const result = identity(JSON.parse(stdout).items);
  if (result.revision !== revision || result.digest !== digest) throw Error("Unexpected resident release");
  return result;
}

function child(command: string[], lost: () => void) {
  const proc = spawn("kubectl", [...args, ...command], {
    env: environment(), stdio: ["pipe", "pipe", "ignore"], detached: true,
  });
  const reap = () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); };
  process.once("exit", reap);
  proc.on("error", lost);
  proc.stdout.on("error", lost);
  proc.stdin.on("error", lost);
  proc.once("exit", lost);
  const closed = new Promise<void>(resolve => proc.once("close", () => {
    process.off("exit", reap);
    lost();
    resolve();
  }));
  return { proc, async stop() { reap(); await closed; } };
}

async function forward(pod: string, lifetime: AbortSignal, lost: () => void) {
  const tunnel = child(["port-forward", "--address=127.0.0.1", "pod/" + pod, "4317:4317"], lost);
  const until = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
  const ready = Promise.withResolvers<void>();
  const fail = () => ready.reject(Error());
  let line = "";
  function read(chunk: Buffer) {
    line += chunk.toString("utf8");
    if (line.length > 256) return fail();
    if (!line.includes("\n")) return;
    tunnel.proc.stdout.off("data", read).resume();
    if (line.split("\n")[0].trimEnd() === "Forwarding from 127.0.0.1:4317 -> 4317") ready.resolve();
    else fail();
  }
  until.addEventListener("abort", fail, { once: true });
  tunnel.proc.stdout.on("data", read);
  try {
    until.throwIfAborted();
    await ready.promise;
    return tunnel;
  } catch { await tunnel.stop(); throw Error(); }
  finally { until.removeEventListener("abort", fail); }
}

type Options = { context?: string; names: string[]; kiro: boolean; allowDraftPR?: boolean; signal: AbortSignal };

const destination = (name: string) =>
  /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/[a-z0-9_][a-z0-9._-]{0,99}$/i.test(name)
  && !name.includes("..") && !/\.git$/i.test(name);

export function operatorOptions(argv: string[]) {
  const [option, selected, ...args] = argv;
  const flag = "--kiro-included-credits", publish = "--allow-draft-pr";
  const names = args.filter(x => x !== flag && x !== publish);
  const allowDraftPR = args.includes(publish);
  if (option !== "--context" || selected !== context || new Set(args).size !== args.length || !names.length
      || !names.every(destination) || (allowDraftPR && names.length !== 1)) {
    throw Error("Expected --context admin@flowers owner/repo [--kiro-included-credits] [--allow-draft-pr]");
  }
  return { context, names, kiro: args.includes(flag), allowDraftPR };
}

export async function withResident(use: (origin: string) => Promise<void>, options: Options) {
  const allowDraftPR = options.allowDraftPR === true;
  const names = [...options.names];
  if (options.context !== context || !names.length || options.signal.aborted
      || (allowDraftPR && (names.length !== 1 || !destination(names[0])))) throw Error("Expected --context admin@flowers and owner/repo");
  const stop = new AbortController();
  const lost = () => stop.abort();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  let stage = "deployment";
  try {
    const expected = await target(signal);
    stage = "forward";
    const web = await forward(expected.pod, signal, lost);
    try {
      stage = "identity";
      if (!isDeepStrictEqual(expected, await target(signal))) throw Error();
      const rpc = child(["exec", "-i", "pod/" + expected.pod, "-c", "iris", "--", "node", "apps/resident/link.ts"], lost);
      try {
        const sandbox = localFlowers(flowersRuntime(context), names);
        let enabled = false, publicationReady = false;
        const handle: Handler = async (method, body, s) => {
          if (!enabled || signal.aborted) throw Error();
          if (method === "tools.publish" && !publicationReady) throw Error();
          if (method.startsWith("sandbox.")) return sandbox.handle(method, body, s);
          if (method.startsWith("tools.")) return tools.handle(method, body, s);
          throw Error();
        };
        const channel = peer(rpc.proc.stdout, rpc.proc.stdin, handle, signal);
        void channel.closed.then(lost);
        const tools = localTools(names, options.kiro, channel.call, undefined, allowDraftPR ? publication : undefined);
        let timer: NodeJS.Timeout | undefined;
        try {
          if (!isDeepStrictEqual(expected, await target(signal))) throw Error();
          enabled = true;
          stage = "handshake";
          timer = setInterval(() => {
            void channel.call("session.ping", null, AbortSignal.timeout(12_000))
              .then(ok => { if (ok !== true) lost(); }, lost);
          }, 10_000);
          const result = await channel.call("session.open", {
            names, kiro: options.kiro, revision: expected.revision, ...(allowDraftPR && { allowDraftPR }),
          }, AbortSignal.any([signal, AbortSignal.timeout(150_000)])) as { launch: string; revision: string; allowDraftPR?: boolean };
          if (result?.revision !== expected.revision || !/^[a-f0-9]{64}$/.test(result.launch)
              || (result.allowDraftPR ?? false) !== allowDraftPR
              || !isDeepStrictEqual(expected, await target(signal))) throw Error();
          stage = "session";
          publicationReady = allowDraftPR;
          const ended = Promise.withResolvers<void>();
          const abort = () => ended.resolve();
          signal.throwIfAborted();
          signal.addEventListener("abort", abort, { once: true });
          try {
            await Promise.race([use("http://" + host + "#session=" + result.launch), ended.promise]);
            if (stop.signal.aborted && !options.signal.aborted) throw Error();
          } finally { signal.removeEventListener("abort", abort); }
        } finally {
          enabled = false;
          clearInterval(timer);
          channel.close();
          const result = await Promise.allSettled([tools.close(), sandbox.close()]);
          if (result.some(r => r.status === "rejected")) { stage = "cleanup"; throw Error(); }
        }
      } finally { await rpc.stop(); }
    } finally { await web.stop(); }
  } catch { throw Error("Iris resident " + stage + " failed"); }
}

if (import.meta.main) {
  const options = operatorOptions(process.argv.slice(2));
  const stop = new AbortController();
  const end = () => stop.abort();
  process.once("SIGINT", end);
  process.once("SIGTERM", end);
  await withResident(async origin => {
    console.log("Iris · flowers  本人専用の起動 URL です。共有しないでください。Ctrl+C で切断\n" + origin);
    await new Promise<void>(resolve => stop.signal.addEventListener("abort", () => resolve(), { once: true }));
  }, { ...options, signal: stop.signal });
}
