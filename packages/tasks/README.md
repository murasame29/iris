# Task、Run と起動権の永続化

[ADR 0001 の状態管理](../../docs/adr/0001-m0.md) のうち、外部処理を始める前の試行の確保を PostgreSQL で行う。アプリは専用スキーマを使う `pg.Pool` を [taskStore(pool)](store.ts) に渡す。

新規 DB には [001_tasks.sql](001_tasks.sql)、[002_run_requests.sql](002_run_requests.sql)、[003_draft_approvals.sql](003_draft_approvals.sql)、[004_reviews.sql](004_reviews.sql)、[005_live_edits.sql](005_live_edits.sql)、[006_live_inputs.sql](006_live_inputs.sql)、[007_sandbox_runs.sql](007_sandbox_runs.sql)、[008_publications.sql](008_publications.sql)、[009_review_goals.sql](009_review_goals.sql) の順に一度ずつ適用する。既存の DB はアプリ更新前に未適用のものだけを順に適用する。既存の Run はハーネス・指示ともに未指定のまま残る。

公開ファイルを編集する Run は、リポジトリ ID、正式名、ブランチ、ベース SHA とパスを `iris_live_inputs` に記録する。前の変更を引き継ぐときだけ親の Run と内部 SHA を保存する。外部キーで、同じ Task・対象ファイルで検査に成功したレビューの SHA に限定する。

[flowers](../../poc/flowers/) は `iris_sandbox_runs` に編集前・編集・編集後の異なる Sandbox UID、編集元と修正後の SHA、検査結果を記録する。修正後の SHA、検査 UID、ワークフローと件数は同じ Run の成功レビューを参照する。再起動時に復元するのは、現在の本人と公開リポジトリ、ブランチ、先端 SHA が一致し、入力と検査結果を照合できた履歴だけ。DB への再接続ではマイグレーションの適用順、ファイルの SHA-256、テーブルの所有者を検査する。

`iris_publications` は [GitHub への提出](../internal-git/submission.md) 1 件につき、対象の Run、専用の承認 ID、作成予定ブランチ、状態と PR 番号を保存する。外部送信前に `pending` を確定する。同じ Run の再予約は常に拒否する。途中で停止しても自動再送しない。

`iris_review_goals` は Sandbox の検査を通過した Kiro の目標、完了条件、呼び出し回数、全文英訳チェックの有無を記録する。差分や Sandbox の検査記録と同じトランザクションで保存する。旧版の履歴には目標を後付けしない。

`ownerId` は認証済みの本人 ID を使う。呼び出し元で本人のリポジトリ権限も確認する。Task と Run の ID はそれぞれ全所有者で一意とし、管理側で発行する。ID は英数字で始まる英数字・`.`・`_`・`-` の 1〜128 文字、SHA は小文字の 40 桁の 16 進数。

| 操作 | 結果 |
| --- | --- |
| `createTask(ownerId, taskId)`、`createRun(ref, baseSha, request?)` | Task に複数の Run を作成可能。Run の初期状態は `queued` |
| `getTask(ownerId, taskId)`、`getRun(ref)` | 未所有・未登録なら `undefined`。Run は状態と最新の試行番号・SHA、選択済みなら `harness` を含む |
| `getRequest(ref)` | 所有者・Task・Run が一致した場合だけ `{ harness, instruction }` を返す。未指定の場合も `undefined` |
| `claim(attempt)` | 初回は試行 0 とベース SHA が一致する場合のみ `running` にする |
| `propose(attempt, canAdvance)` | 依頼による編集ができたとき、試行 0 の結果を `proposed` として閉じる。次の試行で初めて変更後の検査を行う |
| `retry(attempt, canRetry?)` | 現在の試行を失敗として閉じ、次の番号と未使用の SHA に限り次回の起動を許可する。ロック待ち中に停止した場合は、渡された関数で再確認し同じ試行を取り消す。上限は試行 2 |
| `cancelAttempt(attempt)` | Controller が自分の試行を停止する。実行中の番号と SHA を同じ行ロック内で照合し、古い試行からの停止を拒否する |
| `finish(attempt, "succeeded" \| "failed")`、`cancel(ref)` | 完了・失敗・停止は終端。停止は起動前・再試行待ちも可能 |

`ref` は `{ ownerId, taskId, runId }`、`attempt` は `{ ...ref, attempt: 0, sha: baseSha }` の形。変更系は成功時だけ `true` を返す。別所有者、重複、古い試行、終了後の操作は `false`、DB 障害は例外になる。

`request` は [共通ハーネス](../harness/index.ts) の `HarnessRequest`。ハーネスと指示本文を同じ Run に一度だけ保存する。未指定の Run に既定のモデルは割り当てない。ハーネスの許可リストは管理側が検査する。指示本文は PostgreSQL に平文で保存し、`getRun` では取得しない。管理側は本人の現在の権限を確認してから `getRequest` で読み、ログや応答に本文を含めない。

同じ Run の変更は行ロックで直列化し、試行の登録と Run の更新を同時にコミットする。**外部起動に進めるのは `await store.claim(attempt)` が `true` を返した呼び出しだけ**。応答喪失時には起動せず、再接続しても取得済みの権利は再発行しない。コミットと外部起動の間で停止すると起動されない場合がある。起動直前の認可・停止確認、すでに起動した環境の停止・回収、障害後の照合、CI 通知の検証と監査は呼び出し側の責務。

## 試験

リポジトリ直下で次を実行する。接続先未指定なら入力検査とコミット応答喪失の試験だけが走る。

```sh
node --test --test-isolation=none packages/tasks/store.test.ts
```

実 DB 試験には、スキーマを作成できる使い捨ての PostgreSQL を使う。`IRIS_TEST_DATABASE_URL` に `postgresql://USER:PASSWORD@127.0.0.1:PORT/DB` 形式の接続先を設定し、同じコマンドを実行する。ポートと DB 名は必須で、URL オプションは受け付けない。ランダム名のスキーマを作成してマイグレーションを適用し、旧データの移行、指示の所有者照合、8 件の同時取得、再接続、別所有者、再試行、停止と完了の競合を検証する。終了時は作成したスキーマだけを削除する。

ローカル Docker なら、次の固定イメージを用意してから `npm run test:postgres` を実行できる。[試験用スクリプト](test-postgres.sh) はループバックの一時ポートとメモリ上のデータ領域を使う。コンテナは試験後に削除する。

```sh
docker pull postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
npm run test:postgres
```

`finish(attempt, "succeeded", canSucceed)` は成功を書き込めるかを Run 行のロック取得後とコミット発行直前に照会する。Controller は停止と期限を検査する同期関数を渡す。停止を検知した場合は同じ試行だけを取り消して `false` を返す。2027-01-02（JST）の PostgreSQL 17 では Run 行・試行行それぞれで実際のロック待ちを作り、停止後にどちらにも成功が残らないことを確認した。
