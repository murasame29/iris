# flowers の常駐版に接続する

Web、レビュー API、Run を管理する [Controller](../controller/) は `iris` 名前空間の 1 Pod で動作する。PostgreSQL は独立した StatefulSet。現在は 1 人が管理端末を接続した間だけ操作できる。外部公開用の Ingress はない。

> **このブランチの配布状況**　[接続 CLI](connect.ts) の接続先は従来のイメージ（`6d342b0` と対応するダイジェスト）のまま。ローカルのコードを更新しても常駐版の画面や DB は更新されない。以下の Kiro の完了条件と Draft PR 提出は、新イメージを配布し、接続先の固定値と DB を更新した後の機能。実 GitHub への提出は未検証。

## 使い方

Linux または WSL で Node.js 24.11.1 以上、Git、prlimit、本人の gh ログイン、kubectl の `admin@flowers` と [利用するモデル](../../poc/web/#起動) を用意する。初回はリポジトリのルートで Linux 版 npm の `npm ci --ignore-scripts` を実行する。Docker と Web のローカルビルドは不要。

WSL の Bash から次の 1 行で接続する。[起動スクリプト](connect.sh) は Windows 側の npm や CMD を経由しない。`NVM_DIR`（既定は `~/.nvm`）にある `.nvmrc` の版を優先し、見つからない場合は PATH から対応する Linux 版 Node.js を探す。インストールやシェルの PATH 変更は行わない。

```sh
bash apps/resident/connect.sh --context admin@flowers murasame29/iris
```

1. 端末に表示される一度限りの URL を同じ端末のブラウザで開く。URL は共有しない。接続には 127.0.0.1 の TCP 4317 を使用する。接続中はコマンドを動かしておく。
2. リポジトリとファイルを選び、依頼とモデルを指定する。既定はローカル Ollama。Kiro CLI を選択肢に加える場合だけ起動コマンドの末尾に `--kiro-included-credits` を付ける。起動、履歴表示、承認だけではモデルを呼ばない。
3. [検査内容と制限](../../poc/flowers/)を確認し、差分をレビューする。検査を通過した未承認の最新の修正には追加指示が可能。「変更を確認」→「Iris で承認」は確認記録だけを保存する。承認後にその Run を GitHub に提出することはできない。
4. 終了するには Ctrl+C を押す。接続を閉じても Web、API、Controller と DB は動作し続ける。作業 Git を破棄し、実行中の処理は中断する。別のセッションからは、権限と上流先端が一致する保存済みの成功履歴だけを読み取れる。先端が動いたら再接続する。

Kiro CLI を選ぶと選択した公開ファイルの全文、相対パス、依頼や途中の案を外部へ送信する。[完了条件の設定・編集・確認](../../poc/web/#モデルごとの動作) を合わせて 1 Run 最大 10 回のモデル呼び出しを行い、Sandbox と権限確認を含む実行全体で 240 秒を共有する。毎回 Kiro Free の推定残量が通常枠で 20 以上あることを確認し、超過課金の表示や残量不明時は中止する。残量は予約できない。サービス側の追加課金を無効にした環境で使用する。指示、差分、検査結果、承認記録は DB に残る。検査に成功した Kiro の目標・完了条件・呼び出し回数も再接続後に確認できる。秘密は入力しない。

## GitHub に Draft PR を提出する場合

新しい常駐版で、本人が書き込める公開リポジトリ 1 件だけを指定するときに限り、接続コマンドに `--allow-draft-pr` を追加できる。Kiro の許可とは独立しており、両方を指定しても起動や編集だけで GitHub に書き込むことはない。管理端末の gh には github.com の本人の OAuth ログインが必要。PAT や環境変数のトークンでは提出しない。

1. 最新の成功 Run の累積差分と検査を確認し、「GitHub に提出…」を開く。保存済みの履歴や「Iris で承認」を済ませた Run は対象外。
2. リポジトリ、提出先と新規ブランチ、ベースと修正の SHA、検査 ID を確認する。**公開ブランチと Draft PR により GitHub Actions が起動し、料金が発生する場合がある。** 公開してよいときだけチェックを入れ、「プッシュして Draft PR を作成」を押す。キャンセルでは送信しない。
3. 作成時は画面に表示した PR 番号から確認する。保留中・結果不明の場合は GitHub 上の専用ブランチと PR を確認する。送信を繰り返したり、残ったブランチを自動で削除したりしない。[各状態の意味と記録](../../packages/internal-git/submission.md)を参照。

## 接続と権限

| 場所 | 役割 |
| --- | --- |
| 管理端末 | [接続 CLI](connect.ts) が [Deployment → ReplicaSet → Pod](identity.ts) の所有関係、UID、Ready、ダイジェスト、ソース SHA、権限とマウント、ヘルスチェックを照合。GitHub 本人確認、公開リポジトリの一時 Git、モデル接続、許可した Sandbox 操作を担当 |
| `iris/iris-resident` | ループバックの HTTP と権限を限定した Unix ソケットで待ち受ける。1 接続だけを受け付け、Web、API、Controller と DB 接続を管理。ユーザーのトークン、kubeconfig、ServiceAccount トークンをマウントしない |
| `iris/iris-postgresql-0` | `iris-database` の TCP 5432 で常駐 Pod からの接続を受ける。アプリ用パスワードだけを常駐 Pod にマウント。管理者資格情報を渡さない。起動時に非特権ロールとマイグレーションを照合 |
| `iris-runs` | 1 回の編集で 3 つの Agent Sandbox を使う。編集前検査、編集、編集後検査に別 UID を割り当てる。DB や外部サービスへの通信を許可しない |

画面への経路は `kubectl port-forward`、管理接続は `kubectl exec -i` と [制御ソケット](link.ts)。起動 URL を使うと HttpOnly Cookie とタブ固有の値を発行する。片方だけでは API に接続できない。起動 URL は再利用できない。切断後は古いセッションを無効化する。通信が途切れるとサーバーは最後の生存確認から約 45 秒で停止処理に入る。

[端末との通信](peer.ts)は 1 フレーム 1 MiB 以内。[Git とモデル](workspace.ts) や [Sandbox](adapter.ts) の用途ごとに入力と応答を検査する。任意コマンドの実行や資格情報の返却は提供しない。モデル送信直前に毎回、本人権限と Run を再照合する。提出を有効にした接続だけが、専用の承認記録と一致する変更を管理端末から公開できる。OAuth トークンは管理端末だけで扱う。1 回の接続で最大 20 回、同時実行 1 件。管理端末の強制終了後や Pod 障害後のジョブ再開、複数人での同時利用は未対応。

## 実機試験

新イメージと DB の更新後、通常の接続を終了してから 1 つずつ実行する。ブラウザ試験は Playwright の Chromium が必要。試験中は上流の先端を更新しない。

```sh
npm run test:resident -- --context admin@flowers --kiro-included-credits
npm run test:resident -- --context admin@flowers --kiro-included-credits --follow-up
npm run test:resident:history -- --context admin@flowers
npm run test:resident:stop -- --context admin@flowers
```

最初の 2 行はそれぞれ 1 Run、2 Run を実行し、Iris 内の承認後にブラウザと管理接続を開き直す。Kiro は各 Run で複数回クレジットを消費し得る。これらの試験では GitHub に提出しない。3 行目は現在の先端に対応する履歴が 1 件以上必要。4 行目はモデル呼び出しを遮断し、ヘルスチェック、未認証の拒否、検査中のキャンセル、再接続後の旧セッション拒否を調べる。

以下は 2027-01-02 JST に従来版の flowers で実測した結果。修正 SHA は内部 Git のもの。新しい Kiro の処理と GitHub への提出は含まない。

| 操作 | 確認できた結果 |
| --- | --- |
| `fixtures/add/add.js` の修正 | `6d342b0 → 5cf4e44`。2/4 から 4/4 に改善。再接続後に承認、差分と検査 ID が一致 |
| `packages/harness/README.md` の見出し修正と追加指示 | `4e858bd → 2313c11 → 81b6256`。各回の前後とも 2/2。累積差分と保存履歴 2 件を確認 |
| モデル送信前のキャンセル | 未認証、起動 URL 再利用、片方の認証情報だけの要求と旧セッションを拒否。試験用 Sandbox と Pod は残らなかった |

## リリース

[公開ワークフロー](../../.github/workflows/resident.yml) は公開リポジトリの main から手動起動する。通常の push では配布しない。`npm run build:resident` はコミット済み HEAD をエクスポートし、依存と UI を準備して linux/amd64 用のイメージをローカルに作る。ワークフローのジョブ内だけで GHCR に送信する。

1. Actions の対象コミットと公開ダイジェスト、イメージの revision ラベルを一致させ、認証なしで取得できることを確認する。
2. インフラ側の Deployment のダイジェストと `IRIS_REVISION`、[管理端末の接続先](connect.ts) の 2 定数を同じ組に更新する。バージョンが食い違う間は接続を拒否する。
3. 新しい常駐版の起動時に [009](../../packages/tasks/009_review_goals.sql) までの適用と Ready を確認する。旧版が使う DB にはこのブランチの `demo:flowers` や永続 DB 試験を接続しない。旧版のマイグレーション照合は 008 と 009 を認識しない。
4. Argo CD の `service-iris-postgresql` と `service-iris-resident` が Synced / Healthy であることを確認し、実機試験を行う。ロールバック時も両方の固定値を揃える。DB のマイグレーションは自動で巻き戻らないため、008 以降の適用後に旧イメージへ戻すだけでは起動できない。
