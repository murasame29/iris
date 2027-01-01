import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export const callback = "http://127.0.0.1:48731/callback";
const endpoint = new URL(callback);
const invalid = "GitHub App のブラウザ認証に失敗しました。";
class LoginError extends Error {
  readonly stage: string;
  constructor(message: string, stage = "authorization") {
    super(message);
    this.stage = stage;
  }
}

// Ignore unrecognized OAuth response fields. Only these values can affect
// this exchange. Never include callback data in a diagnostic.
function callbackError(params: URLSearchParams, state: string): string | undefined {
  if ([...params.keys()].some(k => params.getAll(k).length !== 1)) return "duplicate";
  if (params.get("state") !== state) return params.has("state") ? "wrong-state" : "missing-state";
  // GitHub publishes this exact issuer in /.well-known/oauth-authorization-server/login/oauth.
  if (params.get("iss") !== "https://github.com/login/oauth") return "issuer";
  if (params.has("error") || params.has("error_uri") || params.has("error_description")) {
    switch (params.get("error")) {
      case "access_denied": return "access-denied";
      case "redirect_uri_mismatch": return "redirect-uri";
      case "invalid_scope": return "scope";
      default: return "provider-error";
    }
  }
  if (!/^[a-zA-Z0-9._~-]{1,512}$/.test(params.get("code") ?? "")) return "missing-code";
}

async function receive(authorization: URL, state: string, open: (url: string) => void,
    signal: AbortSignal, port: number) {
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000 });
  const result = Promise.withResolvers<{ code: string; redirect: string }>();
  const cancel = () => result.reject(new LoginError(invalid));
  signal.addEventListener("abort", cancel, { once: true });
  let host: string;
  let claimed = false;
  server.on("request", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Connection", "close");
    const url = req.url ?? "";
    if (claimed || req.method !== "GET" || req.headersDistinct.host?.length !== 1 || req.headers.host !== host
        || !url.startsWith(endpoint.pathname + "?") || url.includes("#")) {
      res.writeHead(404).end();
      return;
    }
    claimed = true;
    const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
    const code = params.get("code")!;
    const reason = callbackError(params, state);
    if (reason) {
      res.writeHead(400).end(invalid + " (" + reason + ")", () => result.reject(new LoginError(invalid, reason)));
    } else {
      res.end("認証コードを受け取りました。ブラウザを閉じて端末の結果を確認してください。", () => {
        result.resolve({ code, redirect: authorization.searchParams.get("redirect_uri")! });
      });
    }
    res.once("close", cancel);
  });
  server.once("error", () => result.reject(new LoginError("ローカルのコールバック受信ポートを確認してください。")));
  try {
    server.listen({ host: endpoint.hostname, port, exclusive: true, signal }, () => {
      const address = server.address();
      if (signal.aborted || !address || typeof address === "string") return cancel();
      host = endpoint.hostname + ":" + address.port;
      authorization.searchParams.set("redirect_uri", "http://" + host + endpoint.pathname);
      try { Promise.resolve(open(authorization.href)).catch(cancel); }
      catch { cancel(); }
    });
    return await result.promise;
  } finally {
    signal.removeEventListener("abort", cancel);
    server.close();
    server.closeAllConnections();
  }
}

// Production uses the registered callback. Offline tests bind an ephemeral
// loopback port so concurrent test processes never compete for the real one.
export async function webLogin(clientId: string, secret: string, login: string,
    open: (url: string) => void, signal: AbortSignal, testPort?: 0): Promise<{ id: string; token: string }> {
  if (typeof clientId !== "string" || !/^Iv(?:1\.[a-fA-F0-9]{16}|[a-zA-Z0-9]{18})$/.test(clientId)
      || typeof secret !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(secret)
      || typeof login !== "string" || !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i.test(login)) {
    throw new LoginError("GitHub App の Client ID、Client secret、本人のユーザー名を確認してください。");
  }
  const session = AbortSignal.any([signal, AbortSignal.timeout(600_000)]);
  let stage = "callback";
  async function request(url: string, options: RequestInit) {
    const limit = AbortSignal.any([session, AbortSignal.timeout(10_000)]);
    const response = await fetch(url, { ...options, signal: limit,
      cache: "no-store", redirect: "error", credentials: "omit" });
    if (response.redirected || response.status !== 200) throw Error();
    const data = await response.json();
    limit.throwIfAborted();
    if (data?.error === "incorrect_client_credentials") throw new LoginError(invalid, "client-credentials");
    if (data?.error === "bad_verification_code") throw new LoginError(invalid, "verification-code");
    if (!data || typeof data !== "object" || Array.isArray(data) || "error" in data) throw Error();
    return data;
  }
  try {
    session.throwIfAborted();
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const authorization = new URL("https://github.com/login/oauth/authorize");
    authorization.search = new URLSearchParams({ client_id: clientId, login, prompt: "select_account", state,
      scope: "offline_access", code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
    const { code, redirect } = await receive(authorization, state, open, session, testPort === 0 ? 0 : Number(endpoint.port));
    session.throwIfAborted();
    stage = "exchange";
    const result = await request("https://github.com/login/oauth/access_token", {
      method: "POST", headers: { Accept: "application/json" },
      body: new URLSearchParams({ client_id: clientId, client_secret: secret,
        code, redirect_uri: redirect, code_verifier: verifier }),
    });
    stage = "token-format";
    const token = result.access_token;
    if (result.token_type !== "bearer" || result.scope !== "" || result.expires_in !== 28800
        || typeof token !== "string" || !/^ghu_[a-zA-Z0-9_]+$/.test(token)) throw Error();
    stage = "user";
    const me = await request("https://api.github.com/user", {
      method: "GET", headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10" },
    });
    if (!Number.isSafeInteger(me.id) || me.id < 1 || me.type !== "User"
        || typeof me.login !== "string" || me.login.toLowerCase() !== login.toLowerCase()) {
      throw new LoginError("指定した GitHub ユーザー本人のアカウントを選択してください。", "wrong-user");
    }
    return { id: String(me.id), token };
  } catch (error) {
    if (signal.aborted) throw new LoginError("ブラウザ認証を中止しました。");
    if (session.aborted) throw new LoginError("ブラウザ認証の期限が切れました。");
    if (error instanceof LoginError) throw error;
    throw new LoginError(invalid, stage);
  }
}
