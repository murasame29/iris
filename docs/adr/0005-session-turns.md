# ADR 0005　セッション型 Run（Turn）の設計

**決定（案）**　追加指示 1 回分を `Turn` として、Run の子の CRD にする。Turn が状態遷移、修正の上限、CI の証跡を持ち、Run は Sandbox と期限、停止要求を持つ。Sandbox の世代と修正の番号を別のフィールドに分け、承認の根拠は Turn の status に保存する。この ADR は [ADR 0003](0003-go-controller.md) の決定 5 と [ロードマップ](../roadmap.md) の v0.5（G6）を具体化する。コードは変更しない。

## 現状（main）

設計は次の実装を前提にする。

- `Run` は 1 つの Sandbox を持つ。Sandbox 名は `<run>-a<attempt>` で、`status.attempt` は未設定なら 0 になり、Sandbox を置き換える処理がないため常に 0 である（`internal/sandbox/sandbox.go` の `Name`、`internal/controller/run_controller.go` の `ensure`）。Sandbox が消えた Run は `SandboxLost` で失敗にする。
- 修正ループは `Run.status.repair`（`BaseCI`、`Fix`、`FixCI`、`Done`）にあり、修正の上限は `spec.maxRepairs`（0〜1）。`FixClaimed` を Fixer の呼び出し前に書き、呼び出し後に結果が残っていなければ `FixInterrupted` で失敗にする（`repair_controller.go`）。Fixer の ref は `iris/<run>/repair-1` に固定されている。
- Run の終了は `RepairReconciler` が `Succeeded` または `Failed` にする。期限と停止要求は `RunReconciler` が Sandbox を回収して反映する。
- `Attempt` CRD は型が登録されているだけで、Controller と API のどこからも使われていない（`irisv1.Attempt` の参照が 0 件）。`Number` は 0〜2 に制限されている。
- API は Task と Run の作成、取得、`cancel`、SSE（`events`）を持つ（`internal/api/server.go`）。状態を変える操作は認可と監査に成功しなければ拒否する。SSE は Run の UID に固定し、配信のたびと一定間隔で認可を再確認する。
- 承認（`internal/approval`）は `Attempt` が 1 または 2、`WorkflowSHA`、`CIRunID`、`CIJobID`、`Tests` を要求する。一方、`CIResult` は `runID`、`jobID`、`verdict`、`reason` だけで、ワークフロー SHA を持たない。

## 課題

1. 追加指示を受ける場所がない。`spec.instruction` は Run の作成時に 1 つだけ固定される。
2. 「試行番号」が 3 つの意味で使われている。Sandbox の世代（`status.attempt`、`<run>-a<n>`）、修正の番号（ADR 0001 の 1、2。Fixer の ref は `repair-1`）、`Attempt` CRD の `Number`。
3. 承認に必要な証跡（ワークフロー SHA、CI 実行 ID、ジョブ ID、テスト件数）が Run の状態だけではそろわない。レビュー（`iris-pr-review.md` の「提出経路は未完成」）でも指摘済みである。
4. Controller の再開規則が修正ループの `FixClaimed` 1 箇所に閉じている。

## 決定内容

### 1. Turn は CRD にする

| 観点 | Run の配列（spec または status） | Turn CRD（推奨） |
| --- | --- | --- |
| etcd のサイズ | 指示、CI 結果、証跡が Run に積み上がる。etcd の要求上限は既定で約 1.5 MiB で、長いセッションで超えうる | オブジェクトが Turn ごとに分かれ、Run は小さいまま |
| 更新競合 | API の追加・停止、Run Controller、Repair Controller が同じ Run を書く。API の `cancel` は resourceVersion の楽観ロックなので、Turn の追加と競合して再試行が増える | API は Turn を作成するだけで Run を更新しない。Turn の status は Turn Controller だけが書く |
| 履歴の保持 | 配列を切り詰めるか、完了後に消すしかない | Run の ownerReference で Run と一緒に削除される。完了後の履歴は ADR 0003 の決定 3 のとおり PostgreSQL に置く |
| API からの追加 | 既存の Run の更新（パッチ、spec の検証、追加専用の制約）が必要 | 新規作成のみ。名前の一意性で順序と二重追加を制御できる |
| 認可と監査 | Run の更新と区別しにくい | Turn の作成と停止を別の操作として認可、監査できる |

Turn CRD の追加コストは、CRD の追加と一覧取得のラベル選択（`iris.murasame29.dev/run=<run>`）である。以降はこの推奨で設計する。

- `Turn` の名前は `<run>-t<n>`（n は 1 から）とする。API が現在の最大 n に 1 を足して作成し、`AlreadyExists` なら再計算して再試行する。これは ADR 0003 の決定 3（起動権を CR の一意な名前で確保する）と同じ方式である。
- `spec` は作成後に変更できない（CEL の `self == oldSelf`）。`instruction`、`runName`、`sequence` を持つ。停止だけは `spec.cancel` を true にできる（false に戻せない）。
- `Attempt` CRD は Turn で置き換え、使用されていないので段階 S6 で削除する。

### 2. Turn の状態遷移

```text
Queued -> Planning -> Editing -> Verifying -> AwaitingApproval -> Succeeded
              |          ^            |
              |          +-- 修正 ----+   (上限内のみ)
              +-> Failed / Cancelled（どの状態からも）
```

| 状態 | 内容 | 現在の実装との対応 |
| --- | --- | --- |
| `Queued` | 先行する Turn の終了待ち。同じ Run で実行中の Turn は 1 つだけ | なし |
| `Planning` | 計画とベースの確認。初期は、ベース SHA の CI が実際に失敗していることの確認だけを行う | `StepBaseCI` |
| `Editing` | Fixer による修正と内部 Git への push | `StepFix` |
| `Verifying` | 修正 SHA の CI を確認する | `StepFixCI` |
| `AwaitingApproval` | CI が成功した証跡がそろい、承認と提出を待つ | なし（現在は `Succeeded`） |
| `Succeeded` `Failed` `Cancelled` | 終了 | `Done` と Run の終了 |

遷移の条件は次のとおりにする。

1. **Queued から Planning**　Run が `Running`（Sandbox が Ready）で、先行する Turn がすべて終了している。
2. **Planning から Editing**　ベース SHA の CI が `Failed`。`Passed` なら `NothingToFix`、判定不能なら `CIInvalid` で `Failed`。CI の結果待ちは `Planning` のまま再確認する（現在の `Pending` と同じ）。
3. **Editing から Verifying**　Fixer が無効でない SHA を返し、push の直前の再読込（UID、停止、期限）に通って push できた。`maxRepairs` が 0 なら `RepairDisabled` で `Failed`。
4. **Verifying から AwaitingApproval**　修正 SHA の CI が `Passed` で、ベース SHA の実行を使い回していない。
5. **Verifying から Editing**　CI が `Failed` で、この Turn の修正回数が上限未満のときだけ。上限に達していれば `RepairExhausted` で `Failed`。現在の上限は 1 なので、この遷移は上限を 2 以上に上げるまで使われない。
6. **AwaitingApproval から Succeeded**　承認が消費され、提出判定が完了した（v0.4 の提出経路）。提出を伴わない Turn の扱いは未決事項 1。
7. **終了と停止**　`spec.cancel`、Run の停止、期限、Run の削除はどの状態でも優先する。外部への書き込み（push、承認の消費、提出）の直前に、Run と Turn を読み直して停止、期限、UID、Sandbox の UID を確認する（現在の `active()` と同じ）。

リトライと期限の扱いは次のとおりにする。

| 事象 | 扱い |
| --- | --- |
| Gitea や API の一時障害 | エラーを返して controller-runtime の再試行に任せる。`Failed` にしない（現在の CI 確認と同じ） |
| CI の判定が不正（`CIInvalid`） | `Failed`。自動で再実行しない |
| Fixer の呼び出し後に結果が不明 | `Failed`（`FixInterrupted`）。自動で再実行しない |
| 期限 | Run の `spec.deadline` を Turn も引き継ぐ。Turn 個別の期限は持たない（未決事項 3） |

**修正の上限と複数 Turn の関係**　`spec.maxRepairs`（0〜1）は Turn ごとの上限として読む。Run 全体の総量は、`spec.deadline` と `spec.maxTurns`（新設。値は未決事項 2）で制限する。Turn 1 が修正を使い切っても、追加指示の Turn 2 は別に修正 1 回を使える。総量を Run 全体で 1 回にすると、追加指示で修正できないため採らない。

### 3. Sandbox の世代と修正の番号

3 つの番号を別の名前に分ける。

| 意味 | 名前 | 場所 | 備考 |
| --- | --- | --- | --- |
| Sandbox の世代 | `status.sandboxGeneration` | Run | 現在の `status.attempt` と同じ値。Sandbox 名 `<run>-a<n>` は変えない。既存の Sandbox が孤立しないよう、`status.attempt` は S5 まで同じ値を書き続ける |
| 修正の番号（ADR 0001 の 1、2） | `status.repairNumber` | Turn | その Turn での修正の通し番号（1 から）。Fixer の ref は `iris/<run>/t<n>/repair-<k>` にする |
| Turn の順序 | `spec.sequence` | Turn | 1 から |

`Attempt` CRD の `Number` は使わない。承認の `Attempt`（1 または 2）は、Turn 内の `repairNumber` をそのまま使う。現在の Controller は `repair-1` しか作らないので、2 は上限を上げたときに初めて到達する。

**Sandbox 世代の進め方**

1. 世代は Sandbox を置き換えたときだけ進める。Turn の数とは無関係にする。
2. 現在は Sandbox が消えた Run を `SandboxLost` で失敗にする。これを、実行中の Turn がないとき（アイドルの Run）に限り、世代を進めて新しい Sandbox を作る動作に変える。実行中の Turn があるときは、その Turn を `Failed`（`SandboxLost`）にし、Run は続ける。
3. UID が記録と違う Sandbox、または他者が所有する同名の Sandbox は、従来どおり Run を `Failed` にする（`SandboxUIDMismatch`、`SandboxConflict`）。世代を進めて回避しない。
4. 新しい世代の Sandbox の作業領域は空から始まる。Turn の入力は内部 Git の ref（前の Turn の最終 SHA）から復元する。ADR 0001 の通し検証で、Sandbox の破棄後も新しい clone から修正 SHA を復元できることを確認済みである。

**承認の根拠**　Turn の status に次の証跡を持つ。承認は Turn と `headSHA` を指し、提出は提出直前にこの証跡を再照会する。

| フィールド | 内容 | 現在の有無 |
| --- | --- | --- |
| `verification.headSHA` | 検証した SHA | `repair.fixSHA` |
| `verification.ciRunID`、`ciJobID` | Gitea の実行とジョブ | `CIResult` にある |
| `verification.tests` | `verify` が照合したテスト件数（`spec.ci.tests`） | `spec.ci.tests` にある |
| `verification.workflowSHA` | 実行されたワークフローの SHA | **ない**。`ci.Report` にも `gitea.Outcome` にもない |
| `verification.sandboxGeneration`、`sandboxUID` | 検証時点の世代と UID | Run の status にある |

`workflowSHA` は CI の取得側（`internal/ci`、`internal/gitea`）に追加が必要で、Gitea の実行 API から取得できるかは未検証である（未決事項 4）。取得できるまでは、承認を作成しない。

提出のブランチ名は Turn と修正の番号を含め、同じ Run の再承認でも衝突しないようにする。承認の作成から提出までの再開手順は ADR 0002 と `internal/publish` の範囲とし、この ADR では Turn が証跡を持つことだけを決める。

### 4. 追加指示の API

| 操作 | メソッドとパス | 認可の操作 |
| --- | --- | --- |
| Turn の追加 | `POST /tasks/{task}/runs/{run}/turns` | `createTurn`（新設） |
| Turn の取得 | `GET /tasks/{task}/runs/{run}/turns/{turn}` | `getRun` を流用 |
| Turn の停止 | `POST /tasks/{task}/runs/{run}/turns/{turn}/cancel` | `cancelTurn`（新設） |

1. **認可**　既存の `authorize` を使い、Task の `Repository` を `Check` に渡す。本人の権限の照会に失敗したら拒否する。
2. **追加の前提**　Run が終了していない、期限内、停止要求がない、`maxTurns` に達していない、Run と Task の UID が読み込み時から変わっていない。満たさなければ `409`。
3. **監査**　追加と停止を `mutating` として監査し、書けなければ拒否する。`AuditEvent` に `TurnID` を加える。指示の本文は監査に保存しない。
4. **入力の検証**　本文は JSON のみ、未知のフィールドと余分なデータを拒否する（既存の `decode`）。長さの上限は etcd の要求上限より十分小さくする（値は未決事項 2）。
5. **SSE**　既存の `events` は Run の UID に固定して Run の状態を配信する。Turn の変化は `event: turn` として同じ接続で配信し、固定する Turn の UID を接続時に記録する。配信のたびの認可の再確認と、拒否または照会失敗での切断は変えない。

**本人の権限の失効**　Controller は利用者のトークンを持たないので、Controller から権限を再照会できない。失効は次の順で止める。

1. 失効を確定する処理（ADR 0004 のテナント、所属、リポジトリ連携の削除）が、影響を受ける Run の `spec.cancel` を true にする。対象は Task の `ownerID` と `repository` で選ぶ。Run の停止は Turn をすべて `Cancelled` にし、Sandbox を回収する。
2. 外部への書き込みの直前に Run と Turn を読み直す（上記の遷移条件 7）。失効と書き込みの間の窓を、読み直しの 1 回分に限定する。
3. 提出は、提出直前に本人の書き込み権限を再照会する（`internal/publish` の `confirm`）。失効後は提出しない。

ADR 0004 は API への接続をまだ行っていないので、1 の接続は v0.6 の依存になる。それまで（単一ユーザー）は、Turn の追加ごとの認可と、SSE の再確認だけで、進行中の Turn は止まらない。この限界を未決事項 5 に記録する。

### 5. Controller の再起動をまたいだ再開

原則は `FixClaimed` の一般化である。外部に副作用を出す段階は、呼び出しの前に status に「開始した」と記録する。再起動後に「開始した」が残り、結果が残っていなければ、自動では再実行せず `Failed` にする。

| 状態 | 再起動後の扱い | 理由 |
| --- | --- | --- |
| `Queued` | 自動で再開 | 副作用がない |
| `Planning` | 自動で再開 | CI の結果の読み取りだけで、繰り返しても同じ結果になる |
| `Editing`（`fixClaimed` なし） | 自動で再開 | Fixer を呼ぶ前 |
| `Editing`（`fixClaimed` あり、`fixSHA` なし） | `Failed`（`FixInterrupted`） | Fixer または push の途中で、内部 Git の ref の状態が不明（現在の動作のまま） |
| `Verifying` | 自動で再開 | 記録した `fixSHA` の CI の読み取りだけ |
| `AwaitingApproval` | 自動で待機 | 副作用がない。承認の消費は PostgreSQL の一回消費が正 |
| 提出の途中 | この ADR の範囲外（ADR 0002、`internal/publish`） | 部分成功後の再開手順は提出側で決める |

Run の Sandbox については、Sandbox の UID の照合を再開の前提にする（現在の `ensure`）。UID が一致しない場合は再開しない。Turn の一覧は、Controller の再起動後もキャッシュの再構築で揃うので、再起動の前後で Turn の順序は `spec.sequence` で決まる。

`FixInterrupted` を減らす案（Fixer の ref を決定的にし、再開時に ref を照合して続行する）は、内部 Git の照会が必要で検証していないため、未決事項 6 とする。

### 6. 移行

既存の CRD との後方互換のため、追加はすべてフィールドの追加（任意）と新規 CRD にする。変換 Webhook は使わない。

| 段階 | 内容 | 完了条件 |
| --- | --- | --- |
| S1 | `Turn` CRD と `status.sandboxGeneration` を追加する。`spec.session` が false（既定）の Run は、Run Controller が `spec.instruction` から Turn 1 を自動で作る。`RepairReconciler` は Turn を対象にし、Run の `status.repair` に結果を写す。`status.attempt` は同じ値を書く | 既存の `lifecycle_test`、`repair_test`、`recovery_test` が変更なしで通る。Turn の envtest で遷移と `FixClaimed` の失敗を確認する |
| S2 | `workflowSHA` の取得と、Turn の `verification` の記録。承認の `Attempt` に `repairNumber` を使い、Fixer の ref とブランチ名を Turn と修正番号つきに変える | 証跡がそろわない Turn で承認を作成できない負例を含めて通る。模擬 GitHub で提出が通る |
| S3 | Turn の API（追加、取得、停止）、認可、監査、SSE | 別人の追加と停止が拒否される。追加と停止が監査に残る。`poc/identity` 相当の失効試験（SSE の切断）が Turn でも通る |
| S4 | `spec.session` が true の Run（複数 Turn、`maxTurns`、Sandbox の世代更新、再開の一覧） | Controller を停止して再開し、表の各状態が期待どおりに進む、または失敗になる。アイドル中に Sandbox を削除しても次の Turn が新しい世代で完了する。本物のクラスタでの確認は別担当 |
| S5 | 失効の伝搬（ADR 0004 の接続後） | 所属を外すと、進行中の Turn が停止し、Sandbox が回収される |
| S6 | `Attempt` CRD、`Run.status.repair`、`Run.status.attempt` を削除する | API の互換期間の終了を確認してから行う |

S1 から S3 は ADR 0003 の G6 の前半にあたる。S4 の完了が G6（v0.5）の完了条件「Controller の再起動をまたいでセッションが続く」に対応する。

## 未決事項

1. 提出を伴わない Turn（調査や計画だけの指示）を `AwaitingApproval` に入れず `Succeeded` にする条件。`spec.submit` のようなフラグが要るかを決める。
2. `spec.maxTurns` の値と、Turn の指示の長さの上限。
3. Turn ごとの期限を持つか。現在は Run の期限だけを使う。
4. Gitea の実行 API から `workflowSHA` を取得できるか。できなければ、取得元（リポジトリの SHA からの導出など）を決める。
5. 単一ユーザーの間は、権限の失効で進行中の Turn が止まらない。v0.6 までの運用上の扱いを決める。
6. `FixInterrupted` を、ref の照合による続行に置き換えるか。内部 Git の照会と、push が途中で終わった状態の検証が要る。
7. アイドルの Run を何で終了するか（期限のみ、明示の終了操作、アイドル時間）。`spec.session` が true の Run は、この決定までは期限か停止でしか終わらない。
8. 完了後の Turn の履歴を PostgreSQL に書く主体とタイミング（ADR 0003 の決定 3 の履歴。v0.9 の保持期間の削除と合わせる）。
