# 本人の権限と失効を検証する

[Issue #2](https://github.com/murasame29/iris/issues/2) の検証用。タスクの所有者と操作した本人を区別し、閲覧・配信の直前に同じアカウントでファイルを読み直す。Push は常に拒否する。追加指示・停止・再実行は認可判定までで、ジョブは起動しない。

M0 では A の本人認可と権限失効を実測し、別人 B の拒否は模擬試験で確認する。[M4](https://github.com/murasame29/iris/issues/1) で複数ユーザーを有効にする前に、別々の GitHub ユーザー ID を持つ A・B で取得と操作の拒否を実測する。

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

HTTP モックで権限変更から 2 秒後にリポジトリが 404 になるよう仮想時計を進めると、配信終了・差分拒否・ログ拒否はすべて 2,000 ms だった。[実アカウントでの測定](#一般メンバーの実測) は別に行った。

## 接続中のログ配信を止める

[Server-Sent Events の検証](sse.ts) では、認証済みのユーザーとタスクを受け取り、イベントごとに閲覧権限を確認する。別の操作で権限確認に失敗した場合も、タスクの内部コピーを破棄して、同じタスクのすべての接続を終了する。次のイベントがない間に GitHub の変更を検知するには、別の照会や通知が必要になる。

[HTTP テスト](sse.test.ts) は WSL2 の `127.0.0.1` に一時的なサーバーを作る。認証と GitHub の応答は模擬し、実際の HTTP クライアントから次の動作を確認した。

- A の配信中に権限を外すと、新しいログを送らずに終了した。B からの接続と、権限を再付与された A からの古いタスクへの再接続には、キャッシュ禁止の空の HTTP 204 を返した。
- 別のログ取得で失効を検知すると、待機中の 2 接続が終了した。差分取得で失効を検知した場合は、配信側の照会が完了する前に接続を閉じ、遅れて届いた許可を使わなかった。
- クライアント側から切断すると、その接続の待機だけを解除した。タスクは引き続き利用できた。

## GitHub App の Web 認可で失効を測る

[ブラウザ認可](web.ts) は [GitHub App の Web application flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) を使う。Device Flow は不要。検証先は [固定の bundle](../fixture/) を置いた非公開リポジトリ 1 件と、同じ組織が所有する Contents・Metadata 読み取り専用の App に限る。

1. App の General で Redirect URI に `http://127.0.0.1:48731/callback` を追加し、ワイルドカードを無効にして保存する。App のインストール先は検証リポジトリだけにする。Client secret を用意し、秘密値を環境変数、コマンド、チャットに書かない。
2. 基本権限が None の検証用組織で、一般メンバー A に対象の Read だけを付与する。B も試す場合は、A とは別の一般メンバーで対象を閲覧できないことを確認する。管理者は両者の代わりになれない。
3. オーナーとして `gh` にログインした WSL で次のどちらかを実行する。管理者の CLI は事前の登録確認のみ。閲覧には A または B 自身の App トークンを使う。

```sh
npm run poc:github:web -- OWNER/REPO APP_SLUG A_LOGIN
npm run poc:github:web -- OWNER/REPO APP_SLUG A_LOGIN B_LOGIN
```

4. 端末の非表示入力で Client secret を渡す。表示されたリンクを、指定したユーザーがログインした同じ端末のブラウザで開く。2 人なら A、B の順に別のブラウザプロファイルを使う。認可 URL、コード、トークンは共有しない。ループバック受信は 1 件ずつで、待機は 10 分。送信元の [issuer](https://github.com/.well-known/oauth-authorization-server/login/oauth)、state、PKCE S256、ユーザー名と数値 ID を照合する。リフレッシュトークンは保存・使用しない。
5. [確認処理](browser.ts) は認可に成功してから固定課題を内部 CI で検証する。1 人の場合は管理者の設定確認で得た App・インストール・リポジトリの ID と A に見える 1 件を突き合わせる。B の確認は行わない。2 人の場合は [A と B の確認](guided.ts) から実行する。
6. 「A の閲覧権限を外し」と表示されたら、管理者が A の直接付与された Read だけを外し、端末で直後に Enter を押す。App やリポジトリには触れない。確認後 60 秒以内に本人のリポジトリ照会で 404 を観測し、配信終了と差分・ログ拒否を確認する。認証切れや通信障害は失効測定の成功に数えない。途中で停止した場合も、一時付与した Read を回収する。終了後は不要な認可と検証用 Client secret を取り消す。

## 一般メンバーの実測

2027-01-01 に WSL2 で、管理者と異なる一般メンバー A を使い、GitHub App の Web 認可から権限剥奪までを 1 回実行した。GitHub の組織の基本権限は None。A の権限が最初は None であることを確認し、検証用の非公開リポジトリにだけ Read を直接付与した。

| 確認対象 | 期待値 | 実測 |
| --- | --- | --- |
| App の本人認可 | 本人の ID とインストール先を照合 | A のトークンで本人と閲覧可能な 1 件の ID が一致。固定 SHA から取得成功 |
| 修正・成果物 | 内部だけで変更し、本人が差分を読める | 内部 CI の成功、差分復元、配信開始を確認。上流の Push 要求は `read_only` |
| A の Read を解除 | 配信停止 | 解除 API 成功後の最初の照会でリポジトリが 404。679.611 ms で `no_access` |
| 保存済みの差分・ログ | 再照会せずに拒否 | 差分は 679.704 ms、ログは 679.774 ms で `discarded` |
| 検証終了時 | A の権限が None、上流変更なし | 一般メンバーのまま直接付与は 0 件。元の main だけが残り、PR と Actions は 0 件 |
| 閲覧できない別人 B | 取得も A のタスク操作も拒否 | 模擬試験のみ。A の失効前後を 2 人として数えない |

計測時は手動の Enter の代わりに、検証対象の ID と直接付与した Read を再確認する一時的な管理者処理を使用した。解除の API 呼び出し自体は 1,928 ms で、上記の 3 つの検知時間には含まない。いずれも解除完了後を起点にネットワーク往復を含む観測値で、GitHub 内部の変更時刻や遅延の上限は示さない。配信はタスクの非同期イテレーターで確認した。HTTP 接続の終了は別のローカル試験で確認した。リポジトリと App の登録は測定後も変わっていないことを確認した。

## 組織から外れた本人の閲覧拒否

2027-01-01 に Read 解除済みの A を組織から外し、同じアカウントを閲覧権限のない B 役にした。オーナーから見た組織のメンバー照会とリポジトリの共同編集者照会はともに 404、実効権限は `none`。元メンバー本人がログインしたブラウザで、固定 SHA の `add.js` が 404 になることを確認した。オーナーが同じ SHA の同じファイルを REST API で照会すると 200 だった。リポジトリは引き続き非公開。

この結果は組織を外れた本人のブラウザでの閲覧拒否を示す。退会後の App トークンによる API 照会や、別人が実行中の A のタスクを操作する試験は含まない。先の失効試験で使ったメモリ上のタスクは既に終了していた。

[元メンバー本人が App を認可できる場合の追加試験](denied.ts) は次のコマンドで行う。上記と同じ Redirect URI と非表示入力を使い、kind は起動しない。

```sh
npm run poc:github:denied -- OWNER/REPO APP_SLUG LOGIN
```

オーナーの照会で対象者の実効権限がないことを前後に確認し、組織・オーナー・リポジトリ・App・インストール・本人の ID を突き合わせる。対象者自身のトークンで本人とインストール一覧を確認でき、対象リポジトリへの直接照会が 404 になったときだけ、新規タスクの取得拒否と後続の差分・ログ拒否を合格とする。認可できない場合や照会失敗は未確認とする。検証のための再招待や権限変更は行わない。

## GitHub CLI で固定ファイルを読み取る

[GitHub CLI 専用コマンド](cli.ts) は組織のオーナー 1 人で、実際の GitHub から [通し検証](../e2e/) に進める。github.com にログイン済みの `gh` を使う。対象は専用の非公開リポジトリに配置した [固定 bundle](../fixture/) のみ。Device Flow、GitHub App、追加アカウント、モデルの契約は不要。

```sh
npm run poc:github:cli -- OWNER/REPO
```

OWNER/REPO を検証先に置き換える。各 API 呼び出しは別の `gh` プロセスで実行する。ファイル取得の前後で本人 ID を照合するが、その間だけの切り替えは検出できないため、検証中はログイン先を変更しない。次の条件で成功した場合だけ `cliOwnerCheck: passed` を返す。

- [読み取り処理](registration.ts) が GitHub のユーザー、組織の所属とオーナー権限、リポジトリの管理権限と非公開設定を毎回確認する。最初のユーザー・組織・リポジトリの数値 ID と一致しない場合は中止する。
- 取得するファイルは固定コミットの `add.js` に限定する。パス・種別・Git blob ID・サイズ・本文が一致する場合だけ内部 CI に渡す。API 応答中のダウンロード URL や別の認証情報は使わない。
- Gitea への push 直前と、復元した差分を返す直前にも確認する。照会失敗後は同じ実行で再試行せず、遅れて届いた許可の応答も使わない。GitHub の認証情報は Sandbox や CI に渡さない。

オーナーのログインには管理権限がある。この検証の GitHub 操作は GET だけに限定する。GitHub App の認可に失敗したときに自動でこの経路に切り替えることはない。結果には App の本人認可や別ユーザーとの権限差、権限失効の測定を含めない。

## 組織のオーナー 1 人で確認する

検証用の非公開リポジトリと、それを所有する組織に登録した GitHub App を使用する。オーナー自身が選択した 1 リポジトリから、App の読み取り権限で固定ファイルを取得できるかを調べる。**2 人の権限差と失効時間はこのコマンドでは測れない。** 組織のメンバーや基本権限を変更する必要はない。

1. 下の手順で [bundle](../fixture/) の main を配置する。App は Contents と Metadata の読み取りだけにし、Device Flow を有効にする。インストール時に Only select repositories で検証先の 1 件だけを選ぶ。権限を後から変更した場合はインストール先でも承認し、選択範囲を再確認する。
2. GitHub CLI で github.com の組織オーナーとしてログインした WSL で、下記の OWNER/REPO と APP_SLUG を自分の検証先に置き換える。APP_SLUG は GitHub App の URL 末尾の名前。初回は [通し検証の環境](../e2e/) と Node.js 24.11.1 以上も用意する。

   ```sh
   npm run poc:github:check -- OWNER/REPO APP_SLUG
   npm run poc:github:owner -- OWNER/REPO APP_SLUG
   ```

3. 1 行目は [管理設定の確認](registration.ts) だけを行う。GitHub CLI で組織オーナー、リポジトリの非公開設定、App の所有組織、権限、インストールの状態を照合する。選択先の一覧とデバイス認証はまだ未確認。
4. 2 行目は管理設定を再確認してから、本人の対話端末で `OWNER` の入力を待つ。自分で開始した検証であることを確かめ、表示されるコードを本人が [GitHub のデバイス画面](https://github.com/login/device) に入力する。アカウント、App、読み取り権限を確認して認可する。コードやトークンを共有しない。
5. [管理者の確認処理](owner.ts) は App の User Access Token で毎回、本人 ID、インストール、アクセス可能なリポジトリ 1 件、固定 SHA の `add.js` を照合する。GitHub CLI はファイル取得には使わない。一度でも照合に失敗すれば以降のアクセスを拒否する。成功時は固定処理でローカル Gitea CI を実行し、Sandbox を削除して差分を復元する。モデル呼び出しと GitHub への push は行わない。最終出力は `ownerCheck: passed`、`twoIdentities: not tested`、`revocation: not tested` となる。

コードが出る前に `device_flow_disabled` が返る場合は、App の General で **Enable Device Flow** にチェックを入れ、ページ下部の **Save changes** を押して再実行する。管理設定の API ではこのチェックの状態を判定できない。

App のトークンは管理プロセス内だけで使う。検証後は [GitHub の認可済み App 一覧](https://github.com/settings/apps/authorizations) から検証用の認可を取り消せる。

## ブラウザで認可して一度に測る

GitHub の権限変更を伴う手順。**2 人での Device Flow は実アカウントでは未検証**。本人が操作できる検証専用の組織、2 つの検証アカウント、[通し検証のローカル環境](../e2e/) を用意する。普段の開発用リポジトリや本番用 App では試さない。

1. 組織の基礎権限が None であることを確認し、空の **Private** リポジトリを 1 つ作る。組織の既存メンバーの権限を変える必要がある場合は、専用の組織を使う。管理者が[検証用 bundle](../fixture/) の main を次のように配置する。下の OWNER と REPO は作成した検証先に置き換える。bundle を作成済みの場合は最初の 2 行を省略する。seed も展開済みなら最後の push だけを行う。

   ```sh
   mkdir -p ../iris-m0-fixture
   npm run poc:fixture -- ../iris-m0-fixture/add.bundle
   git clone ../iris-m0-fixture/add.bundle ../iris-m0-fixture/seed
   git -C ../iris-m0-fixture/seed push https://github.com/OWNER/REPO.git main:refs/heads/main
   ```

2. 検証用の [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) を登録する。Webhook は無効、Device Flow は有効、Repository permissions は Contents と Metadata の読み取りのみ。インストール時に対象をこの 1 リポジトリに限定する。使用するのは **Client ID**。App ID、クライアントシークレット、秘密鍵は不要。
3. A は管理者以外の Read ロールだけ、B はリポジトリへのアクセスなしとする。[非公開 App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private) は所有組織のメンバーだけが認可できる。この場合は A・B とも一般メンバーにし、A だけに直接 Read を付与する。[組織のオーナー](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization) は全リポジトリに管理者権限があるため、A・B を兼ねられない。本人の WSL 対話端末で次を実行する。CLIENT_ID は登録した App の値に置き換える。

   ```sh
   npm run poc:github -- OWNER/REPO CLIENT_ID
   ```

4. 端末の案内に従い A、次に B で [GitHub のデバイス認証](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token) を行う。アカウントごとにブラウザのプロファイルを分け、表示中のアカウント、App、権限を確認する。コードやトークンを共有しない。
5. 事前確認、固定処理によるローカル CI と差分の復元が通ると、権限剥奪の案内が出る。その時点で管理者が A の Read 権限だけを外し、直後に端末で Enter を押す。結果の `streamClosed` と下記の 3 種の時間を確認する。測定後は A・B から検証用 App の認可を取り消し、インストールと専用リポジトリ、ローカルのコピーを片付ける。

[認可処理](device.ts) が取得する有効期間 8 時間のトークンは管理プロセスのメモリだけで使い、更新トークンは保存・使用しない。認証後の GitHub API は GET だけ。検証中に GitHub Actions や有料モデルを起動する処理はない。認可・CI・権限確認のどれかが失敗したら、手順はそこで停止する。

## 発行済みのトークンで個別に確認する

1. 検証用組織に空の非公開リポジトリを作り、[共通 bundle のコミット](../fixture/) を履歴ごと配置する。専用の GitHub App をこのリポジトリだけにインストールし、Contents を Read-only にする。Metadata は読み取りのみ。A に Read ロールだけを付与し、B には基礎権限やチーム経由の閲覧権限も与えない。
2. 2 人に同じ検証用 App を認可してもらい、各本人の [User Access Token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) をシークレット管理ツール経由で検証用シェルの `IRIS_TOKEN_A` と `IRIS_TOKEN_B` に注入する。チャット、Issue、コマンド引数、ファイルには記録しない。PAT、インストールトークン、`gh` のログインは使わない。
3. `IRIS_TEST_REPO` に検証先の `owner/name` を設定する。既定の SHA は共通 bundle の `9f0ca5e58f04ec765c0dba574806e34e365fafe5`。本人の数値 ID は `GET /user` で取得し、この実行中は固定する。既存の `IRIS_TEST_SHA`（40 桁）、`IRIS_ID_A`、`IRIS_ID_B` があればそれぞれを指定値と照合する。

```sh
# 権限変更なしで前提だけを確認する場合
node poc/identity/run.ts --github --preflight

# 配信と失効を測定する場合。事前確認も含む
node poc/identity/run.ts --github
```

事前確認は成功時に api.github.com への GET 8 回。リダイレクトは拒否する。2 人の ID が異なること、[App のインストール一覧](https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token) で対象組織の App が停止中でなく、対象が選択式で Contents を読めて書き込み権限がないことを確認する。一覧が 100 件を超えて全件を照合できない場合は中断する。A の照会で対象組織とリポジトリの数値 ID を固定し、同名の作り直しを拒否する。B に見えるインストールがあれば App ID を照合し、対象組織が両者に見える場合は組織・インストールの ID、選択方式、Contents と Metadata の読み取り権限のみであることを照合する。**B の一覧が空の場合は、両トークンが同じ App 由来かを発行元で確認する。** 一覧だけでは App が対象リポジトリのみに限定されていることも証明できない。

B にはリポジトリ自体が見えず、A は読み取り専用で[固定 SHA の add.js](https://docs.github.com/en/rest/repos/contents#get-repository-content) を取得でき、本文が共通 fixture と一致した場合に `--preflight` は `{"preflight":"passed"}` を出力する。B のメタデータ閲覧が可能な場合、トークンが期限切れの場合は中断する。

実測では最初の配信後、案内が出たら **A の閲覧権限だけ** を外し、直後に Enter を押す。App のインストール、対象リポジトリ、コミットは固定する。404 の原因は API 応答だけでは判別できないため、操作から入力までの時間差を別途記録する。入力から配信停止までを `detectionMs`、同じ起点から差分・ログの取得拒否までを `diffDeniedMs`、`logsDeniedMs` に記録する。照会間隔は 2 秒、判定期限は 60 秒。検証後は両トークンを失効させ、検証用シェルを終了し、専用リポジトリと App のインストールを片付ける。

## 取り扱うデータ

疑似ハーネスは同一プロセスの固定関数で、入力はファイル本文だけ。第三者のコードは実行しない。監査行に残すのは A/B、タスク ID、検証対象の別名、操作、許否、理由。失効や照会エラーで内部コピーへの参照を破棄し、同じタスク ID からの再取得を止める。既に利用者に届いたデータの回収や、メモリの物理消去は保証しない。

内部 Git やログ保存を接続するときは、失効検知時点で閲覧・配信・実行を止め、タスクの資格情報を無効化する。削除が済むまで管理側で隔離し、リポジトリ、ログ、成果物、キャッシュの削除を再試行して監査記録だけを残す。これらの永続ストレージ連携は未実装。
