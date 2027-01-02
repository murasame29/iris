# Kiro CLI ドライバ

`kirocli.Kiro` は `harness.Driver` の実装。Kiro CLI を ACP (v1) の子プロセスとして起動し、`session/prompt` を 1 回だけ送って `harness.Proposal` を受け取る。適用と検査は共通層 (`harness.Run`) が行う。

## 設定

| 項目 | 内容 |
| --- | --- |
| `Path` | Kiro CLI の絶対パス。配布・同梱しない |
| `Args` | 空なら `acp --agent-engine v2 --agent iris-edit --trust-tools=`（[poc/harness/kiro.md](../../../../poc/harness/kiro.md) で 2.37.0 を実測した引数） |
| `DataHome` | 既存ログインを読む `XDG_DATA_HOME`。複製しない |
| `AllowIncludedCredits` | 既定 `false`。`false` の間はプロセスを起動せず `ErrCreditsNotAllowed` を返す |
| `CheckCredits` | 送信直前に呼ぶ残量確認。エラーなら送信しない（PoC の `kiro-usage.ts` 相当は未移植） |

## 安全条件

- 専用エージェントはツール、フック、MCP を空にして一時ディレクトリに書く。MCP は使わず、`session/new` の `mcpServers` は空。`_kiro.dev/mcp/` の通知は拒否する。
- `fs/write_text_file`、`terminal/*`、`session/request_permission`、`tool_call` の通知、未知の要求は拒否し、`ErrDenied` で失敗にする。読み取り (`fs/read_text_file`) はスナップショットにあるファイルだけを返し、範囲外は JSON-RPC エラーを返す。
- 子プロセスは新しいプロセスグループで起動し、期限、キャンセル、終了時にグループごと `SIGKILL` する。環境変数は `HOME` (空の一時ディレクトリ)、`PATH` などだけ。
- 標準出力は合計 256 KiB、回答本文は 96 KiB まで。不正な JSON、未知のメンバー、余分な文字列、`end_turn` 以外の終了は失敗にする。再試行しない。

## 試験

実際の Kiro CLI やモデルは使わない。テストバイナリ自身を偽 ACP エージェントとして起動する。`go test -race ./internal/harness/...`。

## 未検証

- 実際の Kiro CLI との接続。ACP メッセージの形は仕様と PoC の記録に合わせたが、`fs/read_text_file` を CLI が呼ぶか、`agent_message_chunk` のみで回答が届くかは未確認。
- 実モデルの応答が Proposal の JSON 形式に従うか。
