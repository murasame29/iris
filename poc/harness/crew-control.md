# Kiro Crew のキャンセル・期限切れ・ツール拒否

[実行スクリプト](crew-control.py) は Kiro Crew 0.17.0 の実際の `TaskRunner.start_background` に[加算課題の 2 手順](crew-task.yaml)を渡す。WSL2、Crew 同梱 Python 3.12、Linux の `libseccomp.so.2` を使用した。

```sh
crew_bin=$(dirname "$(readlink -f "$(command -v kirocrew)")")
env -i "$crew_bin/python" -I -B poc/harness/crew-control.py
```

## 実測結果

| 条件 | 実行全体 | 修正手順 | 検証手順 |
| --- | --- | --- | --- |
| 応答待ちで対象 ID を指定して `cancel` | cancelled | cancelled | cancelled |
| `global_timeout=1` で最初の応答を 1.1 秒遅らせる | failed | passed | pending |
| 応答待ち開始から 200 ms 後、呼び出し側が `cancel` | cancelled | cancelled | cancelled |
| 手順を承認し、未許可の `write_file` を要求 | failed | failed | pending |

**実行中の手順を期限で止める場合は、呼び出し側にもタイマーが必要になる。** 今回、Crew の組み込み期限では最初の応答と自己レビューまで完了し、次の手順の直前に `Global timeout (1s) exceeded` となった。外側から `cancel(task_id, exact=True)` を呼ぶと、応答待ちのストリームが終了した。

ツールの承認者を設定しないケースでは、実際の権限判定が `reject_tool(41)` を 1 回呼び、許可は 0 回だった。その後にセッションが完了を報告しても手順は失敗し、再試行されなかった。全ケースで 2 手順目の試行は 0 回。進捗ファイルの終了状態、ランタイム解放要求 1 回、加算関数の不変も検査する。

## 検証範囲

モデルの応答・ツールの権限要求・ランタイムは合成セッションで再現する。[実 KAS の送信直前のキャンセルと親子プロセス終了](crew-live.md) は別に検証した。Git 連携と Node テストは無効で、表の `passed` は合成レビューを含む手順の判定を表す。実テストと再試行は[別の検証](crew-exec.md)で扱う。

環境変数を消去し、作業先と HOME は使い捨てとする。Crew の読み込み前に [crew-exec.py](crew-exec.py) の seccomp 設定で子プロセスを含め `socket` と `connect` を遮断する。子プロセスの起動は Crew の固定パス解決ヘルパーに限る。認証情報やモデル利用枠は不要。
