# 使い捨ての kind で Gitea Actions を実行する

[Issue #4](https://github.com/murasame29/iris/issues/4) の実機検証。リポジトリのルートで `npm run poc:gitea` を実行する。Linux x86-64、ローカル Docker（`/var/run/docker.sock`、`docker image save --platform` 対応）、kubectl、Git、Bash、curl、jq、OpenSSL が必要。WSL2 では kind v0.33.0、Kubernetes v1.37.0、Gitea 29.0.0 rootless、Runner 6.2.1、Node.js 24.23.0 を使用した。

[run.sh](run.sh) は専用の一時 kubeconfig で新しいクラスタを作り、Gitea を 127.0.0.1 の空きポートに転送する。必要なイメージは初回に取得する。内部の非公開リポジトリへ [固定のテスト](../../fixtures/add/) と [ワークフロー](check.yaml) だけを投入し、Gitea API の SHA・Run ID・Job ID と実行ログのテスト件数、Runner 名を照合する。

| コミット | 期待値 | 実測 |
| --- | --- | --- |
| `327dc49` 修正前 | 失敗 | Run 1 / Job 1、0/2 成功 |
| `e2f33eb` 演算子を修正 | 成功 | Run 2 / Job 2、2/2 成功 |
| `8b4cdc0` README だけ変更 | 合格扱いにしない | 10 秒後に一致する Run なし |

[Runner](runner.yaml) はリポジトリ単位の [`--ephemeral` 登録](https://docs.gitea.com/runner/registration/) を使い、登録用の Secret は init コンテナだけにマウントする。毎回別の Pod と `emptyDir` を作り、UID 1000 で動くことと、前回の目印・登録用トークン・ServiceAccount トークン・Docker ソケットがないことを確認した。[ジョブトークン](https://docs.gitea.com/usage/actions/token-permissions/) で対象リポジトリの読み取りは HTTP 200、別の非公開リポジトリの読み取りと書き込みはともに HTTP 404 だった。

[NetworkPolicy](network.yaml) は Runner の受信を拒否し、送信先を Gitea の TCP 3000 とクラスタ内 DNS の TCP・UDP 53 に絞る。2027-01-01 の kind 検証では、同じ TCP 3000 で応答する対照用 Service の疎通を先に確認した。両 Runner からはその名前を解決できたが、接続は 3 秒でタイムアウトした。Gitea には接続でき、両ジョブで期待どおりのテスト結果を取得した。DNS の問い合わせ内容、ノード宛ての通信、他の CNI での挙動は未検証。

Runner の `host` はこの Pod 内のシェルを使う。任意のワークフローに対する防御は未検証のため、信頼済みの検証データだけを使う。0 件、古い成功、ワークフロー差し替えは [ローカル検証](../ci/) を参照。

終了時と中断時には作成したクラスタを削除し、内部コピー・ログ・認証情報とホスト側の一時ディレクトリを破棄する。取得した Docker イメージは残る。強制終了で残った場合は、起動ログの一意なクラスタ名を確認し、`KUBECONFIG=<起動ログの一時パス> kind delete cluster --name <そのクラスタ名>` を実行してから対応する一時ディレクトリを削除する。
