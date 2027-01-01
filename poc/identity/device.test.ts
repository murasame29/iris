import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import timers from "node:timers/promises";
import { deviceOwner, deviceRead } from "./device.ts";
import { fixture, fixtureSha } from "./github.ts";

const repo = "iris/private";
const clientId = "Iv23abcdefghijklmnop";
const login = "https://github.com/login/device";
const token = "https://github.com/login/oauth/access_token";
const challenge = {
  device_code: "d".repeat(40), user_code: "AAAA-1111", verification_uri: login, expires_in: 900, interval: 5,
};
const access = {
  access_token: "ghu_dummy_A", token_type: "bearer", scope: "", expires_in: 28800, refresh_token: "ghr_never_send",
};

// Only the terminal, clock and HTTP boundary are replaced. No real accounts or device codes.
function offline(t: TestContext) {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const answers = ["A", "B"];
  const replies: object[] = [];
  const calls: { url: string; method?: string; body: string; authorization: string | null; at: number }[] = [];
  let terminal = "", time = 0;
  output.on("data", chunk => {
    terminal += chunk;
    if (String(chunk).endsWith(" > ")) queueMicrotask(() => input.write((answers.shift() ?? "stop") + "\n"));
  });
  t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
  t.mock.getter(process, "stderr", () => output as unknown as typeof process.stderr);
  t.mock.method(performance, "now", () => time);
  t.mock.method(timers, "setTimeout", async (ms: number) => { time += ms; });
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (options.redirect !== "error" || options.cache !== "no-store" || !options.signal) throw Error("unsafe request");
    const headers = new Headers(options.headers);
    calls.push({ url, method: options.method, body: String(options.body ?? ""),
      authorization: headers.get("Authorization"), at: time });
    const reply = replies.shift();
    if (!reply || reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  t.after(() => {
    assert.doesNotMatch(terminal, /ghu_|ghr_|dummy-secret|d{40}|e{40}/);
    assert.doesNotMatch(JSON.stringify(calls), /ghr_|AAAA-1111|BBBB-2222/);
    assert.equal(input.listenerCount("data"), 0);
  });
  return { input, output, answers, replies, calls, terminal: () => terminal };
}

test("A and B confirm separately, observe GitHub polling delays and read only the pinned fixture", async t => {
  const { replies, calls, terminal } = offline(t);
  const installation = { id: 41, app_id: 42, account: { id: 12, type: "Organization", login: "iris" },
    repository_selection: "selected", permissions: { contents: "read", metadata: "read" }, suspended_at: null };
  const apps = { total_count: 1, installations: [installation] };
  replies.push(challenge, { error: "authorization_pending" }, { error: "slow_down", interval: 12 },
    { error: "slow_down" }, access, { ...challenge, device_code: "e".repeat(40), user_code: "BBBB-2222" },
    { ...access, access_token: "ghu_dummy_B" }, { id: 1 }, { id: 2 }, apps, apps, new Response(null, { status: 404 }),
    { id: 1 }, { id: 13, owner: { id: 12 }, private: true, full_name: repo, permissions: { pull: true, push: false } }, new Response(fixture));
  const read = await deviceRead(repo, clientId);
  assert.match(terminal(), /A を入力[^]*AAAA-1111[^]*B を入力[^]*BBBB-2222/);
  assert.deepEqual(calls.map(c => c.at), [0, 5000, 10000, 22000, 39000, 39000, 44000]);
  for (const [i, call] of calls.entries()) {
    const first = i === 0 || i === 5;
    assert.equal(call.url, first ? login + "/code" : token);
    assert.equal(call.method, "POST");
    assert.equal(call.authorization, null);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(call.body)), first
      ? { client_id: clientId, scope: "offline_access" }
      : { client_id: clientId, device_code: (i < 5 ? "d" : "e").repeat(40),
        grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
  }
  assert.deepEqual(await read("B"), { ok: false, reason: "no_access" });
  assert.deepEqual(await read("A"), { ok: true, file: fixture });
  assert.equal(calls.at(-1)?.url, "https://api.github.com/repos/" + repo + "/contents/add.js?ref=" + fixtureSha);
  assert.deepEqual(calls.slice(7).map(c => c.authorization), [..."ABABBAAA"].map(a => "Bearer ghu_dummy_" + a));
  assert.equal(replies.length, 0);
});

test("the owner confirms a single read-only installation check and receives only the in-memory access token", async t => {
  const { replies, calls, answers, terminal } = offline(t);
  const logs = (["log", "warn", "error"] as const).map(method => t.mock.method(console, method, () => {}));
  answers.splice(0, 2, "OWNER");
  replies.push(challenge, { ...access, access_token: "ghu_dummy_owner" });
  const owner = await deviceOwner(repo, clientId);
  assert.ok(owner === "ghu_dummy_owner");
  assert.match(terminal(), /ご自身が所有する検証用組織の GitHub App[^]*選択先と固定ファイルを読み取り専用[^]*OWNER を入力[^]*AAAA-1111/);
  assert.doesNotMatch(terminal(), /[AB] を入力/);
  assert.deepEqual(calls.map(c => c.url), [login + "/code", token]);
  assert.ok(calls.every(c => c.method === "POST" && c.authorization === null));
  assert.equal(new URLSearchParams(calls[0].body).get("scope"), "offline_access");
  assert.ok(logs.every(log => log.mock.callCount() === 0));
});

test("operator confirmations are not interchangeable and owner access cannot fall back to a refresh token", async t => {
  const { replies, calls, answers } = offline(t);
  answers.splice(0, 2, "A", "B", "owner", "OWNER", "OWNER");
  for (let i = 0; i < 3; i++) await assert.rejects(deviceOwner(repo, clientId), /中止/);
  await assert.rejects(deviceRead(repo, clientId), /中止/);
  assert.equal(calls.length, 0);
  replies.push(challenge, { ...access, access_token: undefined });
  await assert.rejects(deviceOwner(repo, clientId), /認証に失敗/);
  assert.equal(calls.length, 2);
});

test("malformed inputs and either redirected terminal stop before all prompts and requests", async t => {
  const { input, output, terminal, calls } = offline(t);
  for (const name of ["../private", "iris/-", "iris/private?token=x", "a//private", "a-/test", "iris/\nsecret"]) {
    await assert.rejects(deviceRead(name, clientId), /Client ID/);
    await assert.rejects(deviceOwner(name, clientId), /Client ID/);
  }
  for (const id of ["", "42", "ghu_private", clientId + "\n", "https://example.invalid"]) {
    await assert.rejects(deviceRead(repo, id), /Client ID/);
    await assert.rejects(deviceOwner(repo, id), /Client ID/);
  }
  for (const stream of [input, output]) {
    stream.isTTY = false;
    await assert.rejects(deviceRead(repo, "Iv1.ab1112223334445c"), /対話端末/);
    await assert.rejects(deviceOwner(repo, "Iv1.ab1112223334445c"), /対話端末/);
    stream.isTTY = true;
  }
  assert.equal(terminal(), "");
  assert.equal(calls.length, 0);
});

test("each account requires an explicit, matching confirmation before requesting its own code", async t => {
  const { answers, calls, replies } = offline(t);
  answers.splice(0, 2, "B", "A", "A");
  await assert.rejects(deviceRead(repo, clientId), /中止/);
  assert.equal(calls.length, 0);
  replies.push(challenge, access);
  await assert.rejects(deviceRead(repo, clientId), /中止/);
  assert.equal(calls.length, 2);
});

test("malformed verification responses, redirects and backend errors never reach the operator", async t => {
  const { replies, answers, terminal, calls } = offline(t);
  for (const bad of [{ ...challenge, verification_uri: "https://example.invalid" },
    { ...challenge, user_code: "dummy-secret" }, { ...challenge, device_code: "dummy-secret" },
    { ...challenge, interval: 0 }, { ...challenge, expires_in: -1 }, Response.redirect(login),
    new Error("dummy-secret"), new Response("dummy-secret")]) {
    replies.push(bad);
    answers.unshift("A");
    const before = calls.length;
    await assert.rejects(deviceRead(repo, clientId), /認証に失敗/);
    assert.equal(calls.length, before + 1);
  }
  assert.doesNotMatch(terminal(), /AAAA-1111/);
});

test("denial, expiry, malformed tokens and unexpected responses never fall back or refresh", async t => {
  const { replies, answers, calls } = offline(t);
  for (const bad of [{ error: "access_denied" }, { error: "expired_token" }, { error: "dummy-secret" },
    { error: "device_flow_disabled" }, { ...access, error: "authorization_pending" },
    { ...access, expires_in: undefined }, { ...access, scope: "repo" }, { ...access, access_token: "ghp_wrong" },
    { ...access, token_type: "basic" }, { error: "slow_down", interval: "dummy-secret" }]) {
    replies.push(challenge, bad);
    answers.unshift("A");
    const before = calls.length;
    await assert.rejects(deviceRead(repo, clientId), /拒否|期限切れ|認証に失敗|Device Flow/);
    assert.equal(calls.length, before + 2);
  }
  replies.push({ ...challenge, expires_in: 10 }, { error: "authorization_pending" });
  answers.unshift("A");
  const before = calls.length;
  await assert.rejects(deviceRead(repo, clientId), /期限切れ/);
  assert.equal(calls.length, before + 2);
});

test("GitHub's initial HTTP 400 for disabled device flow explains the setting without exposing the response", async t => {
  const { answers, calls, replies, terminal } = offline(t);
  for (const status of [400, 200]) {
    answers.unshift("OWNER");
    replies.push(Response.json({ error: "device_flow_disabled", error_description: "dummy-secret",
      error_uri: "https://example.invalid" }, { status }));
    await assert.rejects(deviceOwner(repo, clientId), error => error instanceof Error
      && /Enable Device Flow.*Save changes/.test(error.message) && !/dummy-secret|example.invalid/.test(error.message));
  }
  answers.unshift("OWNER");
  replies.push(Response.json(challenge, { status: 400 }));
  await assert.rejects(deviceOwner(repo, clientId), /認証に失敗/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.url === login + "/code"));
  assert.doesNotMatch(terminal(), /AAAA-1111/);
});
