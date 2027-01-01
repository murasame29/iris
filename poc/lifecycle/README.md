# Run の停止と CI 通知の再送

[Issue #6](https://github.com/murasame29/iris/issues/6) のうち、同じ修正を二度起動しないための判定と、終了後の成果物の扱いを検証する。リポジトリのルートで次を実行する。外部サービスや API キーは不要。

```sh
node --test --test-isolation=none poc/lifecycle/*.test.ts
```

## 進め方

1. 管理側で `createRun({ taskId, runId, baseSha }, cleanup)` を作る。`cleanup` は終了時に 1 回呼ぶ同期関数。呼び出し側が Sandbox と Runner の回収を担当する。
2. 信頼済みの管理側で対象コミットと CI 実行 ID を確定し、`run.track({ attempt, sha, ciRunId })` に登録する。重複、順番違い、SHA や CI 実行 ID の使い回しは `false` となる。
3. `run.receive({ taskId, runId, attempt, eventId, report })` に検証済みの通知を渡す。`runId` は Iris の実行 ID、[Report](../ci/verify.ts) の `report.runId` は CI 実行 ID を表す。`eventId` は通知元が配信 ID を発行する場合に指定する。ポーリング時も各試行の結果を 1 回だけ消費する。
4. `repair` が返ったときだけ次の修正を開始する。キャンセル時は `run.cancel()`、権限失効時は `run.revoke()` で停止する。通知が届かない場合の期限管理とキャンセルは呼び出し側が行う。

| 入力 | 期待値とオフライン検証結果 |
| --- | --- |
| 初期状態（試行 0）で加算テストが失敗 | `repair` で初回修正へ進む。初期状態がすでに成功なら検証条件を満たさず `failed` |
| 初回修正（試行 1）でテストが失敗 | 再修正を 1 回だけ許可 |
| 再修正（試行 2）でも失敗 | `failed` で終了。次の試行は拒否 |
| 修正後に固定の 2 件が成功 | `succeeded` で終了 |
| 0 件、スキップ、不完全な集計 | `failed` で終了。再修正を起動しない |
| 再送、過去の SHA、別の Task・Run・試行・CI 実行 ID、レポート欠落 | `ignored` で待機中の試行を維持 |
| 修正待ちや CI 実行中の停止、その後の通知 | 回収処理を 1 回だけ呼び、後続通知を無視 |

成功後の `await run.artifact(authorize)` は毎回本人の閲覧権限を照会し、許可時だけ識別子、SHA、テスト件数と成功件数を返す。`authorize` は同期または非同期で真偽値を返す関数。拒否・照会失敗・照会中に発生した失効では結果を破棄し、再許可しても元の成果物は戻さない。回収処理の例外は呼び出し側に伝え、成果物を開示しない。

状態は 1 プロセスのメモリ内に限る。テストでは合成した CI 通知と回収処理の呼び出し回数を検査する。実際の Pod 削除、本人認証、外部から届く通知の真正性、プロセス再起動をまたぐ重複防止はこのテストの対象外。
