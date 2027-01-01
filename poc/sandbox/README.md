# Run ごとの隔離と回収を確かめる

[Iris #3](https://github.com/murasame29/iris/issues/3) の検証用。固定の BusyBox がファイルを編集し、テスト用 HTTP サーバーを起動する。実モデルやリポジトリの内容、実際の認証情報は使わない。

[M1 の実行基盤](../../docs/adr/0002-execution.md#実行基盤の比較) に Kubernetes Agent Sandbox を採用した。追加の RuntimeClass は任意。以下のコマンドは検証専用で、運用先に Controller を導入するものではない。

リポジトリのルートで実行する。

```sh
# オフライン。固定テンプレートと実行引数を検査する
node --test --test-isolation=none poc/sandbox/*.test.ts

# ローカルの使い捨てクラスタを作成して検証する
npm run poc:sandbox

# 別の使い捨てクラスタで gVisor の RuntimeClass を検証する
npm run poc:gvisor
```

実機検証には Linux、flock、Node.js 24.11.1 以上、[kind v0.33.0](https://github.com/kubernetes-sigs/kind/releases/tag/v0.33.0)、kubectl、curl、ローカルの Docker ソケットへのアクセスが必要。Linux x86_64 では対象版の kind が PATH にない場合、npm スクリプトが公式バイナリを一時ディレクトリへ取得し SHA-256 を照合する。終了時にそのバイナリを削除する。ホストから GitHub とコンテナレジストリへの通信が発生する。kind のノード作成にはホスト上の Docker 権限を使う。検証 Pod 内へソケットは渡さない。

同じ作業ツリーからの kind 検証は、[共通スクリプト](../with-kind.sh) が前の検証終了を最大 15 分待つ。WSL2 でクラスタを 3 つ同時に作成すると、inotify の上限に達して kube-proxy が起動できない場合があった。1 クラスタの中では 2 つの Run を並行して検証する。kube-proxy と CoreDNS の準備が整うまで Controller は導入しない。

## 検証内容

- [Agent Sandbox v1.0.15 Core](https://github.com/kubernetes-sigs/agent-sandbox/releases/tag/v1.0.15) の `sandbox.yaml` を SHA-256 で照合する。CRD は `agents.x-k8s.io/v1beta1`。kind の Kubernetes v1.37.0 ノードと BusyBox 1.36.1-1 はダイジェストで固定した。ノード、コンテナランタイム、kindnet イメージ、RuntimeClass は実行結果に出力する。
- Restricted を強制する Namespace で [CNI による初回通信の遮断](../network/) を検証する。続いて NetworkPolicy を適用し、2 つの Sandbox を起動する。非 root の UID 10001 が各 Pod 専用の `emptyDir` に同名のファイルを書き、両方が起動した後で内容を照合する。ホームにダミーの認証情報を置く。Pod 設定とマウントも検査する。
- Run の readiness は Pod 内からループバックに接続し、本人の Run 名が返るか検査する。Run への Ingress を拒否し、Egress は同じ Namespace の `role=allowed` の TCP 8080 に限定する。Pod IP を直接使う。まず対照用 Pod 間で疎通を確認し、両 Run から許可先への接続成功と、他方の Run および許可外 Pod への接続失敗を確かめる。`kubectl exec` 自体の失敗では合格にしない。
- A の完了を Pod の Succeeded で確認して削除する。B は稼働中に削除してキャンセルを模擬する。A を同名で再作成し、UID が変わり古い作業ファイルやホームが存在しないことを確認する。最後は [shutdownTime と shutdownPolicy](https://github.com/kubernetes-sigs/agent-sandbox/blob/v1.0.15/api/v1beta1/sandbox_types.go) による自動削除を待つ。手動削除時の待機時間と期限到達を含む待機時間は区別して出力する。
- [実行先の照合](ownership.ts) では、Sandbox 作成時に返った UID と、Run ラベルに一致する唯一の Pod の所有者を照合する。稼働中、Ready、再起動なしを確認し、削除中の Pod は使わない。通し検証は編集許可を待った後にも Pod の UID を再照合する。明示的な削除には Sandbox の UID を条件として指定し、同名の別リソースを削除しない。照合と `kubectl exec` は別の API 呼び出しであり、照合直後の差し替えを原子的に防ぐものではない。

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

### M1 の実行基盤決定時の再検証

同じ固定版で別の kind クラスタを作成した。追加した UID 照合と、Pod 起動時の再起動・削除状態の検査に合格。起動直後の遮断は 3/3 件成功し、2 Run とも許可先の応答を確認した。相互の接続と禁止先への接続はタイムアウトし、試験後にも対照から禁止先への疎通を確認した。正常終了時の削除待ちは 1,596 ms、実行中のキャンセルは 4,088 ms。同名で再作成すると Sandbox と Pod の UID が両方変わり、期限到達を含め 22,016 ms で自動回収された。使い捨てクラスタも削除した。

運用候補では CRD のサーバー側 dry-run 後に Core と Controller を導入した。[Cilium との組み合わせ](../network/#agent-sandbox-と-cilium-の実測) で、初回通信、Controller の権限、同名再作成、明示削除と期限回収を確認した。

## ランタイムの選択

[共通の選択処理](runtime.ts) は管理者が許可したプロファイル名と、実行経路が必要とする操作（`exec`、`logs`）を受け取る。選択を省略した場合だけ `default` を参照する。管理者は既定値にクラスを指定することも、明示的に `null` を設定して Pod の `runtimeClassName` を省略することもできる。指定した名前が登録されていない場合、必要な操作が不足する場合、名前付きのプロファイルに有効なクラスがない場合は停止する。利用者から任意の Pod 設定を受け取らない。

kind の検証は既定と `iris-gvisor` の 2 構成に限定する。[Pod 定義](resources.ts) から [Admission の検査](workloads.ts) にも同じクラス指定を反映する。[オフライン試験](runtime.test.ts) は別のクラス名でも選択処理が成立すること、未登録名と操作不足を拒否することを確認する。選択できたことだけではクラスタの機能や隔離の強さを証明できない。

[Amazon EKS の Nitro Sandboxes](https://docs.aws.amazon.com/eks/latest/userguide/sandboxing.html) では `isolated-sandbox` と `confidential-sandbox` が選択例になる。実行ポリシーによって `exec` やログ取得が制限されるため、導入時に必要な操作とポリシーを照合し、対象環境での実測が必要。AWS 上での起動やポリシー生成は行っていない。

## gVisor の検証

`npm run poc:gvisor` は Linux x86_64 と `zstd`、`sha512sum` を必要とする。[導入スクリプト](install-gvisor.sh) は [gVisor 20261231.0](https://github.com/gvisor/gvisor/releases/tag/release-20261231.0) の [公式アーカイブ](https://gvisor.dev/docs/user_guide/install/) を取得し、固定した [SHA-512](https://storage.googleapis.com/gvisor/releases/release/20261231.0/x86_64/gvisor.tar.zstd.sha512) と照合する。ランダムなクラスタ名、kind のラベル、ローカルの API サーバーのポートが一致する使い捨てノード内でのみ、展開と [containerd の設定](https://gvisor.dev/docs/user_guide/containerd/configuration/)・再起動を行う。ホストに runsc をインストールしない。

Run A・B は `runtimeClassName: iris-gvisor` を指定する。Controller の権限で RuntimeClass を省く操作も dry-run で拒否されることを調べる。起動時と readiness では `uname -r` が `4.19.0-gvisor` を返し、`/proc/net/dev` が `lo` だけを示すことを確認する。さらにノードで `crictl pods` の結果を Pod の UID と照合し、実行中のハンドラが `iris-gvisor` であることを確かめる。

WSL2 のこの環境では gVisor 既定の `systrap` が起動時に `out of memory` を返した。専用ノード内で非 root の `/usr/bin/true` を使って再現したところ、デバッグログには `failed to install seccomp notify rules: device or resource busy` と記録された。ホストと Pod の seccomp 設定は維持し、この検証に限り `ptrace` を明示する。[上流の説明](https://gvisor.dev/docs/architecture_guide/platforms/) によると `ptrace` はサポート終了済みで、将来削除される見込み。本番への採用判断には、サポートされる実行方式での再検証が必要。

gVisor では [`network=none`](https://gvisor.dev/docs/user_guide/networking/) を使い、NetworkPolicy も送受信を全拒否する。ループバックで自分の HTTP 応答を確認後、相手の Run と対照用の両 Pod の TCP 8080 へ接続し、経路がないことを確かめる。通常の検証で許可される `allowed` も対象に含める。先に行う CNI の初回通信テスト 3 件と対照用 Pod はノード既定のランタイムで動く。この 3 件は gVisor 内での CNI の有効性を示すものではない。

2027-01-01 に WSL2、kind 0.33.0、Kubernetes 1.37.0、containerd 2.3.4 で 1 回測定した。Controller の dry-run は許可 2 件、拒否 11 件が期待どおりだった。

| 検査 | 結果 |
| --- | --- |
| 共通の開始から Ready とランタイムの確認まで | A 4,800 ms、B 6,924 ms。両方で `iris-gvisor` を確認 |
| TCP 8080 の疎通 | 両 Run ともループバックで自分の名前を取得。相手と対照用の 2 Pod への計 6 件は到達不能 |
| 削除待ち | 正常終了した A は 1,437 ms、キャンセルした B は 180 ms |
| 同名で A を再作成 | 4,785 ms。UID が変わり、前の作業領域とホームは残っていなかった |
| 期限切れによる自動削除 | 作成前に 20 秒後を期限に指定。起動確認後の削除待ちは 16,305 ms |

Run の Pod、Sandbox、PVC、Service が残っていないことを確認し、専用の kind クラスタを削除した。

## 権限と片付け

kind が発行する管理用 kubeconfig を一時ディレクトリに作り、新規クラスタのコンテキストをすべての kubectl 呼び出しで明示する。既存クラスタの指定は受け付けない。作成済みの検証クラスタは失敗時にもリソース一覧の取得を試みた後で削除する。強制終了で残った場合は、ログに記録された今回の `iris-m0-…` と一致する名前だけを対象にする。

```sh
export KUBECONFIG="$(mktemp -d)/config"
kind get clusters
# ログの名前を指定する
kind delete cluster --name iris-m0-XXXXXXXXXXXX
```

## Controller に付与する権限

[公式の v1.0.15](https://github.com/kubernetes-sigs/agent-sandbox/blob/v1.0.15/cmd/agent-sandbox-controller/main.go#L105-L111) の `--namespace=iris-m0` と `--leader-election-namespace=agent-sandbox-system` を使う。管理用の kubeconfig はクラスタの作成と検証にのみ使う。[導入処理](install.ts) は SHA-256 を照合してから公式の Namespace、ServiceAccount、CRD、Deployment を取り出す。公式の ClusterRole と ClusterRoleBinding は最初から適用しない。CRD の導入自体は引き続きクラスタに対する権限が必要。

[Role と RoleBinding](access.ts) は 2 組あり、どちらも `agent-sandbox-system` の `agent-sandbox-controller` だけを指定する。

| 名前空間 | 付与した権限 |
| --- | --- |
| `iris-m0` | Pod の作成・参照・更新・削除、Sandbox の参照・更新・削除、status と finalizers の更新、Service と PVC の参照、Event の作成とパッチ |
| `agent-sandbox-system` | リーダー選出用 Lease の作成・取得・更新と Event の作成・パッチ |

Deployment の起動前に、ServiceAccount と所属グループを指定して Kubernetes の SubjectAccessReview を 11 件実行する。2027-01-01 の kind では以下のとおり全件が期待どおりだった。想定外の許可、権限不足、評価エラー、応答欠落があれば導入を中止する。

- 許可 3 件は作業用 Pod の作成、Sandbox の監視、管理用 Lease の更新。
- 拒否 8 件は `default` と管理用名前空間での Pod 作成、`default` での Sandbox 一覧取得、作業用名前空間での Secret 取得、PVC・Service・RoleBinding の作成、NetworkPolicy の削除。

## Pod からの認証情報の参照を制限する

[Pod の作成権限](https://kubernetes.io/docs/concepts/security/rbac-good-practices/#workload-creation) があると、直接読む権限がない Secret も Pod にマウントできる場合がある。そこで、[作成・更新時の検査](admission.ts) を RoleBinding の作成より先に設定する。Kubernetes の [ValidatingAdmissionPolicy](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/) と Binding はクラスタ単位のリソースで、どちらも対象を `iris-m0` に限定する。ポリシー評価エラーでも作成を止める。

| Pod 定義 | 期待する動作 |
| --- | --- |
| 既定の ServiceAccount、自動マウントなし、固定の 1 コンテナと emptyDir | 許可 |
| Secret ボリューム、投影した ServiceAccount トークン | それぞれ拒否。ボリュームは emptyDir だけを許可 |
| ServiceAccount トークンの自動マウント | 拒否 |
| init コンテナの追加 | 拒否。通常コンテナ 1 個に限定し、エフェメラルコンテナも禁止 |
| Secret の envFrom 参照、個別キーの valueFrom 参照 | それぞれ拒否。環境変数はリテラルに限定 |
| imagePullSecrets | 拒否 |

2027-01-01 の kind では許可 1 件、拒否 7 件がすべて期待どおりだった。これらの定義を `kubectl create --dry-run=server` で API サーバーに送り、実際の Pod や Secret は作成しない。拒否はポリシー名と該当する理由が一致する場合だけ合格とする。サーバーへの接続失敗、権限エラー、Pod 自体の形式エラーは検証失敗になる。

作業用名前空間には実際の認証情報や権限を持つ ServiceAccount を置かず、Gitea の登録用 Secret は別の名前空間に置く。Iris の利用者に Pod や Sandbox を直接作成する権限は渡さない。この検査では文字列に直接埋め込んだ秘密値は判別できない。

## Controller が作成・更新できる Pod

[追加のポリシー](workloads.ts) は API サーバーが認証した Controller の ServiceAccount 名を照合する。対象を Pod 名で絞ると、別名の Pod を作るだけで検査から外れてしまう。そこで、このアカウントが `iris-m0` で作成・更新するすべての Pod に対し、[CNI](../network/) が処理する `run-` 接頭辞と `role=run` を必須にした。管理者が直接作る疎通確認用 Pod は追加の検査の対象外で、前節の認証情報の制限は引き続き適用される。

[固定テンプレート](resources.ts) から、用途別に許可するイメージのダイジェスト、Run ラベル、起動コマンド、readinessProbe のコマンドを取り出す。引数の追加、ライフサイクルフック、追加のプローブ、所定の HOME 以外の環境変数を拒否する。隔離テスト用のクラスタでは Run A・B の 2 通り、通し検証では編集用の 1 通りだけを許可する。[Kiro 専用の検証](../harness/kiro-pod.md) では別のイメージと起動コマンドを 1 通りだけ許可する。

RoleBinding の設定後、Deployment を起動する前に、管理者が `kubectl create --as` で Controller の ServiceAccount としてサーバー側の dry-run を行う。以下の 10 件はそれぞれ該当するポリシー名と拒否理由を照合する。

| 変更内容 | 件数 |
| --- | ---: |
| CNI の対象外の名前、別イメージ | 2 |
| 起動コマンドの変更、別用途の正規テンプレートのコマンドへの差し替え、readinessProbe のコマンド変更 | 3 |
| 引数、postStart、startupProbe、livenessProbe、環境変数の追加 | 5 |

2027-01-01 に独立した 2 つの kind クラスタで確認した。隔離テスト用は許可 2 件と拒否 10 件、編集用は許可 1 件と拒否 10 件がすべて期待どおりだった。両方で Controller による実際の Pod 作成と回収にも成功した。

この制限は Controller が指定する起動内容に適用される。管理側が入力を渡すために使う `kubectl exec` は別の権限であり、Controller の Role には含めない。

kind の標準ランタイム上の検証は、CRD のライフサイクルと通信・マウント設定に限る。gVisor の検証範囲は上記の固定ワークロードに限る。Kata、他ノードからの到達性、全プロトコルの遮断、データの物理消去は未検証。[Job との比較](../network/#job-の終了と回収) は別の環境で実施した。Job への自動切り替えは行わない。
