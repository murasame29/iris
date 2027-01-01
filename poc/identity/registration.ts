import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
async function gh(args: string[]) {
  const { stdout } = await execute("gh", args, {
    timeout: 15_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8",
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  return stdout;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function id(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function same(value: unknown, expected: string) {
  return typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
}

function permissions(value: unknown, app = false) {
  if (!object(value) || value.contents !== "read"
      || !(value.metadata === "read" || (app && !("metadata" in value)))
      || !Object.keys(value).every(key => key === "contents" || key === "metadata")) {
    throw Error("GitHub App の Repository permissions を Contents と Metadata の Read-only だけにし、組織で権限変更を承認してから再確認してください。");
  }
}

// The App and gh diagnostics share metadata checks only. The App session
// independently verifies the user and reads its source with the App token.
export async function ownerRepository(repo: string, run = gh) {
  if (typeof repo !== "string" || !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}\/[a-z\d_][a-z\d._-]{0,99}$/i.test(repo)) {
    throw Error("検証用の組織名/リポジトリ名を確認してください（App の場合は slug も必要です）。");
  }
  const org = repo.split("/")[0];
  async function get(path: string, message: string) {
    try {
      // Construct all paths locally. Never follow URLs from API data.
      const data: unknown = JSON.parse(await run(["api", "--hostname", "github.com", "--method", "GET",
        "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", path]));
      if (object(data)) return data;
    } catch {
      // gh errors, its stderr and malformed JSON may contain private data.
    }
    throw Error(message);
  }

  const ownerError = "gh で github.com の対象組織のオーナーとしてログインし、組織のメンバー情報を確認できる状態にしてください。";
  const user = await get("/user", ownerError);
  if (user.type !== "User" || !id(user.id) || typeof user.login !== "string" || !user.login) throw Error(ownerError);
  const membership = await get("/user/memberships/orgs/" + org, ownerError);
  const organization = membership.organization;
  if (membership.state !== "active" || membership.role !== "admin"
      || !object(membership.user) || membership.user.id !== user.id || !same(membership.user.login, user.login)
      || !object(organization) || !same(organization.login, org) || !id(organization.id)) throw Error(ownerError);
  const belongs = (owner: unknown) => object(owner) && owner.type === "Organization"
    && owner.id === organization.id && same(owner.login, org);

  const repoError = "対象組織の非公開リポジトリと、ログイン中のユーザーの管理者権限を確認してください。";
  const fixture = await get("/repos/" + repo, repoError);
  if (!id(fixture.id) || !same(fixture.full_name, repo) || !belongs(fixture.owner)
      || fixture.private !== true || fixture.visibility !== "private"
      || !object(fixture.permissions) || fixture.permissions.admin !== true) throw Error(repoError);

  return { ownerId: user.id, orgId: organization.id, repoId: fixture.id, belongs, get };
}

export async function registration(repo: string, slug: string, run = gh) {
  return (await registeredOwner(repo, slug, run)).app;
}

export async function registeredOwner(repo: string, slug: string, run = gh) {
  if (typeof slug !== "string" || !/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,99}$/.test(slug)) {
    throw Error("検証用 GitHub App の slug を確認してください。");
  }
  const owner = await ownerRepository(repo, run);
  const { ownerId, repoId, belongs, get } = owner;
  const org = repo.split("/")[0];
  const appError = "同じ組織が所有する GitHub App の登録と slug を確認してください。";
  const app = await get("/apps/" + slug, appError);
  if (!id(app.id) || app.slug !== slug || !belongs(app.owner)) throw Error(appError);
  permissions(app.permissions, true);

  const installError = "組織で対象の GitHub App をインストールし、Only select repositories で検証用リポジトリを選択してください。停止中の場合は再開してください。";
  const list = await get("/orgs/" + org + "/installations?per_page=100", installError);
  if (!Array.isArray(list.installations) || list.installations.length !== list.total_count
      || list.installations.length > 100 || !list.installations.every(object)) {
    throw Error("組織の GitHub App インストール一覧を全件確認できません。上限は 100 件です。");
  }
  const matches = list.installations.filter(item => item.app_id === app.id || item.app_slug === slug);
  const installation = matches[0];
  if (matches.length !== 1 || !id(installation.id) || installation.app_id !== app.id
      || installation.app_slug !== slug || !belongs(installation.account)
      || installation.repository_selection !== "selected" || installation.suspended_at !== null) throw Error(installError);
  permissions(installation.permissions);
  const clientId = app.client_id ?? installation.client_id;
  if (typeof clientId !== "string" || !/^Iv(?:1\.[a-fA-F0-9]{16}|[a-zA-Z0-9]{18})$/.test(clientId)
      || ("client_id" in app && app.client_id !== clientId)
      || ("client_id" in installation && installation.client_id !== clientId)) throw Error(appError);
  return { owner, app: { clientId, appId: app.id, installationId: installation.id, ownerId, repoId } };
}
