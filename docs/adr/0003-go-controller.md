# ADR 0003　管理側を Go の Kubernetes Controller にする

**決定（案）**　Iris の管理側を Go 製の Kubernetes Controller（controller-runtime）として実装する。最終形は、依頼を受けて計画、編集、テスト、提出まで自律的に進める長時間セッション型の開発エージェントとする。[ADR 0001](0001-m0.md)・[ADR 0002](0002-execution.md) の権限境界と未信頼コードの扱いは変えない。

## 背景

M0 は TypeScript で、Controller（`apps/controller`）は Run の起動・回収を関数として持つ。試行の状態は PostgreSQL の行ロックで管理し、Sandbox の回収は UID 照合で行う。一方で次の課題がある。

- プロセス障害後に実行環境の UID を復元・照合できない（`apps/controller/README.md`）。
- Controller は Kubernetes の reconcile ループではなく、呼び出しごとの手続きである。
- 長時間セッション（計画、複数の編集・検証、追加指示）を、再起動をまたいで継続する仕組みがない。

Kubernetes の宣言的な状態と reconcile は、この 3 点に合う。

## 決定内容

1. **CRD で状態を持つ。** `Task`、`Run`、`Attempt`、`Approval` を CRD にする。Run の `status` に Sandbox の UID、試行番号、入力 SHA、CI 実行 ID を記録する。Controller が再起動しても、reconcile が UID を照合して回収を続ける。
2. **Sandbox は Agent Sandbox の CR を所有する。** Run が Sandbox を `ownerReference` で所有し、削除と期限切れは finalizer で回収する。UID が一致しない Sandbox には入力を渡さない。必要な CRD がないときは開始せず、Job に切り替えない（ADR 0002 のまま）。
3. **PostgreSQL は etcd とは別の永続レイヤーとして残す。** etcd（CRD）は Run の実行状態と reconcile の正とし、PostgreSQL は業務データの正とする。役割は次のとおり。
   - テナントとユーザー、組織と所有関係、リポジトリの連携設定、Skills の設定
   - 監査記録、差分・ログの索引、利用量と課金
   - 承認の一回消費（行ロックが必要）
   - Task・Run の履歴の検索（CR は完了後に削除してよい）

   起動権の排他は CRD の `resourceVersion` による楽観ロックと、試行 CR の一意な名前で確保する。CR は DB を参照せず、Controller が必要な値を spec に写す。DB が止まっても既存の Run の回収は続ける。
4. **API は別バイナリにする。** 本人認可と SSE を扱う API サーバーは Go の別 Deployment とし、Controller とは CR 経由でのみ通信する。Controller の ServiceAccount は作業用名前空間に限定し、`exec` 権限を持たない。
5. **セッション型の Run を導入する。** 1 Run は 1 Sandbox を持ち、`Turn`（指示 1 回分）を追加できる。計画、編集、検証、提出判定を Turn の状態遷移として reconcile する。再修正の上限と期限は Run の spec で固定する。
6. **ハーネスの接続は Go のアダプターにする。** Codex ACP、Kiro CLI、Kiro Crew を共通インターフェースの背後に置く。認証情報は Sandbox に渡さない。
7. **Web UI は当面 TypeScript のまま残す。** API の契約（OpenAPI）を固定して、管理側だけを Go に置き換える。

## 移行方針

TypeScript の実装は、Go 版が同じ検証（`poc/e2e` の成功、中断、上限、失効）を通すまで残す。置き換えは段階的に行い、各段階で既存の試験を Go 版に移植して比較する。

| 段階 | 内容 | 完了条件 |
| --- | --- | --- |
| G0 | この ADR の承認、`go.mod`、CRD スキーマ、kind 上の envtest 基盤 | CRD を適用し、空の reconcile が動く |
| G1 | `Run` Controller が Agent Sandbox を作成・回収する（UID 照合、期限、finalizer） | 停止、期限切れ、Controller 再起動後の回収を kind で確認する |
| G2 | 本人認可の照会と API（Task・Run の作成、停止、SSE）。既存の PostgreSQL スキーマを Go から使う | `poc/identity` の失効試験を Go 版で再現する |
| G3 | 内部 Git と Gitea Actions の連携、修正ループ（再修正は最大 1 回。`spec.maxRepairs` は 0〜1） | `poc/e2e` の成功、中断、上限、失効が Go 版で通る |
| G4 | ハーネス接続（Codex ACP、Kiro CLI、Kiro Crew） | 3 経路で同じ修正 SHA を復元する |
| G5 | 承認と Draft PR（一回消費、提出直前の再照会） | 模擬 GitHub API で通し、実提出は別途承認を得る |
| G6 | セッション型の Run（Turn、追加指示、再開） | Controller の再起動をまたいでセッションを継続できる |

以降の M4（複数ユーザー）から M9 は、G6 の後に ADR 0001 の表に従って進める。

## 未決事項

- Agent Sandbox の CR の API バージョンと、Run から所有する際の制約を確認する。
- テナントとユーザーのスキーマは M4（複数ユーザー）の前に設計する。G0〜G6 は単一ユーザーのまま進める。
- Go の依存は最新の安定版に固定し、Controller のイメージは digest で固定する。
- Go 版の配布では、Kiro CLI を含めない方針（ADR 0001 の §4）を維持する。
