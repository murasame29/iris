# 検証用の Git リポジトリを再現する

[本人権限](../identity/) と [ハーネス比較](../harness/) は同一のソースから始める。リポジトリのルートで以下を実行する。Node.js 24.11.1 以上と Git があればオフラインで動く。

```sh
npm run poc:fixture
```

[固定の 3 ファイル](../../fixtures/add/) だけをコミットした Git bundle を作成し、新しいディレクトリに clone する。両方のテストが失敗することを確認し、一時ディレクトリを削除する。コミット日時と作者を固定した。ソースの SHA は `9f0ca5e58f04ec765c0dba574806e34e365fafe5`。内部 CI では信頼済みのテスト定義を追加するため、[Gitea 上の初期コミット](../gitea/) とは SHA が異なる。

## 手元に残す場合

```sh
mkdir -p .lab
npm run poc:fixture -- .lab/add.bundle
git clone .lab/add.bundle .lab/add
git -C .lab/add rev-parse HEAD
```

保存先には未使用の `.bundle` パスを指定する。既存ファイルは上書きしない。各ハーネスには同じ bundle を新しい作業領域に展開する。GitHub App の実測時にはこのコミットを検証専用の非公開リポジトリに用意し、[本人権限の手順](../identity/#ブラウザで認可して一度に測る) に従う。既定の SHA はこの bundle に一致する。コマンド自体は GitHub への送信、モデルの起動、個人設定の読み込みを行わない。保存した bundle と clone は検証後に削除する。
