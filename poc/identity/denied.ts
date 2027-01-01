import { secretInput } from "./browser.ts";
import { removedMemberAccess } from "./github.ts";
import { registeredOwner } from "./registration.ts";
import { task } from "./task.ts";
import { callback, webLogin } from "./web.ts";

const usage = "usage: node poc/identity/denied.ts OWNER/REPO APP_SLUG LOGIN";
const changed = "検証中に本人、組織、リポジトリ、App またはインストールが変わりました。";
const accountError = "元メンバーの本人 ID とリポジトリへのアクセス権がないことを確認してください。";

async function signIn(clientId: string, login: string) {
  process.stderr.write("App の Callback URL を " + callback + " に設定してください。\n");
  return webLogin(clientId, await secretInput(), login, url => {
    process.stderr.write("指定した元メンバー本人のアカウントで開いてください。リンクは共有しないでください。\n" + url + "\n");
  }, AbortSignal.timeout(600_000));
}

type Dependencies = {
  run?: Parameters<typeof registeredOwner>[2];
  login?: typeof signIn;
  send?: Parameters<typeof removedMemberAccess>[3];
};

export async function deniedRun(repo: string, slug: string, login: string, deps: Dependencies = {}) {
  if (typeof login !== "string" || !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i.test(login)) throw Error(usage);

  // The owner checks metadata only, on both sides of the member's request.
  async function snapshot() {
    const { app, owner } = await registeredOwner(repo, slug, deps.run);
    const account = await owner.get("/users/" + login, accountError);
    if (account.type !== "User" || typeof account.id !== "number" || !Number.isSafeInteger(account.id)
        || account.id < 1 || account.id === owner.ownerId || typeof account.login !== "string"
        || account.login.toLowerCase() !== login.toLowerCase()) throw Error(accountError);
    const permission = await owner.get("/repos/" + repo + "/collaborators/" + login + "/permission", accountError);
    if (permission.permission !== "none" || (permission.role_name != null && permission.role_name !== "" && permission.role_name !== "none")
        || (permission.user != null && (typeof permission.user !== "object"
          || !("id" in permission.user) || permission.user.id !== account.id))) throw Error(accountError);
    return { ...app, orgId: owner.orgId, memberId: account.id };
  }

  const before = await snapshot();
  const user = await (deps.login ?? signIn)(before.clientId, login).catch(() => {
    throw Error("元メンバー本人のブラウザ認証が完了しませんでした。閲覧拒否は未確認です。");
  });
  if (user.id !== String(before.memberId)) throw Error(accountError);
  // B denotes the same person's post-removal role. No A credential is available.
  const subject = task("B", "former-member", removedMemberAccess(repo, before, user, deps.send), () => {});
  const result = await subject.request("B", "fetch");
  if (result.ok || result.reason !== "no_access") throw Error("本人の認証後にリポジトリの 404 を確認できませんでした。");
  for (const action of ["diff", "logs"] as const) {
    const stored = await subject.request("B", action);
    if (stored.ok || stored.reason !== "discarded") throw Error("差分・ログの取得拒否を確認できませんでした。");
  }
  const after = await snapshot();
  for (const key of ["ownerId", "orgId", "appId", "clientId", "installationId", "repoId", "memberId"] as const) {
    if (before[key] !== after[key]) throw Error(changed);
  }
  return { formerMemberCheck: "passed", repository: "no_access", diff: "discarded", logs: "discarded",
    twoIdentities: "not tested", revocationTiming: "not tested" };
}

if (import.meta.main) {
  const [repo, slug, login, ...extra] = process.argv.slice(2);
  if (!repo || !slug || !login || extra.length) throw Error(usage);
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error("対話端末を使用してください。");
  console.log(JSON.stringify(await deniedRun(repo, slug, login)));
}
