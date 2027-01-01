# Pod の最初の通信から送受信を制限する

[Iris #3](https://github.com/murasame29/iris/issues/3) と [#4](https://github.com/murasame29/iris/issues/4) の検証。以前の Runner では、Pod 起動直後だけ許可外の宛先に到達できた。後から応答が途絶えても、最初のリクエストで送信した情報は戻せない。

## 使い捨て kind 専用の CNI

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

### 検証

`npm run poc:sandbox` は許可・遮断両方の宛先が応答することを確認し、[起動確認用 Pod](startup.ts) を 3 つ作る。この時点では対象の名前空間に NetworkPolicy はない。最初の接続先を遮断対象に固定し、タイムアウトだけを合格とする。次に許可先から期待する本文を受け取る。再試行や Pod の再起動は許さない。その後、通常の NetworkPolicy も適用して 2 つの Sandbox の隔離と回収を検査する。

2027-01-01 の WSL2 では、独立した 2 クラスタで各 3 Pod の初回接続がすべてタイムアウトし、許可先への接続はすべて成功した。対照用 Pod から待ち受け中の検証用 Pod への接続も別途タイムアウトを確認した。

### 適用範囲

これは使い捨て kind 内での実測。固定の名前・IP と信頼済みテンプレートを使用する。ノードを管理する権限が必要で、利用者が任意の名前や Pod 設定を選べる環境には適用しない。複数ノード、IP 再割当て、他の CNI、特権 Pod や hostNetwork、カーネル分離は未検証。既存クラスタには導入しない。

## 運用候補の Cilium での検証

[専用コマンド](cluster.ts) は既存クラスタの一時名前空間だけにリソースを作る。上記の kind 用 CNI は使わない。kubectl の context を明示し、コンテキストの切り替え、CNI とノードの設定変更、CRD や RuntimeClass の導入は行わない。

```sh
npm run poc:network:cluster -- --context CONTEXT
```

必要な権限はノードの一覧、kube-system の cilium DaemonSet の参照、名前空間の作成・参照・削除、一時名前空間内の NetworkPolicy の作成、Pod の作成・参照・一覧・削除、ログの参照と exec。既存クラスタでの動作を許可された管理者が実行する。Linux amd64 の正常で taint のない 2〜3 台を使う。IPv4 と TCP 8080 に限定し、接続先は一時名前空間内の Pod IP とループバックだけ。レジストリから固定ダイジェストの Node イメージを取得する場合がある。

1. 乱数で新規作成した名前空間で Pod Security の Restricted を強制する。[NetworkPolicy](policy.ts) で送受信を既定拒否にしてから、許可先、遮断先、対照用の 3 Pod を同じノードに置く。両宛先とも対照と Run からの接続を受け付け、送信側で Run の宛先を許可先だけに絞る。
2. 各ノードに 1 つずつ [固定の Run](candidate.ts) を配置する。最大同時 6 Pod。非 root、読み取り専用ルート、全 capability 削除、ServiceAccount トークンなし、作業用にメモリ上の emptyDir を使う。外部コードや資格情報は渡さない。
3. [最初の接続](peer.ts) は必ず遮断先に行う。1.5 秒のタイムアウトだけを認め、接続成立、即時エラー、再試行、再起動を認めない。続いて許可先の応答を照合する。対照から両宛先への接続を各回の前後に確認し、受信数を突き合わせる。
4. Run 内で自分の応答を確認し、対照から Run への着信と各 Run 間の双方向の接続を検査する。各 Run を作成時の UID を条件に削除し、同名・別 UID で再作成する。前の作業ファイルが残っていれば排他作成が失敗する。通信試験も繰り返す。
5. 失敗・中断時も名前空間のラベルと UID を確認し、UID を削除条件にして消滅を待つ。強制終了や API 障害時は、出力された名前空間名、UID、管理ラベル `app.kubernetes.io/managed-by=iris-network-probe` と残存物を照合してから、その名前空間だけを回収する。Pod の実行期限は 300 秒。

### 実測結果

2027-01-01 に Talos Linux 1.13.12、Kubernetes 1.36.5、containerd 2.2.10、Cilium 1.20.6 の 3 台で実行した。既定ランタイムで同一ノードとノード間の両経路を含む。

| 検査 | 結果 |
| --- | --- |
| 起動直後の遮断先と許可先 | 6/6 タイムアウト、6/6 正しい応答 |
| 対照から両宛先 | 6/6 正しい応答。両宛先の受信数が期待値と一致 |
| 対照から Run への着信 | 6/6 遮断 |
| 別 Run への接続 | 12/12 遮断 |
| 同名の再作成 | 3/3 で別 UID、作業ファイルの持ち越しなし |
| 終了後 | 一時名前空間の消滅を確認 |

各 Pod の CiliumEndpoint は ready だった。観測した TCP 接続の結果であり、あらゆる起動順序、プロトコル、外部宛先やカーネル分離の保証には使えない。Agent Sandbox の CRD と gVisor・Kata の RuntimeClass はこのクラスタにはなく、3 台とも該当の Talos 拡張は未導入だった。
