# flowers での検証（G1・G2）

2027-01-02 に flowers（context `admin@flowers`）で実測した。Controller と API は手元で実行し、制限付きの ServiceAccount のトークンで flowers の Kubernetes API に接続した。GitHub は `hack/githubstub` で代用した。

## 前提

- Agent Sandbox Controller v1.0.15 は `--namespace=iris-runs` だけを監視する。Run と Sandbox は `iris-runs` に置く。`iris-runs` は Pod Security の `restricted` を強制し、default-deny の NetworkPolicy を持つ。
- ServiceAccount と検証用 PostgreSQL は専用の名前空間 `iris-go-verify` に置いた（`manifests.yaml`）。Role と RoleBinding は `iris-runs` に作った。

## 確認した内容

| 項目 | 結果 |
| --- | --- |
| ServiceAccount の権限 | Controller は Sandbox の作成と削除、Run の更新ができる。`pods/exec`、Secret、他の名前空間は拒否された。API は Sandbox を作れない |
| Run の払い出し | API の `POST /tasks/{id}/runs` から、Sandbox と Pod が `iris-runs` で Running になった（restricted の Pod Security を通過） |
| UID の記録 | Run の `status.sandboxUID` が Sandbox の UID と一致した |
| 停止 | `cancel` で Run が `cancelled` になり、Sandbox と Pod が消えた。SSE に `running`、`cancelled` の順で届き、接続が閉じた。終了済みの再 cancel は 409 |
| 本人認可 | トークンなしは 401、別ユーザーは 403 だった。失効（スタブで権限を取り消し）後は SSE が閉じ（最長 5 秒間隔の再確認）、GET は 403 になった |
| Controller の停止中の期限切れ | Run の期限後、Controller が止まっていても Agent Sandbox が `shutdownTime` で Sandbox と Pod を回収した。Controller の再起動後、Run は `failed`（`DeadlineExceeded`）になった |
| Controller の再起動 | 期限内の Run で、再起動の前後で Sandbox の UID と Run の `status.sandboxUID` が変わらなかった |
| Run の削除 | finalizer が Sandbox を回収してから Run が消えた |
| 監査 | PostgreSQL の `iris_audit` に、許可と拒否が操作ごとに記録された |

## 未検証

- 実際の GitHub App のユーザートークンでの認可（スタブで代用した）。
- Cilium による通信制限の実測（Sandbox の Pod は default-deny 下で起動した。送受信の遮断は今回測っていない）。
- Controller と API の flowers 上での常駐（手元のプロセスで実行した）。
- 子 Pod の消滅時間の計測。

## 後始末

検証後に、`iris-go-verify` 名前空間、`iris-runs` の Role と RoleBinding、Run・Task を削除した。`iris.murasame29.dev` の CRD 4 種は flowers に残している。

# flowers での検証（G3: 内部 Git と CI の修正ループ）

2027-01-02 に、専用の名前空間 `iris-ci-verify` に Gitea 29.0.0（rootless）と、使い捨ての Gitea Runner 6.2.1 を 2 台起動して実測した（`ci/`）。Runner は host モードで、固定サンプル（`fixtures/add`）専用である。実リポジトリの実行には使わない。Controller は手元で実行した（Gitea へは port-forward）。

| 項目 | 結果 |
| --- | --- |
| ベース SHA の CI | Gitea の実行 1 が `failure`。ジョブログの集計は 2 件中 0 件成功、2 件失敗 |
| 修正 | Controller の `controlled` fixer が `add.js` の演算子だけを直し、`fix-<sha>` ブランチに push した（変更ファイルは `add.js` のみ） |
| 修正 SHA の CI | 別の Runner で Gitea の実行 2 が `success`。実行 ID がベースと異なることを確認した |
| Run | `Succeeded`（`Result=True Repaired`）。`status.repair` に両方の実行 ID と判定を記録した。成功後に Sandbox は回収された |

## 見つかった問題

Gitea のジョブログは各行の先頭に時刻が付く（`2027-01-02T05:23:12.8362590Z # tests 2`）。最初の正規表現は行頭に `#` を要求していたため、実機のログを読めなかった。時刻つきの形式を受け付けるよう直し、単体試験を追加した。

## 未検証

- 実リポジトリの CI。Runner と資格情報を共有しない別の実行環境（ADR 0002）は未実装。
- 修正がワークフローを書き換える場合の防止。`controlled` fixer は `add.js` だけを変えるが、モデルによる修正（G4）では差分の検査が要る。
- Runner の通信制限の実測（NetworkPolicy は適用したが、遮断は測っていない）。
- 修正と CI の間で Controller が再起動した場合の実機確認（単体試験では `FixClaimed` による再実行の拒否を確認した）。
- Controller の flowers 上での常駐。

## 後始末

`iris-ci-verify` と `iris-go-verify` の名前空間、`iris-runs` の Role と Run を削除した。Controller の停止後に Run の finalizer が残ったため、検証用の Run だけ手で外した。CRD は flowers に残している。
