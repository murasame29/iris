# 承認から Draft PR 作成までの手順

[submission.ts](submission.ts) は管理側で `submissions({ consume, checks, transport })` を生成し、`submit(approvalId, actorId, signal)` を 1 回呼ぶ。本人 ID は認証済みの値を渡す。`consume` は [承認の照合と一度限りの消費](draft.ts) を担う。[GitHub 用の実装](publish.ts) は管理端末のライブラリとして追加した。現行の Web と常駐版の RPC からは呼べない。画面の「Iris 内で承認」は外部提出を一切許可しない。

1. 承認がない場合や本人が異なる場合は送信しない。承認された本人、リポジトリ ID、Run、試行、修正 SHA から専用の `iris/<識別子>` ブランチ名を決める。
2. 本人の権限で承認済みの修正 SHA を新規ブランチとして発行する。接続側は `onlyIfAbsent: true` を作成と同時に保証する。既存ブランチの更新・強制 Push・削除は行わない。
3. 書き込み権限を再照会し、上流の提出先と専用ブランチの先端、最新の Run・試行、内部の修正 SHA、CI の実行記録を照合する。全条件を満たしたときだけ `draft: true` で提出し、応答の本人、リポジトリ ID・名前、両ブランチ・SHA、Draft 状態と PR 番号を確認する。

| 結果 | 確認できた範囲 |
| --- | --- |
| `denied` / `cancelled` | 最初の書き込み前に拒否または中止した。承認は消費済みの場合がある |
| `branch_exists` | 専用ブランチが既存のため変更を見送った |
| `branch_unknown` | ブランチ作成を依頼し、正しい完了応答を得られなかった |
| `branch_only` | 新規作成を確認した。PR 作成は依頼していない |
| `draft_unknown` | PR 作成を依頼し、正しい完了応答を得られなかった |
| `created` | 承認内容に一致する Draft PR の番号を確認した |

中断や応答喪失があっても自動再送や巻き戻しはしない。呼び出し側で期限を設定し、結果不明の場合は専用ブランチと PR の実態を照合する。実接続では本人の権限だけを使い、暗黙の再試行を禁止する。照合後から書き込みまでの先端移動や権限変更はこの関数だけでは防げない。接続側で条件を保証できなければ送信を止める。再起動をまたぐ送信状況の記録と復旧も別途必要になる。

## GitHub への送信境界

管理端末で `submitGitHub(options, expected, approvalId, actorId, signal)` を使う。管理側が本人を確認し、対象と差分、CI を提示したうえで GitHub への公開を明示的に承認してもらう必要がある。`consumePublication` はこの専用の承認を一度だけ消費し、`action: "publish-draft"` と完全な承認記録を返す。記録が異なれば認証情報の取得前に停止する。既存のローカル承認をこの形式に変換してはならない。本人用の OAuth 資格情報だけを管理側から渡す。呼び出し期限は最大 120 秒。

- [Git の送信](repository.ts)は取得時の本人・書き込み権限・リポジトリ・ブランチ・ベース SHA が一致する生存中の内部 Git を使う。差分を再検査し、承認済みの SHA を 1 つだけ指定する。空の expected value を指定した `--force-with-lease` により、既存ブランチへの fast-forward も拒否する。Git の設定ファイル、引数には認証情報を書かない。専用の Git 子プロセス環境だけにリポジトリ限定の認証ヘッダーを渡す。
- [GitHub との照合](github.ts)は本人、リポジトリ ID・名前、公開状態、権限、既定ブランチと [Git ref](https://docs.github.com/en/rest/git/refs#get-a-reference) を読み直す。[Draft PR の作成](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)は同じリポジトリの専用ブランチに限定する。本文には両 SHA と件数を使い、プロンプトやログを含めない。リダイレクトと自動再送は禁止する。
- 2 つの書き込み前にそれぞれ権限と最新の内部検査も再確認する。照合と外部書き込みは単一トランザクションにはできない。書き込み後の応答が合わなければ成功扱いしない。
- 実 Git の試験では一時 bare リポジトリにだけ push し、GitHub REST は模擬応答を使う。実 GitHub との通し試験、専用の承認 UI と記録、送信結果の永続化は残っている。

```sh
node --test --test-isolation=none packages/internal-git/{submission,repository,github,publish}.test.ts
```
