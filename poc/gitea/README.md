# 使い捨ての kind で Gitea Actions を実行する

[Issue #4](https://github.com/murasame29/iris/issues/4) の実機検証。リポジトリのルートで `npm run poc:gitea` を実行する。Linux x86-64、flock、ローカル Docker（`/var/run/docker.sock`、`docker image save --platform` 対応）、kubectl、Git、Bash、curl、jq、OpenSSL が必要。WSL2 では kind v0.33.0、Kubernetes v1.37.0、Gitea 29.0.0 rootless、Runner 6.2.1、Node.js 24.23.0 を使用した。

[run.sh](run.sh) は専用の一時 kubeconfig で新しいクラスタを作り、Gitea を 127.0.0.1 の空きポートに転送する。必要なイメージは初回に取得する。内部の非公開リポジトリに [固定のテスト](../../fixtures/add/) と [ワークフロー](check.yaml) を投入し、Gitea API の SHA・Run ID・Job ID と実行ログのテスト件数、Runner 名を照合する。

| コミット | 期待値 | 実測 |
| --- | --- | --- |
| `cca18ae` 修正前 | 失敗 | Run 1 / Job 1、0/2 成功 |
| `ab584d1` 演算子を修正 | 成功 | Run 2 / Job 2、2/2 成功 |
| `d5b4a27` README だけ変更 | 合格扱いにしない | 10 秒後に一致する Run なし |

[Runner](runner.yaml) はリポジトリ単位の [`--ephemeral` 登録](https://docs.gitea.com/runner/registration/) を使い、登録用の Secret は init コンテナだけにマウントする。毎回別の Pod と `emptyDir` を作り、UID 1000 で動くことと、前回の目印・登録用トークン・ServiceAccount トークン・Docker ソケットがないことを確認した。[ジョブトークン](https://docs.gitea.com/usage/actions/token-permissions/) で対象リポジトリの読み取りは HTTP 200、別の非公開リポジトリの読み取りと書き込みはともに HTTP 404 だった。単独実行の成功ジョブでは、同じトークンで対象リポジトリにファイルを作成するリクエストも HTTP 403 で拒否された。

## 成果物の保存と失効

単独実行の成功ジョブだけで [upload.ts](upload.ts) を使い、対象 SHA、Run ID、成功を示す値だけを含む `iris.json` を保存する。外部の Action を取得せず、[Gitea 29 の Actions v4 プロトコル](https://github.com/go-gitea/gitea/blob/v29.0.0/routers/api/actions/artifactsv4.go) で 1 ファイルを送信する。CI の合否は引き続きジョブログのテスト件数と API の終了結果を照合して決める。通し検証の `--controlled` ではこの追加ステップを使わない。

[artifact.ts](artifact.ts) は一時クラスタ内だけで有効な検証ユーザーを使い、[成果物 API](https://github.com/go-gitea/gitea/blob/v29.0.0/routers/api/v1/repo/actions_artifact.go) の一覧、メタデータとダウンロードした本文を照合する。署名付き URL はメモリ内で扱い、ログには出さない。

| 操作 | 実測 |
| --- | --- |
| 読み取り権限を付与 | 対象 Run の成果物は 1 件。検証ユーザーがメタデータと本文を取得でき、本文が完全一致 |
| 読み取り専用ユーザーが削除 | HTTP 403 |
| 閲覧権限を剥奪 | ダウンロード API は HTTP 404。発行済みの署名付き URL は引き続き HTTP 200 |
| 所有者が削除 | HTTP 204。再照会は一覧 0 件。メタデータ、ダウンロード API、発行済み URL はすべて HTTP 404 |

**権限剥奪だけでは発行済みの URL を失効できない。** Iris から利用者にこの URL を渡さず、取得のたびに本人の権限を照合して本文を返す。検証ではダウンロード直後に権限を剥奪し、確認後すぐに成果物を削除した。URL の自然失効時間とストレージ上の物理削除時刻は計測していない。

## Runner のネットワーク隔離

起動前に [CNI の処理](../network/) で Runner のネットワーク名前空間に nftables のルールを設定する。[NetworkPolicy](network.yaml) でも Runner への受信を拒否し、送信先を同じ名前空間の Gitea Pod の TCP 3000 に限定する。対照用 Pod が同じポートで応答することを実行前後に検査する。

登録前の専用 init コンテナには、トークンや作業領域をマウントしない。eth0 の識別子が `iris-runner` であることを確認し、Gitea への TCP 接続と対照用 Pod への TCP 接続を同時に 2 回検査する。初回から Gitea に接続でき、対照用 Pod がタイムアウトした場合にだけ登録へ進む。1 回でも予想外の接続成功、名前解決エラー、接続拒否などがあれば即座に中止する。

以前の WSL2 の実測では、NetworkPolicy だけで 3 クラスタとも起動直後に許可外の接続が成功した。CNI を加えた後は [通し検証](../e2e/) の修正前と修正後の Runner でそれぞれ初回から Gitea だけに接続できた。ノード宛ての通信や他の CNI での挙動は未検証。

同時起動時には WSL2 の inotify インスタンス上限（128）に達し、kube-proxy で `fsnotify watcher init: too many open files` が出て CoreDNS が Ready にならなかった。共通の [起動スクリプト](../with-kind.sh) は同じ作業ツリー内の検証を flock で直列化し、最大 15 分待つ。この検証では kube-proxy と CoreDNS が起動してから Gitea を作成する。Gitea と対照用 Pod が各 1 台で固定なので、起動後の IP を取得して Runner の `hostAliases` に渡す。DNS への通信許可も不要になる。登録前には同じ Pod から `/api/healthz` が応答することを確認する。Pod の入れ替えやサービスの冗長化を行う本番環境では名前解決を別途設計する。

Runner の `host` はこの Pod 内のシェルを使う。この経路は固定サンプルに限定する。[送信前の検査](fixture.sh) が Git のツリー ID を照合し、ファイルの内容・権限、ワークフロー、成果物送信処理を含めて事前に確認した組み合わせだけを受け付ける。実リポジトリは内部・外部を問わず未信頼とし、[Runner と資格情報を共有しない環境](../../docs/adr/0002-execution.md) でテストする設計とした。分離後の実測は未実施。0 件、古い成功、ワークフロー差し替えは [ローカル検証](../ci/) を参照。GitHub Actions との違いは [互換性比較](compatibility.md) にまとめた。

## 保持期限と後片付け

内部リポジトリ、ジョブログ、検証用アカウントはこの検証が終わるまで保持する。シェルが終了する際には、失敗時や INT・TERM での中断時も作成したクラスタとホスト側の一時ディレクトリを削除する。取得した Docker イメージと端末に出した検証結果は残る。

時間ベースの自動削除は設定していない。強制終了で残った場合は、起動ログの一意なクラスタ名を確認し、`KUBECONFIG=<起動ログの一時パス> kind delete cluster --name <そのクラスタ名>` を実行してから対応する一時ディレクトリを削除する。
