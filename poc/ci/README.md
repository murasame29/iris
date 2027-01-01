# 内部 Git と CI の判定を検証する

[Issue #4](https://github.com/murasame29/iris/issues/4) のローカル検証。リポジトリルートから実行する。Node.js 24.11.1 と Git 2.43.0 で確認した。

```sh
node poc/ci/local.ts
node --test --test-isolation=none poc/ci/*.test.ts
```

`local.ts` は [加算のサンプル](../../fixtures/add) と固定のテスト定義を一時的な bare リポジトリに保存する。実行ごとに別ディレクトリへ clone し、指定 SHA でテストする。Git の通信はローカルファイルに限定している。正常終了時と例外時に作業領域、bare リポジトリ、TAP 出力を削除する。標準出力の JSON に SHA、実行 ID、終了コード、テスト件数と TAP の集計行が残る。

| 操作 | 期待値 | WSL2 での実測 |
| --- | --- | --- |
| 引き算のまま実行 | 失敗 | 0/2 成功、終了コード 1 |
| `add.js` の演算子だけを修正 | 成功 | 2/2 成功、終了コード 0 |
| テスト名を全件除外 | 不合格 | 0 件、終了コード 0、`empty` |
| README だけを変更 | 不合格 | パス判定で `skipped`、テスト起動なし |
| 前の SHA の成功を再送 | 拒否 | `staleRejected=true` |
| ワークフローの差し替え | Push 前に拒否 | `workflowRejected=true`、リモート先端に変更なし |
| 作業領域を破棄し、修正 SHA を復元 | 同じ結果 | 別の実行 ID で 2/2 成功 |

[Gitea の仕様](https://docs.gitea.com/usage/actions/comparison/)では、パスなどで除外された必須チェックが成功と扱われることがある。Iris 側では、事前に指定した SHA と実行 ID に一致し、終了コード 0 かつ固定 2 件が両方成功した結果だけを受理する。レポート欠落時も拒否する。

## Gitea Actions と比較する

[専用クラスタでの検証](../gitea/) では、ローカルの Git に保存したものと同じ [ワークフロー](../gitea/check.yaml) とテストを実行する。`local.ts` は Gitea を起動せず固定のテストを直接実行し、ホスト側の [verify.ts](verify.ts) で結果を集計する。ローカルでは任意のコードや他人のリポジトリを実行しない。

[GitHub Actions との互換性比較](../gitea/compatibility.md) にチェックアウト、テスト、成果物、権限の差と、Actions Runner Controller を再検討する条件を記録した。M0 ではタスクのコピーとログを検証終了までしか保持しない。
