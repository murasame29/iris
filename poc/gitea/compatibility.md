# GitHub Actions と Gitea Actions の互換性

[Issue #4](https://github.com/murasame29/iris/issues/4) の比較。実測は [kind 上の Gitea 29.0.0 と Runner 6.2.1](README.md) で、[固定ワークフロー](check.yaml) と [単独実行の追加ステップ](upload.ts) を実行した結果。GitHub Actions 上での実行は未検証。

| 項目 | GitHub Actions の仕様 | Gitea Actions の仕様 | Iris での実測と判断 |
| --- | --- | --- | --- |
| checkout | [actions/checkout](https://github.com/actions/checkout) は既定で対象の 1 コミットを取得。認証情報の保持は `persist-credentials: false` で無効化できる。 | [外部 Action の取得元](https://docs.gitea.com/usage/actions/comparison/) は既定で GitHub。自前の Gitea に切り替えられる。 | ジョブトークンで内部 Git から指定 SHA を直接 fetch し、HEAD の一致を確認。外部通信を許可していないため、checkout Action 自体の互換性は未確認。 |
| テストと除外 | [パス条件で除外したワークフロー](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs) の必須チェックは Pending に残る。 | [フィルターで除外された必須チェック](https://docs.gitea.com/usage/actions/comparison/) は成功扱いになる場合がある。 | 加算テストは修正前 0/2 成功、修正後 2/2 成功。README だけの変更では 10 秒後に該当 Run なし。[判定処理](run.sh) は対象 SHA、Run、Job、テスト件数、終了結果を照合する。 |
| 成果物 | [ダウンロード](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts) にはログインとリポジトリの読み取り権限が必要。既定の保持期間は 90 日。 | [プレビュー](https://docs.gitea.com/usage/actions/artifacts/) には Run の閲覧権限が必要。発行済みの署名付き URL はセッション不要で 1 時間有効。 | [JSON を保存して検証](README.md#成果物の保存と失効)。権限剥奪後はダウンロード API が 404 でも既発行 URL は 200。削除後は両方 404。URL の直接配布は避ける。 |
| 権限 | [GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token) は実行元リポジトリに限定され、[permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions) で権限を絞れる。 | [GITEA_TOKEN](https://docs.gitea.com/usage/actions/token-permissions/) は管理側で上限を設定できる。`checks` と `statuses` は非対応。 | `contents: read` を指定。対象の読み取りは HTTP 200、ファイル作成は 403。別の非公開リポジトリの読み書きは両方 404。 |

## ARC を検討する条件

内部 Git での修正とテストには Gitea Actions を候補として残す。上流の必須チェックなど、GitHub Actions での実行が必要になり、かつ Kubernetes 上で使い捨て Runner を管理する場合に [Actions Runner Controller](https://docs.github.com/en/actions/concepts/runners/actions-runner-controller) を検討する。ARC は GitHub のサービスに接続するため、導入時は本人が公開を承認した SHA を扱う経路に限定する。
