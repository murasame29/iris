# 承認から Draft PR 作成までの手順

[submission.ts](submission.ts) は管理側で `submissions({ consume, checks, transport })` を生成し、`submit(approvalId, actorId, signal)` を 1 回呼ぶ。本人 ID は認証済みの値を渡す。`consume` は [承認の照合と一度限りの消費](draft.ts) を担う。[GitHub 用の実装](publish.ts) は管理端末で実行する。このブランチでは、[常駐版](../../apps/resident/#github-に-draft-pr-を提出する場合)への接続時に `--allow-draft-pr` を明示し、本人が書き込める公開リポジトリ 1 件を指定した場合だけ、Web から提出できる。利用には常駐イメージ、接続 CLI の固定値と DB の更新が必要。端末で起動するデモや過去の保存履歴は対象外。

「GitHub に提出…」で対象と公開内容を確認し、チェックを入れて作成を指示すると、その Run 固有の提出承認を消費する。「Iris で承認」や「ローカルで承認」で記録した Run は提出できない。公開ブランチの push や Draft PR の作成で GitHub Actions が起動し、料金が発生する可能性がある。

1. 承認がない場合や本人が異なる場合は送信しない。承認された本人、リポジトリ ID、Run、試行、修正 SHA から専用の `iris/<識別子>` ブランチ名を決める。
2. 本人の権限で承認済みの修正 SHA を新規ブランチとして発行する。接続側は `onlyIfAbsent: true` を作成と同時に保証する。既存ブランチの更新・強制 Push・削除は行わない。
3. 書き込み権限を再照会し、上流の提出先と専用ブランチの先端、最新の Run・試行、内部の修正 SHA、CI の実行記録を照合する。全条件を満たしたときだけ `draft: true` で提出し、応答の本人、リポジトリ ID・名前、両ブランチ・SHA、Draft 状態と PR 番号を確認する。

| 結果 | 確認できた範囲 |
| --- | --- |
| `pending` | DB に送信枠を確保した。処理中、切断、応答喪失のいずれもあり得る。書き込みの有無は未確定 |
| `denied` / `cancelled` | 最初の書き込み前に拒否または中止した。承認は消費済みの場合がある |
| `branch_exists` | 専用ブランチが既存のため変更を見送った |
| `branch_unknown` | ブランチ作成を依頼し、正しい完了応答を得られなかった |
| `branch_only` | 新規作成を確認した。PR 作成は依頼していない |
| `draft_unknown` | PR 作成を依頼し、正しい完了応答を得られなかった |
| `created` | 承認内容に一致する Draft PR の番号を確認した |

中断や応答喪失があっても自動再送や巻き戻しはしない。呼び出し側で期限を設定し、結果不明の場合は専用ブランチと PR の実態を照合する。実接続では本人の権限だけを使い、暗黙の再試行を禁止する。照合後から書き込みまでの先端移動や権限変更はこの関数だけでは防げない。接続側で条件を保証できなければ送信を止める。

[マイグレーション 008](../tasks/008_publications.sql) で Run ごとの提出記録を追加する。[提出記録の処理](publications.ts) は消費済みの `publish-<Run ID>`、保存したレビュー、対象リポジトリと最新 Run を照合し、外部書き込み前に `pending` を確定する。同じ Run の予約は再取得できない。確認できた結果だけを保存し、`created` では PR 番号も記録する。再接続後も保存履歴には再送操作を出さない。

## GitHub への送信境界

管理端末で `submitGitHub(options, expected, approvalId, actorId, signal)` を使う。管理側が本人を確認し、対象と差分、CI を提示したうえで GitHub への公開を明示的に承認してもらう必要がある。`consumePublication` はこの専用の承認を一度だけ消費し、`action: "publish-draft"` と完全な承認記録を返す。記録が異なれば認証情報の取得前に停止する。既存のローカル承認をこの形式に変換してはならない。[管理端末の gh](../../apps/resident/credentials.ts) は github.com の本人用 OAuth トークンだけを読み出す。環境変数のトークンは引き継がない。トークンを Web、常駐 Pod、DB、モデル、Sandbox には渡さない。管理端末の `submitGitHub` の期限は最大 120 秒。

- [Git の送信](repository.ts)は取得時の本人・書き込み権限・リポジトリ・ブランチ・ベース SHA が一致する生存中の内部 Git を使う。差分を再検査し、承認済みの SHA を 1 つだけ指定する。空の expected value を指定した `--force-with-lease` により、既存ブランチへの fast-forward も拒否する。Git の設定ファイル、引数には認証情報を書かない。専用の Git 子プロセス環境だけにリポジトリ限定の認証ヘッダーを渡す。
- [GitHub との照合](github.ts)は本人、リポジトリ ID・名前、公開状態、権限、既定ブランチと [Git ref](https://docs.github.com/en/rest/git/refs#get-a-reference) を読み直す。[Draft PR の作成](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)は同じリポジトリの専用ブランチに限定する。本文には両 SHA と件数を使い、プロンプトやログを含めない。リダイレクトと自動再送は禁止する。
- 2 つの書き込み前にそれぞれ権限と最新の内部検査も再確認する。照合と外部書き込みは単一トランザクションにはできない。書き込み後の応答が合わなければ成功扱いしない。
- 実 Git の試験では一時 bare リポジトリにだけ push し、GitHub REST は模擬応答を使う。実 GitHub への書き込みを伴う通し試験は未実施。画面試験は全リクエストを Playwright 内で処理し、DB 試験は使い捨て PostgreSQL を使う。

```sh
node --test --test-isolation=none packages/internal-git/{submission,repository,github,publish}.test.ts
npm run test:publication
npm run test:postgres
```
