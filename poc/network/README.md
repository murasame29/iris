# Pod の最初の通信から送受信を制限する

[Iris #3](https://github.com/murasame29/iris/issues/3) と [#4](https://github.com/murasame29/iris/issues/4) の kind 専用検証。以前の Runner では、Pod 起動直後だけ許可外の宛先に到達できた。後から応答が途絶えても、最初のリクエストで送信した情報は戻せない。

[インストーラー](install.sh) は専用 kubeconfig のループバックアドレスと Docker の公開ポート、kind のクラスタ名とノードのラベルを照合する。新規の単一ノード内で kindnet の設定を複製し、ptp と portmap の後ろに [iris-guard](iris-guard) を追加する。containerd がこの順番で読み込んだことを確認する。対象は CNI 0.3.1、Pod CIDR `10.244.0.0/24` の検証環境に限定した。

[CNI ADD](https://www.cni.dev/docs/spec/) で Pod のネットワーク名前空間に入り、コンテナが動き出す前に nftables の受信・送信をまとめて既定拒否にする。ループバックと確立済みの接続への応答を受け付ける。Pod から新規に接続できる範囲を次のように限定する。

| 検証 | 名前空間と Pod 名 | 許可する外向きの接続 | eth0 の識別子 |
| --- | --- | --- | --- |
| Sandbox の隔離 | `iris-m0/run-*` | 対照用の許可先 IP の TCP 8080 | `iris-test` |
| 内部 CI | `default/iris-runner-*` | Gitea Pod の IP の TCP 3000 | `iris-runner` |
| Kiro CLI と Codex ACP の専用 Sandbox | `iris-m0/run-*` | なし | `iris-kiro` |
| 通し検証の編集 | `iris-m0/run-*` | なし | `iris-editor` |

内部 CI と Codex の通し検証では `ci-harness` 設定で Runner から Gitea への接続だけを許可し、Codex 専用 Sandbox の外向き接続はすべて拒否する。

カーネルがルールを受理した後だけインターフェースに識別子を付ける。処理に失敗したら ADD を失敗させる。Pod 内の最初の固定処理も識別子が一致しなければ終了する。Pod には NET_ADMIN 権限もノードの管理情報も渡さない。ネットワーク名前空間の消滅とともにルールは消え、追加した CNI 設定と実行ファイルはクラスタ削除時に消える。

## 検証

`npm run poc:sandbox` は許可・遮断両方の宛先が応答することを確認し、[起動確認用 Pod](startup.ts) を 3 つ作る。この時点では対象の名前空間に NetworkPolicy はない。最初の接続先を遮断対象に固定し、タイムアウトだけを合格とする。次に許可先から期待する本文を受け取る。再試行や Pod の再起動は許さない。その後、通常の NetworkPolicy も適用して 2 つの Sandbox の隔離と回収を検査する。

2027-01-01 の WSL2 では、独立した 2 クラスタで各 3 Pod の初回接続がすべてタイムアウトし、許可先への接続はすべて成功した。対照用 Pod から待ち受け中の検証用 Pod への接続も別途タイムアウトを確認した。

## 適用範囲

これは使い捨て kind 内での実測。固定の名前・IP と信頼済みテンプレートを使用する。ノードを管理する権限が必要で、利用者が任意の名前や Pod 設定を選べる環境には適用しない。複数ノード、IP 再割当て、他の CNI、特権 Pod や hostNetwork、カーネル分離は未検証。既存クラスタには導入しない。
