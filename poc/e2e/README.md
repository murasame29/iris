# 内部 CI の失敗から修正・復元までをつなぐ

[Issue #6](https://github.com/murasame29/iris/issues/6) の検証。実際の Kubernetes Agent Sandbox と Gitea Actions を使う。既定の本人認証はダミーの A と B。編集は既定で固定処理を使い、Kiro CLI、Codex ACP、Kiro Crew の各経路は明示した場合に限って使う。外部の GitHub リポジトリへ Push する経路はない。

## 再現手順

[内部 Git の実機検証](../gitea/) と同じ Linux x86-64、Docker、flock、kubectl、curl、jq、OpenSSL、Bash、Git に加え、Node.js 24.11.1 以上を使う。各コマンドは専用の kind クラスタを 1 つ作り、終了時に削除する。初回はコンテナイメージと公式の Controller 定義を取得する。

```sh
npm run poc:e2e
npm run poc:e2e -- cancel
npm run poc:e2e -- exhaust
npm run poc:e2e -- revoke
```

キャンセルや上限到達を期待するテストでは、指定の状態で止まり成果物が返らない場合にコマンドが成功する。最後の JSON の `state` と終了コードの両方を確認する。通常の `npm run check` はクラスタも認証情報も使わない。

`revoke` はローカルの疑似ユーザー専用。編集の許可後、2 台目の Runner の起動が完了した時点で A の権限を外す。内部ブランチが初期 SHA のままであること、未使用の Runner を破棄したことを調べる。GitHub の権限変更や失効通知は発生しない。

## ローカルモデルで実行する

```sh
npm run poc:e2e -- success --codex-local
npm run poc:e2e -- success --crew-local
```

いずれも WSL 上で起動済みの Ollama と固定の `qwen2.5vl:3b` を使う。依頼は 1 回までで、追加のモデル取得や外部プロバイダーへの切り替えはない。ハーネスの併用や再試行は拒否する。

- [Codex ACP](../harness/codex-local.md) は Node.js の専用 Sandbox で起動する。Gitea のログと取得元のファイルが固定入力と一致した場合だけ、同じソース SHA を Pod に復元する。管理側が定型の依頼だけをホストの Ollama へ中継する。検証済みの回答を Pod で適用し、元のテストと別 clone で確認してから内部 CI へ送る。
- [Kiro Crew](../harness/crew-exec.md) は WSL の TaskRunner でローカルモデルの回答を検査する。標準のセッションと自己レビューは合成し、実際のテストの成否で再試行と再開を確認する。その後、権限を再確認して編集専用 Sandbox へ渡す。KAS の実認証や Crew の自律編集は検証に含まない。

## Kiro Crew の標準 KAS で実行する

`npm run poc:e2e -- success --crew-included-credits` は [利用枠の事前確認](../harness/crew-live.md) に成功した場合だけ、固定の加算課題を Crew に送る。管理側で 1 件の修正案を取得し、独立テストとレビューを通した後、権限を再確認して編集用 Sandbox で適用する。別のモデルや固定修正への切り替えは行わない。

## Kiro CLI の修正案で実行する

[単体プローブの実行条件](../harness/kiro.md) を満たし、利用枠内での実行を確認できた場合に限り、次を実行する。実モデルへの依頼を 1 件送る。追加購入や課金設定の変更は行わない。

```sh
npm run poc:e2e -- success --kiro-included-credits
```

初回の CI 失敗、Sandbox の準備と通信遮断、本人権限を確認してから WSL 側で Kiro CLI を起動する。入力は既知の加算関数と失敗件数のみ。ツール、MCP、追加リソースを使わない。CLI のログインや GitHub トークンは Sandbox と Runner へ渡さない。

返答が期待する 1 演算子の変更だけに一致したとき、本人権限をもう一度確認し、その本文を標準入力で Sandbox に渡してファイルを置き換える。出力不一致、権限失効、ツール要求、再テスト失敗時も、固定処理への切り替えやモデルの再試行は行わない。キャンセルと上限停止のシナリオではこのフラグを拒否する。[Pod 内の CLI 起動と MCP による実際の編集](../harness/kiro-pod.md) は別の検証で行った。

## どの境界を通るか

1. [管理側](run.ts) が A の閲覧権限と B の閲覧拒否を確認する。取得した `add.js` が固定サンプルと一致する場合に限り、専用の一時 HOME と PATH を設定し、Codex 使用時だけアダプターの配置先も指定して、[クラスタ側の検証スクリプト](../gitea/run.sh) へ本文を渡す。
2. 各 Runner の起動後、内部 Git への push 直前に A の閲覧権限を再確認する。Gitea の非公開リポジトリに信頼済みのテストとワークフローを置く。初期コミットで 2 件のテストが落ちる。SHA に一致する完了済みの実行とジョブが 1 件ずつあること、チェックアウト結果、テストの件数、Runner の回収を確認する。
3. [実行状態の管理](../lifecycle/) で通知を処理し、同じイベントを再送しても追加の修正が始まらないことを検査する。ログに残す識別子は Task ID、Run ID、試行番号、内部 SHA、CI 実行 ID とジョブ ID。GitHub の参照元 SHA と、テスト定義を追加した内部 SHA は別の値になる。
4. [編集用 Sandbox](edit.ts) は使い捨ての作業領域を持つ。[Controller 用のポリシー](../sandbox/workloads.ts) は編集用のイメージとコマンドを照合し、隔離テストの HTTP サーバーを起動するコマンドも拒否する。[起動前の通信制御](../network/) と NetworkPolicy で外部との送受信を拒否し、ServiceAccount トークンはマウントしない。起動時と Ready 判定時に eth0 の識別子を検証する。Ready 後に対照用 Pod への接続が 2 回タイムアウトすることを確かめ、権限を再確認してから失敗件数と対象ファイルを渡す。管理側で期待する編集だけを取り出し、Pod と Sandbox の消滅を確認する。
5. 編集後に再度権限を確認してから管理側が修正を内部 Git に保存し、別の Runner でテストする。成功した場合は新しい clone から対象 SHA を取り直し、差分とファイル内容が一致することを確認する。クラスタの片付け後にも A の権限を再確認し、成功時だけテスト件数と確認済みの差分を返す。

## 2027-01-01 の実測

WSL2 で [Gitea の実機検証](../gitea/) と同じ構成と [Agent Sandbox v1.0.15](../sandbox/) を使った。各行は独立したクラスタでの実行。CI の番号は Gitea 内の Run ID と Job ID で、この検証では両方とも同じ番号だった。

| 条件 | Task ID / Iris Run ID | 内部コミットと CI | 終了時の確認 |
| --- | --- | --- | --- |
| Kiro Crew・標準 KAS | `3c0b1823-3062-48a9-a8b5-22929341b040` / `e34ca3d4-163a-4559-b4ac-cc47440009b5` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。TaskRunner で修正とレビュー各 1 回、差分復元に成功 |
| GitHub CLI・取得後も本人 ID を照合 | `9c9aed60-25a4-4d4c-88d5-875a2328cdcf` / `5f312a95-c9e4-4fcc-a302-d87fb34317d2` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。毎回ファイル取得前後の本人 ID が一致。復元した差分も一致 |
| GitHub CLI・組織オーナー | `2c332a76-187f-4a4c-b58a-6f86cef39ffd` / `1d58608c-48ca-40d2-a697-b8a0a32ebaa0` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。非公開リポジトリから固定ファイルを読み、固定処理で修正して差分を復元。上流の変更なし |
| Kiro CLI・push 直前の再認可 | `46269b5b-1c9c-43f2-aa1f-8418bcb18caa` / `f44ea371-583f-4c8b-9ac1-ef3e6ed76af2` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。残枠確認と修正案の照合に 14,171 ms。依頼 1 件。再認可と差分復元に成功 |
| Kiro Crew・TaskRunner とローカル推論 | `35c54279-3723-4cd7-a4fb-7adbd87ea9d5` / `b61a2e05-8ab8-4b35-b71a-a5ccfc0598cb` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。推論 1 件、96 トークン、TaskRunner の確認を含め 14,368 ms。合成セッションを使用。差分を復元 |
| Codex ACP・ローカル推論 | `b5054917-20df-4135-b729-8f7fdb56dd83` / `4eee12aa-6781-4782-8b05-495a1fca5c16` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。推論 1 件、96 トークン、ACP 起動から外部再検証まで 3,701 ms。追加要求 1 件を拒否し、差分を復元 |
| Runner 起動中の失効 | `0ec6c49c-5f13-4fd5-b158-3a0d9078bc1c` / `82d6bf1f-9729-4fcc-8281-f0693a0e1b85` | 1 で 0/2 成功。修正の push を拒否し、2 台目の Runner を削除 | `revoked`。内部ブランチは `327dc49` のまま。次の CI と成果物なし |
| Kiro CLI・起動内容の制限後 | `61ab54ef-68b1-4ce4-bbea-9e7e36cc1c61` / `fb4b411e-fcda-437e-ba7d-626d3aabbb67` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。依頼 1 件、修正案の取得と照合に 5,684 ms。編集用の Pod 定義だけを許可し、変更した 10 件を拒否。差分復元も成功 |
| Kiro CLI・権限縮小後 | `eb454050-85ba-498b-9995-58d9d74d38a5` / `4fd69202-6104-433a-96c9-da19749e4a12` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。依頼 1 件、修正案の取得と照合に 6,835 ms。[権限の確認 11 件と Pod 作成条件の確認 8 件](../sandbox/#controller-に付与する権限) がすべて想定どおり。差分復元も成功 |
| Kiro CLI | `ce5e78c1-b0a9-4fca-a2b9-1d417317375c` / `094e9b03-bef9-486d-a27b-3488d8157abc` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。依頼 1 件、修正案の取得と照合に 5,676 ms。Sandbox で適用し、差分を復元 |
| 固定処理 | `89e08be3-5aa1-41fd-ab7e-799473d73045` / `0cec5374-131d-4e31-b0a7-0dfa8804b6a6` | 1 で 0/2 成功 → 2 で `e2f33eb` が 2/2 成功 | `succeeded`。新しい clone の差分を照合して返却 |
| キャンセル | `47640274-bf1b-4ac6-a1f5-3bb3c099c981` / `0dd2fc24-4801-41b6-922e-868f3a2b8ce1` | 1 で 0/2 成功。Sandbox の起動後に停止 | `cancelled`。編集・修正コミット・次の CI・成果物なし |
| 上限 | `56865f34-0e62-4b8d-9c6e-94deab43358b` / `9d096627-1c54-4e90-850c-d618c8e8ab81` | 1 → 2 で `486e812` → 3 で `0f9ba8d`。各 0/2 成功 | `failed`。再修正 1 回で停止、成果物なし |

Kiro CLI の実測は Kiro CLI 2.37.0、v2 エンジン、ACP v1 を使用した。GitHub CLI の行は実際の組織オーナー 1 人で実行し、ほかの行は疑似 A・B を使った。初期の Kiro の 3 実行では Runner 6 台すべてで、初回から Gitea への接続成功と対照先のタイムアウトを確認した。

再修正の上限は Controller の権限縮小後にも再検証した。Task `1a0b87c8-485e-4881-bddc-273149be79b9`、Run `984a45ed-bfd7-4c88-b9df-577ae0feea1b` でも CI 3 回目で停止し、成果物を返さなかった。

初期 SHA は各実行で `327dc493dfbc7e2c3edfd4de12bfa63efc96a20f`。成功時の修正 SHA は `e2f33ebf37b6474b9357ab08a5a702daf7c2dfbd`。再送したイベントはすべて `ignored` となった。CI ごとに別の Runner を作成し、終了後に削除した。編集用 Pod・Sandbox・PVC が残っていないことを確認してから各クラスタを削除した。

[オフラインテスト](transport.test.ts) では GitHub API とクラスタ側のスクリプトを置き換え、同じ `--github` の起動経路で管理側と子プロセスの通信を検査した。A・B のトークンやホストの kubeconfig を引き継がず、復元後の権限確認で閲覧不可になった場合は差分を出力しなかった。[一般メンバー A の失効](../identity/#一般メンバーの実測) は Web 認可で別に測定した。

## GitHub CLI を使う場合

[組織オーナーの確認手順](../identity/#github-cli-で固定ファイルを読み取る) に従い、`npm run poc:github:cli -- OWNER/REPO` を実行する。管理者本人の権限と固定ファイルを毎回確認する。編集は固定処理だけで、B の認可試験は行わない。App と CLI は別のコマンドで起動し、一方の失敗時はその場で終了する。

[オフラインテスト](transport.test.ts) で、ワーカーに GitHub CLI のトークンや設定ディレクトリを渡さず、内部 Git への修正の push 直前に読み取り権限を確認できない場合は処理を止めることを確認した。

## GitHub App を使う場合

[Web 認可を使った一般メンバーの測定](../identity/#一般メンバーの実測) では、非公開の検証用リポジトリに Read を直接付与した A が固定ファイルを取得した。モデルを使わずに編集し、Gitea で初回 0/2、修正後 2/2、Sandbox を破棄して同じ差分を復元するところまで成功した。その後、同じ本人の閲覧権限を外して配信停止を確認した。管理者の認証情報はファイル取得や編集、CI に使っていない。表の 3 ハーネスの試験とこの本人認可の試験は独立している。

[本人権限の手順](../identity/) に従い、検証先と 2 人分の GitHub App User Access Token を設定する。`node poc/identity/run.ts --github --preflight` が通ったら、A の権限を外す前に `npm run poc:e2e -- success --github` で実行する。上流から読む対象は非公開のテスト用リポジトリの `add.js` だけで、テストとワークフローは Iris 側の固定版を使う。本人トークンは管理側でのみ使用する。失効や確認エラーは拒否として扱う。

強制終了時の片付けは [Gitea の手順](../gitea/) を参照。通常実行で使う一時リポジトリや資格情報は各実行に限定し、Docker のイメージキャッシュは残す。外部から届く Webhook の検証、プロセス再起動をまたぐ重複防止、ログの常時配信はこの検証の対象外。

## API から Agent Sandbox まで

[managed.ts](managed.ts) は Hono のプロセス内リクエスト、使い捨て PostgreSQL 17、[Run Controller](../../apps/controller/) と既存クラスタの Agent Sandbox を接続する。認証と本人のリポジトリ権限は模擬する。外部に HTTP サーバーを公開せず、実リポジトリ、認証情報、モデルは使わない。固定 SHA は照合用で、実行対象は固定の通信試験だけ。

[PostgreSQL の試験](../../packages/tasks/#試験) のローカルイメージと、[既存クラスタの通信試験](../network/#agent-sandbox-と-cilium-の実測) と同じ構成と権限が必要。既存の `iris-runs` に試験用 Sandbox を順次作成し、対照用の一時名前空間と共に終了時に回収する。

```sh
npm run poc:e2e:managed -- --context CONTEXT
```

- Task と Run を API で登録し、同じ Run の再登録が 409 になることを確認する。2 ワーカーが同時に取得を試み、1 件だけを起動する。DB への再接続後にも再取得を拒否する。
- 成功、稼働中の API キャンセル、実行中の模擬失効を順に検査する。キャンセルと失効は DB・認可の監視から停止シグナルまでを通す。削除は UID を条件とし、子 Pod も消えるまで待つ。
- 権限がある場合は JSON と SSE の終端を確認する。模擬失効後は状態の取得を 403、SSE を本文のない 204 で拒否し、DB 側は停止状態にする。

実行環境を作成した後に管理プロセス自体を強制終了する障害や、実際の GitHub App での失効はこの試験の範囲外。強制終了時は [通信試験の復旧手順](../network/#agent-sandbox-と-cilium-の実測) に従う。各 Sandbox の期限は 120 秒。

2027-01-02（JST）に 3 ノードの既存クラスタとローカルの PostgreSQL 17 で実測。3 Run に対し Sandbox の作成は 3 件、競合と再接続時の起動拒否は計 6 件だった。正常終了と API 停止は JSON と SSE の状態が一致した。模擬失効では実行中の SSE が 8 秒以内に次のデータを送らず終了することを、他の GET や再接続を行う前に確認した。失効後の GET は 403、SSE は 204。3 件とも Sandbox、子 Pod、対照用の一時名前空間を回収した。
