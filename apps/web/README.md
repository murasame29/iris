# Iris のローカルレビュー

React と Vite の画面から、固定の加算課題を実行できる。初回の起動で 1 件を自動実行する。ローカルの Git、PostgreSQL と隔離 CI を使う。Codex ACP、Kiro CLI、Kiro Crew の選択は保存するが、この画面では全経路に同じ固定の修正案を返す。モデルのクレジットと GitHub の資格情報は不要。

## 起動

ルートで Linux 版 Node.js 24.11.1、Git、Docker と `/var/run/docker.sock` を用意する。初回は npm 依存と、ダイジェスト指定のイメージを取得する。

```sh
npm ci --ignore-scripts
docker pull postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
docker pull docker.io/library/node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7
npm run demo:web
```

[127.0.0.1:4317](http://127.0.0.1:4317) を開く。Vite の開発サーバーは起動しない。フォント、アイコン、スクリプトは同じサーバーから配信する。終了は Ctrl+C。通常終了時に各一時 Git と DB を破棄する。Docker デーモン停止や強制終了後の自動回収は未対応。

## 試せること

1. 「変更内容」で内部 Git の差分を確認し、コピーまたはダウンロードする。「チェック」には修正前後の成功件数と各 CI の ID が出る。
2. 「追加指示」にメモを入力し、ハーネスと「再修正あり」を選んで再実行する。元のベース SHA から始まり、最初に誤った修正を入れて CI を失敗させ、次の修正で成功する。「実行履歴」で同じ Task の Run を切り替えられる。
3. 「新しいタスク」から別の Task を作成できる。実行中に「停止」を押すと処理を中断し、回収を待つ。同時実行は 1 件、1 セッションの合計は最大 20 件。
4. 最新の成功 Run で「Draft PR を確認」を押す。下書きをコピーできる。「ローカルで承認」では確認した SHA と CI ID を再照合する。承認は検証専用で、リモートの変更や PR の作成は行わない。

## 実行境界

[ローカル専用のサーバー](../../poc/web/server.ts) はループバックに限定し、Host と変更操作時の Origin を照合する。API には起動ごとの HttpOnly Cookie が必要。端末のローカルユーザーは誰でもセッションを開始できる。共有サーバーへの公開、ポート転送、秘密値の入力は避ける。

[セッション](../../poc/web/session.ts) は固定の所有者とリポジトリを使う。入力した指示は DB に保存し、最初の指示の冒頭をタイトルに使う。任意のコード、コマンド、接続先、トークンは受け付けない。試行ごとに検証用 ID を割り当て、[固定のプログラムをホストから分離して採点](../../poc/ci/isolated.md)する。Kubernetes Agent Sandbox と Gitea Actions は[別の通し試験](../../poc/e2e/)で検証する。

## ブラウザ試験

Playwright に対応した Chromium を初回に用意する。サーバーを停止した状態で実行する。専用の一時 DB とローカルサーバーを起動し、外部へのブラウザリクエストがないことも確認する。

```sh
npx playwright install chromium --only-shell
npm run test:web
```
