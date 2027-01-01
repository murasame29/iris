# Run ごとの隔離と回収を確かめる

[Iris #3](https://github.com/murasame29/iris/issues/3) の検証用。固定の BusyBox がファイルを編集し、テスト用 HTTP サーバーを起動する。実モデルやリポジトリの内容、実際の認証情報は使わない。

リポジトリのルートで実行する。

```sh
# オフライン。固定テンプレートと実行引数を検査する
node --test --test-isolation=none poc/sandbox/*.test.ts

# ローカルの使い捨てクラスタを作成して検証する
npm run poc:sandbox
```

実機検証には Linux、flock、Node.js 24.11.1 以上、[kind v0.33.0](https://github.com/kubernetes-sigs/kind/releases/tag/v0.33.0)、kubectl、curl、ローカルの Docker ソケットへのアクセスが必要。Linux x86_64 では対象版の kind が PATH にない場合、npm スクリプトが公式バイナリを一時ディレクトリへ取得し SHA-256 を照合する。終了時にそのバイナリを削除する。ホストから GitHub とコンテナレジストリへの通信が発生する。kind のノード作成にはホスト上の Docker 権限を使う。検証 Pod 内へソケットは渡さない。

同じ作業ツリーからの kind 検証は、[共通スクリプト](../with-kind.sh) が前の検証終了を最大 15 分待つ。WSL2 でクラスタを 3 つ同時に作成すると、inotify の上限に達して kube-proxy が起動できない場合があった。1 クラスタの中では 2 つの Run を並行して検証する。kube-proxy と CoreDNS の準備が整うまで Controller は導入しない。

## 検証内容

- [Agent Sandbox v1.0.15 Core](https://github.com/kubernetes-sigs/agent-sandbox/releases/tag/v1.0.15) の `sandbox.yaml` を SHA-256 で照合する。CRD は `agents.x-k8s.io/v1beta1`。kind の Kubernetes v1.37.0 ノードと BusyBox 1.36.1-1 はダイジェストで固定した。ノード、コンテナランタイム、kindnet イメージ、RuntimeClass は実行結果に出力する。
- Restricted を強制する Namespace で [CNI による初回通信の遮断](../network/) を検証する。続いて NetworkPolicy を適用し、2 つの Sandbox を起動する。非 root の UID 10001 が各 Pod 専用の `emptyDir` に同名のファイルを書き、両方が起動した後で内容を照合する。ホームにダミーの認証情報を置く。Pod 設定とマウントも検査する。
- Run の readiness は Pod 内からループバックに接続し、本人の Run 名が返るか検査する。Run への Ingress を拒否し、Egress は同じ Namespace の `role=allowed` の TCP 8080 に限定する。Pod IP を直接使う。まず対照用 Pod 間で疎通を確認し、両 Run から許可先への接続成功と、他方の Run および許可外 Pod への接続失敗を確かめる。`kubectl exec` 自体の失敗では合格にしない。
- A の完了を Pod の Succeeded で確認して削除する。B は稼働中に削除してキャンセルを模擬する。A を同名で再作成し、UID が変わり古い作業ファイルやホームが存在しないことを確認する。最後は [shutdownTime と shutdownPolicy](https://github.com/kubernetes-sigs/agent-sandbox/blob/v1.0.15/api/v1beta1/sandbox_types.go) による自動削除を待つ。手動削除時の待機時間と期限到達を含む待機時間は区別して出力する。

## 2027-01-01 の実測

WSL2 の Ubuntu 24.04.4 で Docker 29.5.3、kubectl 1.36.0、kind 0.33.0、Kubernetes 1.37.0、kindnetd `v20260820-69b56db7`、containerd 2.3.4、Agent Sandbox v1.0.15 を使用した。RuntimeClass はノード既定。数値は 1 回の測定結果。

| 検査 | 結果 |
| --- | --- |
| 2 Run 共通の開始から Ready 確認まで | A 1,883 ms、B 2,801 ms |
| TCP 8080 の疎通 | A・B とも許可先へ接続成功。相手の Run と許可外 Pod への接続は両方とも失敗 |
| 削除待ち | 正常終了した A は 1,535 ms、キャンセルした B は 3,713 ms |
| 同名で A を再作成 | Ready まで 1,918 ms。UID が変わり、前の作業領域とホームは残っていなかった |
| 期限切れによる自動削除 | 20 秒の期限到達までを含め、削除待ちは 22,010 ms |

検証後に Run の Pod、Sandbox、PVC、Service が残っていないことを確認し、kind クラスタも削除した。

## 権限と片付け

kind が発行する管理用 kubeconfig を一時ディレクトリに作り、新規クラスタのコンテキストをすべての kubectl 呼び出しで明示する。既存クラスタの指定は受け付けない。作成済みの検証クラスタは失敗時にもリソース一覧の取得を試みた後で削除する。強制終了で残った場合は、ログに記録された今回の `iris-m0-…` と一致する名前だけを対象にする。

```sh
export KUBECONFIG="$(mktemp -d)/config"
kind get clusters
# ログの名前を指定する
kind delete cluster --name iris-m0-XXXXXXXXXXXX
```

Core の公式 manifest は Controller にクラスタ全体で Pod、Service、PVC、Sandbox の作成・更新・削除・参照、Sandbox の status と finalizers の更新、Events の作成・パッチ、リーダー選出用 Lease の操作を許可する。この PoC にはインストールと検証用の管理者権限がある。各 Run に RoleBinding を作らず、ServiceAccount トークンのマウントを無効にする。Iris の利用者に Sandbox や Pod の直接作成権限を与えない。実運用前に Controller の監視範囲と RBAC を絞り、固定テンプレートを強制する経路を別途確認する。

kind の標準ランタイム上の検証は、CRD のライフサイクルと通信・マウント設定に限る。gVisor や Kata によるカーネル分離、他ノードからの到達性、全プロトコルの遮断、データの物理消去は未検証。要件を満たさない場合は同じ検査を Job で実行して比較する。
