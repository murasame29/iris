# Draft PR の提出判定

[ADR 0001 §5](../../docs/adr/0001-m0.md) の承認条件を [draft.ts](draft.ts) で検査する。API や GitHub には未接続で、Push や PR 作成は行わない。

1. 管理側で `draftApprovals({ current, canWrite })` を作る。本人が差分と CI を確認して明示承認した記録だけを `register(approvalId, draft)` に渡す。承認 ID は管理側が発行し、同じ通知の再送には同じ ID を使う。リクエスト本文や Agent 出力から承認を登録しない。
2. 提出直前に `consume(approvalId, actorId)` を呼ぶ。`actorId` は認証済み本人の ID。管理側の `current` は [最新の Run](../tasks/store.ts)、提出先のリポジトリ ID・名前・ブランチ・上流先端、内部の修正先端、信頼済みの CI 記録を再取得する。`Draft.sha` は試行 1 または 2 の修正コミット。CI では同じ SHA、Run・Job ID、テスト定義の SHA、予定件数の全件成功と終了コード 0 を要求する。`canWrite` で承認先への本人の書き込み権限を再照会し、その間に先端や CI が変わっていないか `current` で再取得する。
3. 全条件を満たした 1 回だけ、変更不能な承認内容が返る。`undefined` なら提出しない。照会失敗や不一致には再承認が必要。`cancel(approvalId, actorId)` は本人の照会中でも有効。照会の期限は接続側で設定する。

二重消費の防止は同一プロセスの同一インスタンス内に限る。実際の提出には永続化とトランザクション、判定後に上流が動いた場合の停止、送信結果が不明な場合の照合が必要。

```sh
node --test --test-isolation=none packages/internal-git/draft.test.ts
```
