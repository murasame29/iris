# Iris の Go 管理コンポーネントを導入する

この chart は単一ユーザー向けの Controller と API を起動する。対象は固定課題の検証に限る。[実リポジトリの実行条件](../docs/adr/0002-execution.md)は別途満たす必要がある。以下はリポジトリのルートで、Helm 3、kubectl と導入先の context を使う。

**Run の通信遮断はクラスタ側で用意する。** chart が作成する NetworkPolicy は管理用の Controller と API の受信だけを制限する。今回の chart で、実クラスタ上の Run が起動直後の最初の通信から隔離されることは未検証。Helm の検査や Controller の Ready だけでは判定できない。実リポジトリのコードを渡す前に、固定課題で他の Run、管理 API、ノードのメタデータなどへの許可外通信が初回から遮断されることを確認する。

## 初回導入

1. **名前空間を分ける。** 管理用の `iris-system` と Run 用の `iris-runs` を用意する。既存の名前空間は再利用できる。新規の場合は次のように作成する。

   ```sh
   kubectl create namespace iris-system
   kubectl create namespace iris-runs
   kubectl label namespace iris-system iris-runs pod-security.kubernetes.io/enforce=restricted
   ```

2. **実行環境を準備する。** NetworkPolicy を強制できる CNI を使い、Run 用の名前空間に送受信の default-deny を先に適用する。[Agent Sandbox Core v1.0.15](../poc/sandbox/README.md) の CRD（`agents.x-k8s.io/v1beta1`）と Controller を別途導入し、監視先を `--namespace=iris-runs` にする。監視先を変更する場合は chart の `runNamespace` も合わせる。1 つの Run 名前空間を複数の Iris Controller で共有しない。

3. **イメージを用意する。** [Publish Iris control plane](../.github/workflows/controlplane-image.yml) は公開リポジトリの `main` から手動で実行する。GHCR の `ghcr.io/murasame29/iris-controlplane:sha-<commit>` をノードが pull できるようにし、ジョブの Summary の `@` より後ろ（`sha256:` と 64 桁の hex）を使う。別のレジストリに配布した場合は `image.repository` も変更する。Sandbox は既定で固定課題用 BusyBox を使う。変更時は `sandboxImage.repository` と `sandboxImage.digest` の両方を指定する。

4. **既存 Secret を準備する。** どちらも `iris-system` に置き、秘密値は Helm の引数や values に渡さない。PostgreSQL、Gitea、Runner は chart の管理外である。

   | 利用先 | Secret 名を指定する値 | キー | 用途 |
   | --- | --- | --- | --- |
   | API | `database.secretName`（既定 `iris-database`） | `url` | PostgreSQL 接続 URL。起動時に監査テーブルと index を作成できる権限が必要 |
   | Controller | `gitea.secretName`（任意） | `token` | 内部 Gitea の `iris` 組織配下で固定課題の Git 読み書きと Actions 結果の参照に使用 |

5. **環境別の設定を作る。** `IRIS_IMAGE_DIGEST` に手順 3 の digest、`IRIS_OWNER_ID` に利用者の GitHub 数値 ID を設定して実行する。修正ループを使う場合だけ `gitea.url`（認証情報を含まない内部のベース URL）と `gitea.secretName` を一緒に指定する。

   Sandbox の Pod に[既存の RuntimeClass](https://kubernetes.io/docs/concepts/containers/runtime-class/) を指定する場合は、下記の values に `sandbox.runtimeClassName`（例 `sandbox: {runtimeClassName: "kata"}`）を追加する。名前は 253 文字以内の DNS サブドメインとする。未指定または空文字なら Controller に `--sandbox-runtime-class` を渡さず、クラスタの既定値を使う。RuntimeClass の指定にかかわらず手順 2 の通信制限が必要。

   ```sh
   cat > iris-values.yaml <<EOF
   image:
     digest: "${IRIS_IMAGE_DIGEST:?}"
   ownerID: "${IRIS_OWNER_ID:?}"
   EOF
   helm lint deploy/helm/iris --strict -n iris-system -f iris-values.yaml
   helm template iris deploy/helm/iris -n iris-system -f iris-values.yaml --include-crds
   ```

6. **導入して起動を確認する。** 実行者には Iris の CRD 4 種の作成と、両名前空間のリソースを管理できる権限が要る。既存の CRD がある場合は先に下記の更新手順で差分を確認する。

   ```sh
   helm upgrade --install iris deploy/helm/iris -n iris-system -f iris-values.yaml --wait
   kubectl -n iris-system rollout status deployment/iris-controller
   kubectl -n iris-system rollout status deployment/iris-api
   kubectl -n iris-runs get role,rolebinding
   ```

   Controller はメトリクス（TCP 8080）と別の TCP 8081 で probe を受ける。`/healthz` はプロセスの応答を確認し、`/readyz` は Run と Sandbox の両方のキャッシュが初回同期を終えると成功する。

7. **接続元を限定する。** API は `http://iris-api:8080` で待ち受ける。同じ管理用名前空間で、Pod に `iris.murasame29.dev/api-client: iris` を設定したクライアントだけを許可する。ラベル値は Helm リリース名に合わせる。Controller は `ingress: []` を維持する。[標準の NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/#the-two-sorts-of-pod-isolation) は Pod が動くノードからの通信を許可するため、kubelet の probe 用に受信規則を追加する必要はない。ホスト側の通信も制限している場合は kubelet からの疎通を別途確認する。

   他の NetworkPolicy が受信を許可していないことも確認する。管理側の送信を別途制限する場合は、両 Pod から DNS と Kubernetes API、API から PostgreSQL と GitHub API、修正ループを使う Controller から Gitea への通信を許可する。

## 更新時の注意

chart の変更時は Helm 3 と PyYAML を用意し、`python3 deploy/test_chart.py` で RuntimeClass の指定・省略・不正値と Controller の probe を確認する。

1. CRD の原本を変更したら `make -C deploy/helm/iris sync-crds` で chart にコピーする。原本から削除したファイルは chart からも取り除く。`make -C deploy/helm/iris check-crds` はファイルの過不足と内容の差分で失敗する。手動公開 workflow もビルド前にこの検査を行う。
2. Helm は既存の CRD を更新しない。`kubectl diff -f deploy/helm/iris/crds` で変更内容と既存データへの影響を確認し、必要に応じて管理者が `kubectl apply -f deploy/helm/iris/crds` で先に反映する。その後、手順 5 と 6 を繰り返す。
3. Secret の値だけを更新した場合は、対象の Deployment を `kubectl -n iris-system rollout restart deployment/iris-api` または `kubectl -n iris-system rollout restart deployment/iris-controller` で再起動する。修正ループ用の作業領域は Controller Pod ごとの `emptyDir`（上限 256 MiB）で、Pod の削除時に失われる。
