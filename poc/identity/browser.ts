import { createInterface } from "node:readline/promises";
import { runSingleProbe, runProbe } from "../e2e/run.ts";
import { fixtureSha, github, memberAccess, type Read } from "./github.ts";
import { guided } from "./guided.ts";
import { registration } from "./registration.ts";
import { confirmRemoval, probeMember } from "./run.ts";
import { callback, webLogin } from "./web.ts";

export function cleanSecret(raw: string) {
  const text = raw.trim().replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "").trim();
  return /^[a-zA-Z0-9_-]{20,256}$/.test(text) && !/^(github_pat_|gh[opusr]_)/.test(text) ? text : "";
}

// Raw TTY input only. No shell argument, history, environment variable or file.
export async function secretInput() {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY || input.isRaw) throw Error("対話端末を使用してください。");
  const lines = createInterface({ input, terminal: false, historySize: 0 });
  const stop = new AbortController();
  const cancel = (s: Buffer) => { if (s.includes(3) || s.includes(4)) stop.abort(); };
  try {
    input.setRawMode(true);
    input.on("data", cancel);
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(600_000)]);
    while (!signal.aborted) {
      process.stderr.write("GitHub App の Client secret を貼り付けて Enter（非表示、Ctrl+C で中止）\n");
      const secret = cleanSecret(await lines.question("", { signal }));
      signal.throwIfAborted();
      if (secret) return secret;
      process.stderr.write("入力を受け取れませんでした。Client ID や URL ではなく Client secret を使ってください。\n");
    }
    throw Error("入力を中止しました。");
  } finally {
    input.off("data", cancel);
    lines.close();
    input.setRawMode(false);
    input.pause();
  }
}

export async function memberRun(read: Read, confirm: () => Promise<void>, ci: (read: Read) => Promise<void>,
  audit: (event: object) => void) {
  if (!(await read("A")).ok) throw Error("A の読み取り権限と App の選択先を確認してください。");
  audit({ preflight: "passed", twoIdentities: "not tested" });
  await ci(read);
  return probeMember(read, audit, confirm);
}

export async function browserRun(repo: string, slug: string, a: string, b: string | undefined,
    open: (url: string) => void, confirm = confirmRemoval, audit = (event: object) => console.log(JSON.stringify(event))) {
  if (!repo || !slug || !a || (b !== undefined && (!b || a.toLowerCase() === b.toLowerCase()))) {
    throw Error("usage: npm run poc:github:web -- OWNER/REPO APP_SLUG A_LOGIN [B_LOGIN]");
  }
  const expected = await registration(repo, slug);
  process.stderr.write("App の Callback URL を " + callback + " に設定してください。\n");
  let secret = await secretInput();
  async function signIn(account: string) {
    const deadline = AbortSignal.timeout(600_000);
    for (;;) {
      try { return await webLogin(expected.clientId, secret, account, open, deadline); }
      catch (error) {
        const stage = error instanceof Error && "stage" in error ? error.stage : undefined;
        if (deadline.aborted || typeof stage !== "string" || !["client-credentials", "wrong-user",
            "verification-code", "missing-state", "wrong-state", "missing-code"].includes(stage)) throw error;
        if (stage === "client-credentials") {
          process.stderr.write("GitHub が Client ID と secret の組み合わせを拒否しました。\n");
          secret = await secretInput();
        } else {
          process.stderr.write("本人または応答を確認できません。指定のアカウントで新しいリンクを開いてください。\n");
        }
      }
    }
  }
  const A = await signIn(a);
  audit({ memberLogin: "passed" });
  if (b) {
    const B = await signIn(b);
    secret = "";
    const read = github({ repo, ref: fixtureSha, users: { A, B } });
    return guided(read, confirm, access => runProbe("success", "fixed", access), audit);
  }
  secret = "";
  const read = memberAccess(repo, expected, A);
  return memberRun(read, confirm, access => runSingleProbe(() => access("A"), "GitHub App member"), audit);
}

if (import.meta.main) {
  const [repo, slug, a, b, ...extra] = process.argv.slice(2);
  if (extra.length) throw Error("usage: npm run poc:github:web -- OWNER/REPO APP_SLUG A_LOGIN [B_LOGIN]");
  const report = await browserRun(repo, slug, a, b, url => process.stderr.write("指定のアカウントで開いてください。\n" + url + "\n"));
  console.log(JSON.stringify({ measuredFrom: "operator confirmation", ...report }));
}
