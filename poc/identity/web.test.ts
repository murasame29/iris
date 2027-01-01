import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { callback, webLogin } from "./web.ts";

const client = "Iv23abcdefghijklmnop";
const secret = "dummy-client-secret";
const code = "c".repeat(20);
const login = "test-user";
const token = "ghu_" + "x".repeat(36);
const access = { token_type: "bearer", access_token: token, scope: "", expires_in: 28800, refresh_token: "ghr_unused" };
const user = { type: "User", id: 101, login: "Test-User" };

// Only the issuer is mocked. Exercise the real HTTP parser, loopback socket
// and browser callback separately from the token exchange.
function issuer(t: TestContext) {
  const calls: { url: string; init: RequestInit }[] = [];
  const replies: (Response | Error)[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (!next || next instanceof Error) throw next ?? Error(secret);
    return next;
  });
  return { calls, replies };
}

async function begin(controller = new AbortController()) {
  const opening = Promise.withResolvers<string>();
  const result = webLogin(client, secret, login, opening.resolve, controller.signal, 0);
  result.catch(opening.reject);
  const auth = new URL(await opening.promise);
  const redirect = new URL(auth.searchParams.get("redirect_uri")!);
  assert.equal(redirect.hostname, "127.0.0.1");
  assert.equal(redirect.pathname, "/callback");
  const state = auth.searchParams.get("state")!;
  const path = "/callback?state=" + state + "&code=" + code + "&iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth";
  function visit(target = path, method = "GET", host = redirect.host) {
    return new Promise<{ status: number; body: string; cache?: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: redirect.port, method, path: target,
        headers: { Host: host }, agent: false, signal: AbortSignal.timeout(3000) }, res => {
        let body = "";
        res.setEncoding("utf8").on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body, cache: res.headers["cache-control"] }));
      });
      req.on("error", reject).end();
    });
  }
  return { auth, redirect, state, path, visit, result };
}

test("web login binds loopback first, exchanges the PKCE code once and checks the requested account", async t => {
  assert.equal(callback, "http://127.0.0.1:48731/callback");
  const { calls, replies } = issuer(t);
  replies.push(Response.json(access), Response.json(user));
  const { auth, redirect, state, path, visit, result } = await begin();
  assert.equal(auth.origin + auth.pathname, "https://github.com/login/oauth/authorize");
  assert.match(state, /^[\w-]{43}$/);
  const challenge = auth.searchParams.get("code_challenge")!;
  assert.deepEqual(Object.fromEntries(auth.searchParams), { client_id: client, prompt: "select_account", login,
    state, scope: "offline_access", code_challenge_method: "S256", code_challenge: challenge, redirect_uri: redirect.href });
  for (const page of [await visit("/favicon.ico"), await visit(path, "POST"),
    await visit(path, "GET", "invalid.example"), await visit("/other/../" + path.slice(1))]) {
    assert.equal(page.status, 404);
    assert.equal(page.cache, "no-store");
  }
  assert.equal(calls.length, 0);
  const page = await visit(path + "&extra=ignored");
  assert.equal(page.status, 200);
  assert.equal(page.cache, "no-store");
  assert.deepEqual(await result, { id: "101", token });
  assert.deepEqual(calls.map(({ url, init }) => [init.method, url]), [
    ["POST", "https://github.com/login/oauth/access_token"], ["GET", "https://api.github.com/user"],
  ]);
  const form = calls[0].init.body as URLSearchParams;
  const verifier = form.get("code_verifier")!;
  assert.match(verifier, /^[\w-]{43}$/);
  assert.notEqual(verifier, state);
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
  assert.deepEqual(Object.fromEntries(form), { client_id: client, client_secret: secret, code, code_verifier: verifier,
    redirect_uri: redirect.href });
  for (const { init } of calls) {
    assert.ok(init.signal);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
  }
  assert.equal(new Headers(calls[0].init.headers).get("Authorization"), null);
  assert.equal(new Headers(calls[1].init.headers).get("Authorization"), "Bearer " + token);
  for (const value of [secret, token, verifier, code]) assert.ok(!(page.body + auth.href).includes(value));
  await assert.rejects(visit(), /ECONNREFUSED/);
});

test("missing, mismatched or duplicate callback fields and denial never reach the issuer", async t => {
  const { calls } = issuer(t);
  const states = new Set<string>();
  for (const alter of [(url: string) => url.replace("state=", "state=wrong"), () => "/callback?code=x",
    (url: string) => url + "&code=x", (url: string) => url + "&%73tate=x",
    (url: string) => url.split("&iss=")[0],
    (url: string) => url.replace("github.com", "example.invalid"),
    (url: string) => url.replace("%2Flogin%2Foauth", ""),
    (url: string) => url + "&iss=https%3A%2F%2Fexample.invalid",
    (url: string) => url + "&error=access_denied",
    (url: string) => url.replace("code=", "error=access_denied&error_description="),
    (url: string) => url.replace(code, "%0A")]) {
    const { visit, path, result, state } = await begin();
    assert.ok(!states.has(state));
    states.add(state);
    const page = await visit(alter(path));
    assert.equal(page.status, 400);
    assert.equal(page.cache, "no-store");
    assert.ok(!page.body.includes(code) && !page.body.includes(state));
    await assert.rejects(result, /認証に失敗/);
    await assert.rejects(visit(), /ECONNREFUSED/);
  }
  assert.equal(calls.length, 0);
});

test("redirects, malformed credentials, stale tokens and the wrong account fail without leaking data", async t => {
  const { calls, replies } = issuer(t);
  for (const sample of [
    [new Error(secret)], [new Response(token)], [new Response(null, { status: 302 })],
    [Object.defineProperty(Response.json(access), "redirected", { value: true })],
    [Response.json({ ...access, access_token: "ghs_wrong" })], [Response.json({ ...access, expires_in: undefined })],
    [Response.json({ ...access, scope: "repo" })], [Response.json({ ...access, error: "denied" })],
    [Response.json(access), new Error(token)], [Response.json(access), Response.json({ ...user, login: "other" })],
    [Response.json(access), Response.json({ ...user, id: 0 })],
    [Response.json(access), Object.defineProperty(Response.json(user), "redirected", { value: true })],
  ]) {
    calls.length = 0;
    replies.push(...sample);
    const { visit, result } = await begin();
    await visit();
    await assert.rejects(result, error => error instanceof Error && /認証|本人/.test(error.message)
      && !/dummy-client|ghu_|ghr_|ghs_/.test(String(error.stack)));
    assert.equal(calls.length, sample.length);
  }
});

test("cancellation, timeout, invalid input and a failing opener leave no listener or secret behind", async t => {
  const { calls } = issuer(t);
  const control = new AbortController();
  const active = await begin(control);
  control.abort(Error(secret));
  await assert.rejects(active.result, /中止/);
  await assert.rejects(active.visit(), /ECONNREFUSED/);
  let opens = 0;
  const open = () => { opens++; throw Error(secret); };
  await assert.rejects(webLogin(client, secret, login, open, control.signal, 0), /中止/);
  const early = new AbortController();
  const waiting = webLogin(client, secret, login, open, early.signal, 0);
  early.abort();
  await assert.rejects(waiting, /中止/);
  const signal = new AbortController().signal;
  for (const [id, key, name] of [["other", secret, login], [client, "", login], [client, secret, "a&b"]]) {
    await assert.rejects(webLogin(id, key, name, open, signal, 0), /Client ID/);
  }
  assert.equal(opens, 0);
  await assert.rejects(webLogin(client, secret, login, open, signal, 0), /認証に失敗/);
  assert.equal(opens, 1);
  const expiry = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 600_000 ? expiry.signal : timeout(ms));
  const expired = await begin();
  expiry.abort();
  await assert.rejects(expired.result, /期限/);
  await assert.rejects(expired.visit(), /ECONNREFUSED/);
  assert.equal(calls.length, 0);
});

test("cancelling an in-flight token exchange aborts the request and prevents the user lookup", async t => {
  const control = new AbortController();
  const exchange = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls++;
    const signal = init.signal!;
    exchange.resolve(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Error(secret)), { once: true }));
  });
  const { visit, result } = await begin(control);
  await visit();
  const signal = await exchange.promise;
  await assert.rejects(visit(), /ECONNREFUSED/);
  control.abort();
  await assert.rejects(result, /中止/);
  assert.ok(signal.aborted);
  assert.equal(calls, 1);
});
