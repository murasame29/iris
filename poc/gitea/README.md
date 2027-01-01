# 使い捨ての kind で Gitea Actions を実行する

[Issue #4](https://github.com/murasame29/iris/issues/4) の実機検証。リポジトリのルートで `npm run poc:gitea` を実行する。Linux x86-64、flock、ローカル Docker（`/var/run/docker.sock`、`docker image save --platform` 対応）、kubectl、Git、Bash、curl、jq、OpenSSL が必要。WSL2 では kind v0.33.0、Kubernetes v1.37.0、Gitea 29.0.0 rootless、Runner 6.2.1、Node.js 24.23.0 を使用した。

[run.sh](run.sh) は専用の一時 kubeconfig で新しいクラスタを作り、Gitea を 127.0.0.1 の空きポートに転送する。必要なイメージは初回に取得する。内部の非公開リポジトリへ [固定のテスト](../../fixtures/add/) と [ワークフロー](check.yaml) だけを投入し、Gitea API の SHA・Run ID・Job ID と実行ログのテスト件数、Runner 名を照合する。

| コミット | 期待値 | 実測 |
| --- | --- | --- |
| `327dc49` 修正前 | 失敗 | Run 1 / Job 1、0/2 成功 |
| `e2f33eb` 演算子を修正 | 成功 | Run 2 / Job 2、2/2 成功 |
| `8b4cdc0` README だけ変更 | 合格扱いにしない | 10 秒後に一致する Run なし |

[Runner](runner.yaml) はリポジトリ単位の [`--ephemeral` 登録](https://docs.gitea.com/runner/registration/) を使い、登録用の Secret は init コンテナだけにマウントする。毎回別の Pod と `emptyDir` を作り、UID 1000 で動くことと、前回の目印・登録用トークン・ServiceAccount トークン・Docker ソケットがないことを確認した。[ジョブトークン](https://docs.gitea.com/usage/actions/token-permissions/) で対象リポジトリの読み取りは HTTP 200、別の非公開リポジトリの読み取りと書き込みはともに HTTP 404 だった。

起動前に [CNI の処理](../network/) で Runner のネットワーク名前空間に nftables のルールを設定する。[NetworkPolicy](network.yaml) でも Runner への受信を拒否し、送信先を同じ名前空間の Gitea Pod の TCP 3000 に限定する。対照用 Pod が同じポートで応答することを実行前後に検査する。

登録前の専用 init コンテナには、トークンや作業領域をマウントしない。eth0 の識別子が `iris-runner` であることを確認し、Gitea への TCP 接続と対照用 Pod への TCP 接続を同時に 2 回検査する。初回から Gitea に接続でき、対照用 Pod がタイムアウトした場合にだけ登録へ進む。1 回でも予想外の接続成功、名前解決エラー、接続拒否などがあれば即座に中止する。

以前の WSL2 の実測では、NetworkPolicy だけで 3 クラスタとも起動直後に許可外の接続が成功した。CNI を加えた後は [通し検証](../e2e/) の修正前と修正後の Runner でそれぞれ初回から Gitea だけに接続できた。ノード宛ての通信や他の CNI での挙動は未検証。

同時起動時には WSL2 の inotify インスタンス上限（128）に達し、kube-proxy で `fsnotify watcher init: too many open files` が出て CoreDNS が Ready にならなかった。共通の [起動スクリプト](../with-kind.sh) は同じ作業ツリー内の検証を flock で直列化し、最大 15 分待つ。この検証では kube-proxy と CoreDNS が起動してから Gitea を作成する。Gitea と対照用 Pod が各 1 台で固定なので、起動後の IP を取得して Runner の `hostAliases` に渡す。DNS への通信許可も不要になる。登録前には同じ Pod から `/api/healthz` が応答することを確認する。Pod の入れ替えやサービスの冗長化を行う本番環境では名前解決を別途設計する。

Runner の `host` はこの Pod 内のシェルを使う。任意のワークフローに対する防御は未検証のため、信頼済みの検証データだけを使う。0 件、古い成功、ワークフロー差し替えは [ローカル検証](../ci/) を参照。GitHub Actions との違いは [互換性比較](compatibility.md) にまとめた。

終了時と中断時には作成したクラスタを削除し、内部コピー・ログ・認証情報とホスト側の一時ディレクトリを破棄する。取得した Docker イメージは残る。強制終了で残った場合は、起動ログの一意なクラスタ名を確認し、`KUBECONFIG=<起動ログの一時パス> kind delete cluster --name <そのクラスタ名>` を実行してから対応する一時ディレクトリを削除する。
