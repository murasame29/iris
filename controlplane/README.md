# controlplane

管理側の Go 製 Kubernetes Controller。設計は [ADR 0003](../docs/adr/0003-go-controller.md)。現在は G0（CRD スキーマと envtest 基盤）まで。

- `api/v1alpha1`: `Task`、`Run`、`Attempt`、`Approval` の CRD 型
- `internal/controller`: `Run` の reconciler（G0 は対象の取得だけ）
- `config/crd/bases`、`config/rbac`: `make manifests` で生成する

## 開発

1. `make generate manifests` で deepcopy、CRD、RBAC を生成する。
2. `make build` でビルドする。
3. `make test` で envtest を使った試験を実行する。kube-apiserver と etcd のバイナリを `setup-envtest` が取得する。
