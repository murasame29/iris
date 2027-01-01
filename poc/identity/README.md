# 本人の権限と失効を検証する

[Issue #2](https://github.com/murasame29/iris/issues/2) の検証用。タスクの所有者と操作した本人を区別し、閲覧・配信の直前に同じアカウントでファイルを読み直す。Push は常に拒否する。追加指示・停止・再実行は認可判定までで、ジョブは起動しない。

## オフラインで再現する

```sh
npm run poc:identity
node --test --test-isolation=none poc/identity/*.test.ts
```

最初のコマンドは権限をメモリ上で切り替える。[テスト](preflight.test.ts) では CLI の GitHub API 応答を差し替え、事前確認と配信中の権限剥奪を再現する。外部通信、認証情報、クラスタは不要。

| ケース | WSL2 での結果 |
| --- | --- |
| A が内部で編集し差分を読む | `a - b` から `a + b` への差分を確認 |
| 読み取り専用の A が Push を要求 | `read_only`、上流書き込み 0 回 |
| B が同じリポジトリを取得 | B 本人の認証成功後にリポジトリが 404 の場合だけ `no_access` |
| B が A の差分、ログ、配信、追加指示、停止、再実行を要求 | 全件 `not_owner`、本人以外のトークンでの代理照会 0 回 |
| A の権限剥奪後に配信を続ける | 次の 404 で配信終了。差分とログは追加照会なしで `discarded`。再付与や遅れて届いた成功応答でも旧タスクは復活しない |
| 別アカウントへの切り替わり、401、403、429、5xx、通信障害、ファイル単体の 404、判定期限切れ | いずれも失効確認に数えない。代替資格情報の使用 0 回 |

HTTP モックで権限変更から 2 秒後にリポジトリが 404 になるよう仮想時計を進めると、配信終了・差分拒否・ログ拒否はすべて 2,000 ms だった。実際の GitHub への反映時間は未測定。配信はイベント単位の非同期イテレーターで、常時接続した SSE の切断は未検証。

## GitHub App の事前確認と実測（実アカウントでは未実施）

1. 検証用組織に空の非公開リポジトリを作り、[共通 bundle のコミット](../fixture/) を履歴ごと配置する。専用の GitHub App をこのリポジトリだけにインストールし、Contents を Read-only にする。Metadata は読み取りのみ。A に Read ロールだけを付与し、B には基礎権限やチーム経由の閲覧権限も与えない。
2. 2 人に同じ検証用 App を認可してもらい、各本人の [User Access Token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) をシークレット管理ツール経由で検証用シェルの `IRIS_TOKEN_A` と `IRIS_TOKEN_B` に注入する。チャット、Issue、コマンド引数、ファイルには記録しない。PAT、インストールトークン、`gh` のログインは使わない。
3. `IRIS_TEST_REPO` に検証先の `owner/name` を設定する。既定の SHA は共通 bundle の `9f0ca5e58f04ec765c0dba574806e34e365fafe5`。本人の数値 ID は `GET /user` で取得し、この実行中は固定する。既存の `IRIS_TEST_SHA`（40 桁）、`IRIS_ID_A`、`IRIS_ID_B` があればそれぞれを指定値と照合する。

```sh
# 権限変更なしで前提だけを確認する場合
node poc/identity/run.ts --github --preflight

# 配信と失効を測定する場合。事前確認も含む
node poc/identity/run.ts --github
```

事前確認は成功時に api.github.com への GET 8 回。リダイレクトは拒否する。2 人の ID が異なること、[App のインストール一覧](https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token) で対象組織の App が停止中でなく、対象が選択式で Contents を読めて書き込み権限がないことを確認する。一覧が 100 件を超えて全件を照合できない場合は中断する。B に見えるインストールがあれば App ID の一致も確認する。**B の一覧が空の場合は、両トークンが同じ App 由来かを発行元で確認する。** 一覧だけでは App が対象リポジトリのみに限定されていることも証明できない。

B にはリポジトリ自体が見えず、A は読み取り専用で[固定 SHA の add.js](https://docs.github.com/en/rest/repos/contents#get-repository-content) を取得でき、本文が共通 fixture と一致した場合に `--preflight` は `{"preflight":"passed"}` を出力する。B のメタデータ閲覧が可能な場合、トークンが期限切れの場合は中断する。

実測では最初の配信後、案内が出たら **A の閲覧権限だけ** を外し、直後に Enter を押す。App のインストール、対象リポジトリ、コミットは固定する。404 の原因は API 応答だけでは判別できないため、操作から入力までの時間差を別途記録する。入力から配信停止までを `detectionMs`、同じ起点から差分・ログの取得拒否までを `diffDeniedMs`、`logsDeniedMs` に記録する。照会間隔は 2 秒、判定期限は 60 秒。検証後は両トークンを失効させ、検証用シェルを終了し、専用リポジトリと App のインストールを片付ける。

## 取り扱うデータ

疑似ハーネスは同一プロセスの固定関数で、入力はファイル本文だけ。第三者のコードは実行しない。監査行に残すのは A/B、タスク ID、検証対象の別名、操作、許否、理由。失効や照会エラーで内部コピーへの参照を破棄し、同じタスク ID からの再取得を止める。既に利用者に届いたデータの回収や、メモリの物理消去は保証しない。

内部 Git やログ保存を接続するときは、失効検知時点で閲覧・配信・実行を止め、タスクの資格情報を無効化する。削除が済むまで管理側で隔離し、リポジトリ、ログ、成果物、キャッシュの削除を再試行して監査記録だけを残す。これらの永続ストレージ連携は未実装。
