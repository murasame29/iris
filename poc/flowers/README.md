# flowers での単一ファイル編集と隔離 CI

[公開リポジトリのレビュー画面](../web/)から実行する。管理端末で本人と対象を確認し、モデルが提案した置換を flowers の Agent Sandbox に適用する。編集前後の結果、内部 Git の累積差分、Iris 内での承認を確認できる。GitHub への push、PR 作成、GitHub Actions の起動は行わない。

## 起動

Linux 版 Node.js 24.11.1、Git、prlimit、ログイン済みの gh、kubectl と [指定モデルの準備](../web/#起動)が必要。リポジトリのルートで `npm ci --ignore-scripts` を実行する。同じ端末では以下の 3 つのうち 1 つだけを使う。

| コマンド | DB と履歴 |
| --- | --- |
| `npm run connect:flowers -- --context admin@flowers murasame29/iris` | [常駐 Web、API、Controller](../../apps/resident/) と常駐 PostgreSQL。管理端末の Docker は不要 |
| `npm run demo:flowers -- --context admin@flowers murasame29/iris` | Web、API、Controller を端末で実行。flowers の常駐 PostgreSQL に接続 |
| `npm run demo:github -- --context admin@flowers murasame29/iris` | 使い捨てのローカル PostgreSQL。Docker が必要 |

既定のモデルは Ollama。[Kiro CLI](../harness/kiro-edit.md) を選択肢に加える場合だけ末尾に `--kiro-included-credits` を指定する。Kiro を選ぶと選択したファイルの全文と指示を外部へ送信する。各回の送信前にプランと推定残量を確認する。クレジットは予約できない。

端末に表示された一度限りの URL を本人のブラウザで開く。URL は共有しない。Web と API は `127.0.0.1:4317` で動作する。Ctrl+C で停止する。1 セッション最大 20 回、同時実行 1 件、1 回 4 分まで。実行中の公開状態、権限、ブランチ先端を再確認できない場合は新しいセッションでやり直す。クラスタや DB への接続に失敗しても、実行環境やモデルを自動で切り替えない。

## どこで何が動くか

| 場所 | 処理 |
| --- | --- |
| 管理端末 | 本人の gh、モデル接続、一時的な内部 Git。公開ファイルとベース SHA を照合し、提案を一意に適用できる置換 1 件に制限する |
| flowers の `iris-runs` | 1 回の編集に編集前検査、編集、編集後検査の 3 つの Sandbox を使う。ファイルと置換内容は標準入力で渡す。GitHub、モデル、DB の資格情報を渡さない |
| flowers の `iris` | 常駐 PostgreSQL 17。単一レプリカ、Longhorn SSD 1 GiB。外部公開なし。`connect:flowers` はこの名前空間の常駐 Web・API・Controller に接続する。`demo:*` は 3 つを管理端末で起動する |

[実行処理](runtime.ts)は [Agent Sandbox の導入条件](../network/#agent-sandbox-と-cilium-の実測)、通信拒否ポリシー、Sandbox と Pod の所有関係、CiliumEndpoint と Pod の UID、実行ユーザー、イメージ、制限と一時領域を確認する。各 Sandbox は 1 回だけ使い、UID を指定して削除し、子 Pod の消滅まで確認する。編集後は実ファイルを読み戻して提案と照合し、管理端末でコミットした内容を再取得して別の検査環境へ送る。

[検査プログラム](worker.ts)は [共通の静的検査 2 件](../ci/static.md)を行う。`murasame29/iris` の `fixtures/add/add.js` のみ、既知の元ファイルまたは修正版とバイト単位で一致した場合に、同一内容の固定実装で `add(2, 3)` と `add(2, -3)` を確認する。未知の実装は加算試験を不合格にする。任意の取得コード、リポジトリ内の CI 設定、パッケージのインストールスクリプトを実行しない。

## 保存と再起動

`connect:flowers` は常駐版の Pod が DB のアプリ用パスワードを読み、専用の ClusterIP に接続する。`demo:flowers` は `iris-postgresql-0` の親 StatefulSet と UID、Ready 状態を検査する。管理端末はアプリ用 Secret だけを読み、非特権ロール `iris` として接続する。転送先はランダムなローカルポートに限定する。接続先が変わった場合や転送が失われた場合はセッションを停止する。再接続時は [001〜007](../../packages/tasks/) をトランザクション内で照合し、未適用分を順に適用する。適用履歴やテーブルの不整合は自動で上書きしない。

- 指示本文、リポジトリ情報、実行状態、差分、検査結果、承認記録はサーバーを閉じても DB に残る。入力に秘密情報を含めない。失敗した指示も保存され得る。
- 再起動後に表示するのは、本人と対象の ID、正式名、ブランチ、現在の先端 SHA が一致し、検査と差分を照合できた成功履歴のうち最新 20 件。表示のたびに GitHub の権限を再確認する。先端が更新されると以前の履歴は画面に出ない。これは DB からの削除を意味しない。
- 内部 Git は終了時に破棄する。保存済みの差分を確認・コピーできるが、再承認や前回の修正からの続行はできない。履歴の件数は新規セッションの実行上限に含めない。
- データ保持期限、自動バックアップと復元、障害後の実行再開は未検証。共有・公開サービスには使用しない。

## 試験

`npm run check`、`npm run test:postgres`、`npm run test:web` は実クラスタを使用しない。[常駐 Web の実機試験](../../apps/resident/#実機試験) と以下の端末版試験には Playwright の Chromium を用意し、起動中のデモを停止する。

```sh
npm run test:flowers -- --context admin@flowers --kiro-included-credits
npm run test:flowers -- --context admin@flowers --kiro-included-credits --follow-up
npm run test:flowers:history -- --context admin@flowers
```

1 行目は加算関数を 1 回編集する。2 行目は `packages/harness/README.md` の見出しを 2 回編集し、累積差分と引き継ぎ元の SHA を検証する。両方とも実モデルを使用し、チェック後に Web と DB 接続を閉じ、別セッションで保存内容を照合する。3 行目は既存の成功履歴を検査し、モデルを呼び出さない。現在の先端に対応する成功履歴が 1 件以上必要。

2027-01-02 JST に公開リポジトリ `murasame29/iris` と Kiro CLI で確認した。修正 SHA は検証用内部 Git のもの。

| DB | ベース → 修正 | 検査結果 |
| --- | --- | --- |
| ローカル一時 DB | `9e8af57 → 8f9b06f` | 加算関数の修正で 2/4 → 4/4 |
| flowers | `bd156d8 → 86046f1` | 加算関数の修正で 2/4 → 4/4。別セッションで承認済みの差分と検査 ID を復元 |
| flowers | `bd156d8 → ec73b6a → 3d360dd` | 見出しの修正と追加指示で各回の前後とも 2/2。再接続後に 3 件を復元し、最後の承認、引き継ぎ元、差分と検査結果を照合 |
