# ADR 0004　テナントとユーザー管理のスキーマ

**決定（案）**　テナント、ユーザー、所属、リポジトリ連携は PostgreSQL を正とし、Task と Run の CRD は所有者を値として持つ。CRD は共有名前空間 `iris-runs` に置き、テナントはラベルで区別する。スキーマと `Authorize` は `controlplane/internal/tenant/` に実装した。既存の API（`internal/api`）はまだ接続しない。

## 背景

[ADR 0003](0003-go-controller.md) の決定 3 は、テナントとユーザー、リポジトリの連携設定を PostgreSQL の責務とした。現在の API は `OwnerID` を 1 つだけ受け付ける単一ユーザー動作である。複数ユーザーの有効化には、[ADR 0001](0001-m0.md) の M4 が求める「別人による取得と操作の拒否」と、退会後にアクセスが止まることが必要になる。

## 決定内容

### 1. データモデル

| 表 | 主キー | 内容 |
| --- | --- | --- |
| `iris_tenants` | `id`（小文字の識別子、最大 40 文字） | 表示名 |
| `iris_users` | `github_id`（GitHub のユーザー ID） | `login`（表示用、ログインごとに更新）。トークンは保存しない |
| `iris_memberships` | `(tenant_id, github_id)` | 役割 `owner` または `member` |
| `iris_tenant_repositories` | `(tenant_id, repository)` | テナントが使えるリポジトリ（小文字の `owner/name`）と追加者 |
| `iris_audit` | `id`（連番） | 失効の記録。実行者、操作の種類、テナント、対象、連鎖元、時刻。テナントなどへの外部キーを持たない |

- 本人の識別子は、変更できる `login` ではなく数値の GitHub ユーザー ID にする。
- リポジトリの主キーを `tenant_id` との組にし、同じリポジトリを 2 つのテナントに連携しても行が混ざらない。
- 外部キーはすべて `ON DELETE CASCADE` とする。
- 削除は物理削除にする。論理削除の列（`deleted_at`）を持たないので、クエリの条件漏れで失効した所属が有効に見える経路がない。失効の記録は監査表（`iris_audit`）に残す。

### 1.1 失効の監査

- 所属解除（`RemoveMembership`）、連携解除（`RemoveRepository`）、ユーザー削除（`DeleteUser`）、テナント削除（`DeleteTenant`）は、実行者の GitHub ユーザー ID を必須の引数とし、監査の書き込みと削除を 1 つのトランザクションで確定する。監査に書けなければ削除も行わない。
- 監査の操作の種類は `membership.remove`、`repository.remove`、`user.delete`、`tenant.delete`。
- テナント削除やユーザー削除で `ON DELETE CASCADE` により連鎖して消える所属と連携は、削除前に対象を列挙し、1 行ずつ記録する。連鎖元は `cascaded_from`（`tenant:<id>` または `user:<id>`）に残す。親の行は `FOR UPDATE` で固定し、列挙後に追加された行が記録なしで連鎖削除されるのを防ぐ。
- 存在しない対象の削除は何も消えないので記録しない。
- 監査表は `tenant_id` を外部キーにしないため、テナントの削除後も残る。トークンは保存しない。

### 2. 役割

- `owner`: 所属とリポジトリ連携を管理できる。
- `member`: 連携済みのリポジトリで Task と Run を使える。

役割の判定は `Store.Role` で提供する。所属の管理操作を API に出すときに使う。`Authorize` は役割を区別せず、所属の有無だけを見る。

### 3. 認可

`Authorize(actor, tenant, repository)` は、actor がそのテナントの所属者で、かつ repository が同じテナントに連携されているときだけ許可する。1 つの SQL で両方を同じ `tenant_id` で結合して判定する。結果は保持しない。DB のエラーは呼び出し側が拒否として扱う（fail-closed）。所属がない、テナントが存在しない、リポジトリが別テナントのものである、のいずれも同じ `ErrDenied` を返し、存在の有無を区別して漏らさない。

GitHub 側の権限（本人のトークンで見えるか）は、これまでどおり `internal/authz` が呼び出しごとに照会する。**テナントの認可は GitHub の認可の代わりではなく、追加の条件である。** 両方を満たした場合だけ許可する。

### 4. Task と Run の所有者

- 正は CRD の spec とする。Task の `spec.ownerID`（GitHub のユーザー ID を文字列にしたもの）に、`spec.tenantID` を加える。CRD は DB を参照しない（ADR 0003 の決定 3）。作成時に API が DB で `Authorize` し、確認した値を spec に写す。
- Run は Task から `tenantID` を引き継ぐ。Task の `tenantID` は作成後に変更できない。
- DB は Task と Run の履歴の検索用に写しを持つ。CR と DB が食い違った場合は CR を優先する。
- 所属を外した後は、API が次の照会で拒否する。すでに動いている Run を止めるかどうかは未決事項とする。

### 5. CRD の名前空間

| 案 | 長所 | 短所 |
| --- | --- | --- |
| A. 共有名前空間 `iris-runs` とラベル `iris.murasame29.dev/tenant` | Agent Sandbox Controller は `--namespace=iris-runs` の 1 つだけを監視するため（`controlplane/hack/flowers/README.md`）、追加の構成が要らない。Pod Security と default-deny の NetworkPolicy を 1 か所で管理できる | 名前空間による RBAC の壁がない。分離は API の認可とラベルに依存する。ResourceQuota はテナント別に掛けられない |
| B. テナントごとの名前空間 | RBAC、Quota、NetworkPolicy をテナント単位で掛けられる | Agent Sandbox Controller が複数名前空間を監視できないため、テナントごとに Controller を配備することになる。Controller の ServiceAccount の権限も名前空間ごとに増える |

**推奨は A。** 分離の境界は、本人認可と `Authorize` とラベルで作る。Controller と API は Task・Run を一覧するときに、常に `tenant` ラベルで絞る。Agent Sandbox が複数名前空間の監視に対応するか、テナント別の Quota が必要になった時点で B を再検討する。

### 見送った案

- **DB を所有者の正にする。** Controller が DB に依存し、DB 停止中に Run の回収が止まる。ADR 0003 の決定 3 に反する。
- **リポジトリを GitHub のリポジトリ ID で持つ。** 改名に強いが、連携時に GitHub への照会が必要になり、DB 単体で試験できない。名前で始める（未決事項を参照）。
- **所属を GitHub の組織のメンバー情報から都度導く。** テナントに GitHub の組織を持たない利用者を入れられず、オフラインで失効を確認できない。
- **論理削除。** 上記のとおり、条件漏れの危険がある。

## 次の段階

1. `internal/api` に `TenantAuthorizer` のインターフェースを追加し、`Server` の `OwnerID` による判定を `Authorize` に置き換える。リクエストにテナントを指定する方法（パスまたはヘッダー）を決める。
2. Task と Run の CRD に `tenantID` とラベルを追加し、作成時の写しと一覧の絞り込みを実装する。
3. API の失効操作から、認証済みの実行者を `Store` の失効メソッドに渡す。
4. 実アカウント 2 人で、別人による取得と操作の拒否、所属の削除後の拒否を実測する（M4 の必須条件、[issue #1](https://github.com/murasame29/iris/issues/1)）。

## 未決事項

- 所属の削除時に、そのユーザーが動かしている Run を止めるか、完了まで続けるか。
- リポジトリの改名への対応（GitHub のリポジトリ ID の併記）。
- テナントの作成と所属の管理を誰が行うか（初期は運用者が DB を直接操作する想定）。
- 1 ユーザーが複数テナントに属する場合に、リクエストでテナントを明示させるか既定値を持つか。
- テナントの削除時に、残っている Task・Run の CR をどう回収するか。
- 監査表（`iris_audit`）の保持期間と、古い行の削除または退避の方法。現在は無期限に残る。
