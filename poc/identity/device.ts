import { createInterface } from "node:readline/promises";
import timers from "node:timers/promises";
import { fixtureSha, github, type Actor, type Read } from "./github.ts";

const verify = "https://github.com/login/device";
const exchange = "https://github.com/login/oauth/access_token";
const expired = "GitHub の認証コードが期限切れです。";
const disabled = "GitHub App の General で Enable Device Flow にチェックを入れ、Save changes を押してください。";
const invalid = "GitHub App のデバイス認証に失敗しました。";
type Operator = Actor | "OWNER";

async function post(url: string, form: Record<string, string>, signal: AbortSignal) {
  let status, result;
  try {
    const response = await fetch(url, {
      method: "POST", redirect: "error", cache: "no-store", credentials: "omit",
      headers: { Accept: "application/json" }, body: new URLSearchParams(form),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    status = response.status;
    if ((status !== 200 && status !== 400) || response.redirected) throw Error();
    result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) throw Error();
  } catch {
    // Network errors and malformed JSON may include codes or tokens.
    throw Error(invalid);
  }
  // GitHub reports a disabled app at the initial endpoint as HTTP 400.
  // Never display error_description, error_uri, or the response itself.
  if (result.error === "device_flow_disabled" && !("access_token" in result)) throw Error(disabled);
  if (status !== 200) throw Error(invalid);
  return result;
}

async function authorize(actor: Operator, client_id: string, signal: AbortSignal): Promise<string> {
  const start = performance.now();
  const code = await post(verify + "/code", { client_id, scope: "offline_access" }, signal);
  if ("error" in code || code.verification_uri !== verify
      || typeof code.user_code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code.user_code)
      || typeof code.device_code !== "string" || !/^[a-zA-Z0-9]{40}$/.test(code.device_code)
      || !Number.isSafeInteger(code.expires_in) || code.expires_in < 1 || code.expires_in > 900
      || !Number.isSafeInteger(code.interval) || code.interval < 1) throw Error(invalid);
  const deadline = start + code.expires_in * 1000;
  let seconds = code.interval;
  if (signal.aborted || performance.now() >= deadline) throw Error(expired);
  const account = actor === "OWNER" ? "組織所有者ご本人のアカウント" : actor + " の検証アカウント";
  process.stderr.write(account + "で " + verify + " に " + code.user_code
    + " を入力し、対象の App と権限を確認してください。コードは共有しないでください。\n");

  while (performance.now() + seconds * 1000 < deadline) {
    await timers.setTimeout(seconds * 1000, undefined, { signal });
    if (performance.now() >= deadline) break;
    // Keep only the short-lived access token. Never store or exchange a refresh token.
    const result = await post(exchange, {
      client_id, device_code: code.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }, signal);
    if (performance.now() >= deadline) break;
    if ("error" in result) {
      if ("access_token" in result) throw Error(invalid);
      if (result.error === "authorization_pending") continue;
      if (result.error === "slow_down") {
        const next = result.interval ?? seconds + 5;
        if (!Number.isSafeInteger(next) || next < 1) throw Error(invalid);
        seconds = Math.max(seconds + 5, next);
        continue;
      }
      if (result.error === "expired_token") break;
      if (result.error === "access_denied") throw Error("GitHub で認証が拒否されました。");
      throw Error(invalid);
    }
    if (result.token_type !== "bearer" || result.scope !== "" || result.expires_in !== 28800
        || typeof result.access_token !== "string" || !/^ghu_[a-zA-Z0-9_]+$/.test(result.access_token)) throw Error(invalid);
    return result.access_token;
  }
  throw Error(expired);
}

async function login(repo: string, clientId: string, actor: Operator): Promise<string> {
  if (typeof repo !== "string" || !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}\/[a-z\d_][a-z\d._-]{0,99}$/i.test(repo)
      || typeof clientId !== "string" || !/^Iv(?:1\.[a-fA-F0-9]{16}|[a-zA-Z0-9]{18})$/.test(clientId)) {
    throw Error("検証用リポジトリと GitHub App の Client ID を確認してください。");
  }
  if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) throw Error("対話端末で実行してください。");
  const terminal = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const session = new AbortController();
  terminal.once("close", () => session.abort());
  try {
    const purpose = actor === "OWNER"
      ? "ご自身が所有する検証用組織の GitHub App であることを確認してください。\n"
        + "選択先と固定ファイルを読み取り専用で確認し、ローカル CI を実行する場合のみ "
      : "本人が許可された検証アカウント " + actor + "（"
        + (actor === "A" ? "読み取り専用" : "アクセス権なし、A と別の利用者") + "）で認証を始める場合のみ ";
    const answer = await terminal.question(repo + " の検証用 App " + clientId + " を使います。\n"
      + purpose + actor + " を入力してください > ", { signal: session.signal });
    if (answer !== actor) throw Error("デバイス認証を中止しました。");
    return await authorize(actor, clientId, session.signal);
  } finally {
    terminal.close();
  }
}

export async function deviceRead(repo: string, clientId: string): Promise<Read> {
  const A = { id: "", token: await login(repo, clientId, "A") };
  const B = { id: "", token: await login(repo, clientId, "B") };
  return github({ repo, ref: fixtureSha, users: { A, B } });
}

export async function deviceOwner(repo: string, clientId: string): Promise<string> {
  return login(repo, clientId, "OWNER");
}
