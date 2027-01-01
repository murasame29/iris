# Kiro Crew の再試行とチェックポイントを検証する

[計画の検証](crew-plan.md) と同じ [2 手順の YAML](crew-task.yaml) を Kiro Crew 0.17.0 の `TaskRunner.run` に渡す。WSL2 で Node.js 24.11.1、Crew 付属の Python 3.12、Linux の `libseccomp.so.2` を使った。

```sh
# 固定の正解を使う。モデル、ログイン、外部通信は不要
crew_bin=$(dirname "$(readlink -f "$(command -v kirocrew)")")
env -i "$crew_bin/python" -I -B poc/harness/crew-exec.py "$(command -v node)"

# 任意。ホスト上の指定済みローカルモデルで修正案を 1 回取得してから検証する
node poc/harness/crew-local.ts --local
```

## 実測結果

両方の経路で次の結果を確認した。テストは毎回、[共通 fixture](../../fixtures/add/) の 2 件を Node で実行する。

| 操作 | 修正・検証の試行回数 | 結果 |
| --- | --- | --- |
| 承認を拒否 | 0・0 | `paused`。セッションもテストも起動しない |
| 承認して初回実行 | 2・1 | 初回は変更せず 2 件失敗。Crew が再試行し、修正後と検証手順でそれぞれ 2 件成功 |
| 同じ作業先と進捗ファイルで再開 | 0・0 | `completed`。完了済みの 2 手順をスキップ。テストは再実行されない |
| 同じ作業先で `fresh=True` | 1・1 | 修正済みの作業先で両手順を再実行。各 2 件成功 |

`--local` の実測で [ホスト側](crew-local.ts) は [共通のローカル推論処理](codex-local.ts) を 1 回呼び、127.0.0.1 の Ollama で `qwen2.5vl:3b` を使用した。報告値は合計 96 トークン。モデルには固定の加算課題だけを渡す。受け取ったソースは `-` を `+` に替えた 46 バイトの正解との一致をホストと Python の両方で確認する。モデルが見つからない場合や回答が異なる場合は中止し、代替サービスへは接続しない。

## 検証範囲

[実行スクリプト](crew-exec.py) は Crew 配布物の `docs/scripted-test-model.md` にある `parse_script` を使い、テスト用セッションを注入する。ローカル経路では修正案だけを実モデルから受け取り、再試行時の合成応答に組み込む。承認と自己レビューは固定応答。計画の分解、承認待ち、テスト結果に基づく再試行、進捗保存・読込は実際の TaskRunner が担う。Git 連携とテスト起動を差し替え、既知の Node コマンドの終了コードと TAP の件数を検査する。Crew 標準の OS 隔離機構、実際の KAS 認証、モデルによるツール呼び出しは検証外。

Python は空の一時 HOME と作業先を使い、fixture 3 ファイルの SHA-256 を照合する。Linux seccomp で `socket` と `connect` を子プロセスも含めて拒否する。監査フックが許す子プロセスは Crew のパス解決用ヘルパーと読み取り先を限定した Node テストだけ。Crew のゲートウェイや実エンジンは起動しない。
