# Kiro CLI で加算の修正案を 1 回だけ照合する

[Issue #5](https://github.com/murasame29/iris/issues/5) のうち、Kiro CLI 2.37.0 の [v2 エンジン](https://kiro.dev/docs/cli/acp/) と ACP プロトコル v1 の組み合わせを対象とする。通常のテストや `npm run poc:harness` は実モデルを呼ばない。

## 実行条件

WSL の `~/.local/bin/kiro-cli` にログイン済みであること。リポジトリのルートで実行する。

```sh
# 合成イベントのみ。CLI やアカウントは不要
node --test --test-isolation=none poc/harness/kiro.test.ts

# 既存のログインを使って設定を検証し、セッションを作成。プロンプトは送らない
node poc/harness/kiro.ts --check-agent
```

`ready` の場合に限り次へ進む。[Kiro の残枠](https://kiro.dev/docs/cli/reference/slash-commands/#usage) と [契約の課金設定](https://kiro.dev/pricing/) を確認し、**プラン内の残枠だけを使用できる場合に限って**次のコマンドを実行する。有料追加分に移り得る場合や、条件を確認できない場合は実行しない。

```sh
node poc/harness/kiro.ts --included-credits-only
```

フラグは呼び出し元が条件を確認したことを示す。単体、キャンセル、Sandbox、通し検証のいずれでも、実行直前に [Kiro Free のプラン内残量](#kiro-free-のプラン内残量を確認する) を調べる。残り 1 クレジット未満、残量不明、別プランの場合は依頼を送らない。課金上限の設定や枠の予約はできない。送信する [`session/prompt`](https://agentclientprotocol.com/protocol/v1/prompt-turn) は最大 1 回で、自動再試行しない。CLI 内部の処理回数や消費クレジットは一定ではない。失敗・タイムアウトでも送信後には消費され得る。

## 確認する内容

- 空の作業ディレクトリと一時 HOME に [専用エージェント](https://kiro.dev/docs/custom-agents/configuration-reference/) を用意する。ツール、事前許可、追加リソース、フック、MCP は空にする。既存の Linux データディレクトリを `XDG_DATA_HOME` で CLI に渡す。プローブは認証ファイルを開かず、コピーもしない。通常の設定は書き換えないが、CLI 自身が既存ストアにセッションや認証更新を保存する可能性はある。
- 選択されたエージェントを確認した後、固定の加算関数と失敗件数 2 件だけを含む依頼を送る。作業ツリーや CI ログを渡さない。ツールや権限を要求されたら中止する。出力は 256 KiB、ACP の実行は 60 秒を上限とする。
- `matched` は、元のファイルの `-` が `+` に替わった答えと一致した場合だけ返す。末尾の改行 1 個は省略可。単体プローブは回答を実行・保存・表示しない。プログラムから呼び出す場合も、既知の正解と一致した本文だけを返す。`prompts` はプローブが送信を試みた回数で、請求額を示す値ではない。ファイル編集、実テスト、Sandbox 内でのハーネス実行は別の検証になる。

## 2027-01-01 の実測

WSL2 で Kiro CLI 2.37.0 の v2 エンジンを使った。`--check-agent` は 4,366 ms で `ready`、送信 0 件。別の実行では `session/prompt` を 1 件送り、6,245 ms で `matched`。いずれもプロセス起動からの経過時間。応答は `return a + b;` に直したファイルと一致した。実モデルの識別子と、この 1 回だけの消費クレジットは取得していない。

## 実行中のキャンセルを検証する

新しいモデル依頼を 1 件使うため、上記と同じ条件で実行する。中止しても消費クレジットが 0 になる保証はない。

```sh
node poc/harness/kiro.ts --cancel-included-credits
```

依頼送信から 250 ms 後に [ACP の session/cancel](https://agentclientprotocol.com/protocol/v1/prompt-turn) を同じセッションへ 1 回だけ送る。応答が `stopReason: cancelled` なら合格。通常終了、応答前のプロセス終了、期限切れは不合格にする。中止後に届いた本文も修正案として返さない。

2027-01-01 の実測では、依頼 1 件に対し CLI がキャンセルを通知し、起動から終了まで 4,702 ms だった。プロバイダー側の処理終了時刻や消費量は未確認。

## Kiro Free のプラン内残量を確認する

```sh
node poc/harness/kiro-usage.ts --check-free
```

[利用量の確認](kiro-usage.ts) は通常のテストでは起動しない。WSL で使用中の Linux ログインと空の一時 HOME を使い、CLI 2.37.0 の `/usage` を呼び出す。Kiro Free の推定使用量 `used` とプラン内の総量 `total` だけを返す。追加購入分、ボーナスの明細、識別情報は出力しない。版違い、プランや残量が不明、表示形式の変更、残量不足ではエラーになる。

これは実行時点の推定値。クレジットの予約やプロバイダー側の課金上限の設定は行わない。他の同時利用や集計の遅れにより、前後の差が 1 回の正確な利用量になるとは限らない。
