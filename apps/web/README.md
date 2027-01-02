# Iris のレビュー画面

React と Vite の画面で日本語と英語を切り替えられる。使い方に合わせて起動方法を選ぶ。

| コマンド | 対象とモデル |
| --- | --- |
| `bash apps/resident/connect.sh --context admin@flowers murasame29/iris` | [flowers の常駐 Web・API・Controller](../resident/) に接続。Kiro の利用時のみ末尾に `--kiro-included-credits` を指定 |
| `npm run demo:github -- murasame29/iris` | GitHub の公開ファイルを選び、ローカル Ollama で編集 |
| `npm run demo:github -- murasame29/iris --kiro-included-credits` | Ollama と Kiro CLI を選択可。Kiro 選択時はファイルと依頼を外部に送り、クレジットを使用 |
| `npm run demo:github -- --context admin@flowers murasame29/iris` | [flowers の Agent Sandbox](../../poc/flowers/) と使い捨てのローカル DB。Kiro は末尾に `--kiro-included-credits` を付けると選択可 |
| `npm run demo:web` | 固定の加算課題をモデル接続なしで実行 |

実モデルの準備、起動時の一度限りの URL、追加指示、静的検査と制約は[公開ファイルの編集手順](../../poc/web/)を参照。WSL では Linux の Bash で実行する。常駐版のイメージと CLI の接続先は従来版のまま。新しい画面と Kiro の処理を試すには上の一時 DB のデモを使う。新しい常駐版がマイグレーション 008 を適用するまでは、このブランチの `demo:flowers` を旧版の DB に接続しない。

新しい実モデル画面では Ollama は 1 回だけ呼ぶ。Kiro は 1〜5 件の完了条件を設定し、編集と確認を繰り返す。1 Run 最大 10 回、Sandbox や送信前の確認も含めて全体で 240 秒まで。明確な全文英訳の依頼では、未翻訳の行や文書構造の変化も調べる。検査失敗後の一般的な CI 再試行は未対応。

デモと通常の常駐接続では GitHub に書き込まない。新しい常駐版で公開リポジトリ 1 件に `--allow-draft-pr` を指定したときだけ、対象の Run に「GitHub に提出…」が表示される。差分と提出先を確認して明示的に作成を指示すると、本人の公開ブランチと Draft PR を作る。GitHub Actions の実行で料金が発生する可能性がある。「Iris で承認」は確認記録だけを保存し、その Run は提出できなくなる。[提出手順と結果の確認](../resident/#github-に-draft-pr-を提出する場合)を参照。

以下は固定課題の手順。初回の起動で 1 件を自動実行する。ローカルの Git、PostgreSQL と隔離 CI を使う。Codex ACP、Kiro CLI、Kiro Crew の選択は保存するが、固定課題では全経路に同じ固定の修正案を返す。モデルのクレジットと GitHub の資格情報は不要。

## 起動

ルートで Linux 版 Node.js 24.11.1、Git、Docker と `/var/run/docker.sock` を用意する。初回は npm 依存と、ダイジェスト指定のイメージを取得する。

```sh
npm ci --ignore-scripts
docker pull postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
docker pull docker.io/library/node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7
npm run demo:web
```

[127.0.0.1:4317](http://127.0.0.1:4317) を開く。Vite の開発サーバーは起動しない。フォント、アイコン、スクリプトは同じサーバーから配信する。終了は Ctrl+C。通常終了時に各一時 Git と DB を破棄する。Docker デーモン停止や強制終了後の自動回収は未対応。

## 画面と操作

上部の言語メニューで日本語と English を切り替える。初回はブラウザの優先言語に従い、どちらもなければ日本語を使う。選択した言語は同じブラウザのほかのタブにも反映する。言語を切り替えても、入力中の文章、本人の依頼文、コード、承認対象の SHA と CI ID は変わらない。右上の太陽・月のボタンでライトとダークを切り替えられる。言語とテーマだけをブラウザに保存する。

- 左のタスク一覧は折りたたみ可能。Ctrl+K または ⌘K でタイトル検索に移る。
- 中央には選択中の実行の依頼と作業履歴が並ぶ。作業を選ぶと右側に対応する差分またはテスト結果が開く。追加指示は Ctrl+Enter または ⌘Enter でも送信できる。
- 右側では差分、CI、実行履歴を切り替えられる。差分を広く読みたい場合は右上の拡大を選ぶ。狭い画面では会話の下にレビューを置く。

画面設計は [Impeccable](https://github.com/pbakaus/impeccable) の操作画面と多言語対応の指針、[frontend-design](https://github.com/anthropics/skills/tree/main/skills/frontend-design) の階層とタイポグラフィの考え方を参照した。作業と確認を行き来する構成は [OpenHands](https://docs.openhands.dev/openhands/usage/agent-canvas/overview)、[Devin](https://docs.devin.ai/work-with-devin/devin-session-tools)、[Kiro Crew](https://kiro.dev/crew/) を参考にした。

## 試せること

1. 「変更内容」で内部 Git の差分を確認し、コピーまたはダウンロードする。「チェック」には修正前後の成功件数と各 CI の ID が出る。
2. 「追加指示」にメモを入力し、ハーネスと「再修正あり」を選んで再実行する。元のベース SHA から始まり、最初に誤った修正を入れて CI を失敗させ、次の修正で成功する。「実行履歴」で同じ Task の Run を切り替えられる。
3. 「新しいタスク」から別の Task を作成できる。実行中に「停止」を押すと処理を中断し、回収を待つ。同時実行は 1 件、1 セッションの合計は最大 20 件。
4. 最新の成功 Run で「Draft PR を確認」を押す。ベース SHA、修正 SHA、CI 実行 ID の全桁を確認し、表示言語で下書きをコピーできる。「ローカルで承認」では確認した SHA と CI ID を再照合する。承認は検証専用で、リモートの変更や PR の作成は行わない。

## 実行境界

[ローカル専用のサーバー](../../poc/web/server.ts) はループバックに限定し、Host と変更操作時の Origin を照合する。API には起動ごとの HttpOnly Cookie が必要。端末のローカルユーザーは誰でもセッションを開始できる。共有サーバーへの公開、ポート転送、秘密値の入力は避ける。

[セッション](../../poc/web/session.ts) は固定の所有者とリポジトリを使う。入力した指示は DB に保存し、最初の指示の冒頭をタイトルに使う。任意のコード、コマンド、接続先、トークンは受け付けない。試行ごとに検証用 ID を割り当て、[固定のプログラムをホストから分離して採点](../../poc/ci/isolated.md)する。Kubernetes Agent Sandbox と Gitea Actions は[別の通し試験](../../poc/e2e/)で検証する。

## ブラウザ試験

Draft PR の画面だけを試すには Chromium を用意して `npm run test:publication` を実行する。ビルド済みの画面と模擬 API を Playwright 内で返し、日英の確認、取消、提出結果の表示と再送防止を調べる。常駐版や実 GitHub には接続しない。

Playwright に対応した Chromium を初回に用意する。サーバーを停止した状態で実行する。専用の一時 DB とローカルサーバーを起動し、日英の切り替え、入力と承認対象の保持、タスク検索、狭い画面での操作、ブラウザの外部リクエストやコンソールエラーがないことを確認する。

```sh
npx playwright install chromium --only-shell
npm run test:web
```
