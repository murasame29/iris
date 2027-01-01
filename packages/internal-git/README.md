# Draft PR の提出判定

[ADR 0001 §5](../../docs/adr/0001-m0.md) に沿って、[内部 Git の差分](workspace.md) と CI の結果を確認した本人の承認を 1 回だけ使う。承認の消費自体は Push や PR 作成を行わない。[提出処理](submission.md) では別途、書き込みの結果と上流の状態を照合する。

## 差分と CI の保存

[004_reviews.sql](../tasks/004_reviews.sql) まで適用すると、管理側は [reviewStore(pool)](review.ts) を使える。成功した試行の Git オブジェクトから生成した差分と同じ SHA の CI 記録を `record` に渡す。保存は Run ごとに 1 回。全件成功したテストの件数、実行・ジョブ ID、ワークフロー SHA と最大 256 KiB のテキスト差分を残す。生ログや指示は複製しない。入力の形式検査だけでは差分とコミットの対応は確認できないため、管理側で [Git の照合](workspace.md) を済ませる。

`read({ ownerId, taskId, runId })` は 3 つの ID が一致するときだけ記録を返す。作業ディレクトリを破棄しても復元できる。[API](../../apps/api/#成功した修正の差分と-ci) は配信前に本人の権限を再確認する。差分にはリポジトリの内容が含まれるため、DB も非公開の管理領域に置く。

## 管理側の操作

[PostgreSQL 版](persistent.ts) は [Task と Run](../tasks/) と同じ専用スキーマに `001_tasks.sql`、`002_run_requests.sql`、[003_draft_approvals.sql](../tasks/003_draft_approvals.sql) を順に適用して使う。

```ts
const approvals = persistentApprovals(pool, { current, canWrite });
```

1. 本人が差分と CI を確認して明示承認した記録だけを `await approvals.register(approvalId, draft)` に渡す。管理側が承認 ID を発行し、同じ通知の再送には同じ ID を使う。登録成功時だけ `true` が返る。入力フォームや Agent の出力から承認記録を直接組み立てない。
2. 提出直前に `await approvals.consume(approvalId, actorId)` を呼ぶ。`actorId` は認証済み本人の ID。`current` は最新の Run、提出先のリポジトリ ID・名前・ブランチ・上流先端、内部の修正先端、信頼済みの CI 記録を再取得する。試行 1 または 2 の修正 SHA、CI の Run・Job ID、テスト定義の SHA、予定件数の全件成功と終了コード 0 を照合する。`canWrite` で本人の書き込み権限を確認した後、再度 `current` で照合する。
3. すべての条件を満たし、消費の確定を確認できた場合だけ、変更不能な承認内容が返る。`undefined` なら提出しない。`await approvals.cancel(approvalId, actorId)` で本人が取り消せる。照会の期限は接続側で設定する。

## 再接続と取り消し

DB の複合外部キーで Task の所有者、成功した Run のベース SHA、成功した試行の番号と修正 SHA を固定する。保存するのは識別子、提出先、SHA、テスト件数、状態と日時。資格情報、指示本文、差分、生ログは承認テーブルに保存しない。

| 状態 | 次の操作 |
| --- | --- |
| `pending` | 1 接続だけが `checking` に更新できる。本人による取り消しも可能。 |
| `checking` | 外部照会の前に予約をコミットする。照会中は DB 接続を占有しない。別接続からの取り消しが先に確定すると、元の照会が成功しても消費できない。 |
| `consumed`、`denied`、`cancelled` | 終端。同じ ID での再登録・消費を拒否する。 |

最終更新では予約した行と同じバージョンであることも確認する。処理中の停止や DB 応答の喪失で `checking` が残っても自動再開しない。不一致や照会失敗後に再承認する場合は新しい ID が必要。すでに外部へ提出した可能性がある場合は、改めて送信する前に提出先の結果を確認する。

[メモリ版](draft.ts) の `draftApprovals` は同じ照合を単一インスタンス内で行う。`register` と `cancel` は同期関数で、二重消費の防止はそのインスタンスの存続中に限る。

## 試験

```sh
node --test --test-isolation=none packages/internal-git/draft.test.ts packages/internal-git/persistent.test.ts
```

[使い捨ての PostgreSQL](../tasks/#試験) を指す `IRIS_TEST_DATABASE_URL` がある場合に、複数接続での競合、照会中の取り消し、再接続、予約中の接続終了も確認する。未指定なら DB 試験だけをスキップする。
