# Kiro Crew 標準 KAS の実測

WSL2 の Kiro Crew 0.17.0、同梱 KAS 0.66.179（Node 22.23.4）、Python 3.12、テスト用 Node.js 24.11.1 を使用した。利用者がインストールして Crew にサインイン済みの環境でのみ動作する。実行ファイルや認証情報は配布物に含めない。

## 実行手順

```sh
crew_bin=$(dirname "$(readlink -f "$(command -v kirocrew)")")
# 利用量を問い合わせ、実際の送信直前で止める
env -i "$crew_bin/python" -IB poc/harness/crew-live.py --preflight "$(command -v node)"
# 本物のセッションを起動して、依頼を送らずにキャンセルする
env -i "$crew_bin/python" -IB poc/harness/crew-live.py --cancel-before-prompt "$(command -v node)"
# モデルの利用枠を消費する。kind、Docker、Gitea の準備も必要
npm run poc:e2e -- success --crew-included-credits
```

- [起動処理](crew-live.ts) は空の環境変数で [検証プログラム](crew-live.py) を起動する。ログインの参照先だけを Crew 本来の保管場所に指定し、設定・会話・作業先には一時ディレクトリを使う。GitHub トークンや API キーを引き継がない。Crew の認証コールバックはホスト側で完結し、編集用 Pod と Runner は認証情報を受け取らない。
- Crew ダッシュボードの利用量 API が同じアカウントの KIRO FREE を返し、通常枠の残りが 20 以上で、超過と追加料金がともに 0 の場合だけ進む。ボーナスや追加購入分を残量に含めない。計測値の確認と送信回数の制限であり、プロバイダーの課金上限や残枠の予約ではない。追加課金が無効なアカウントを使用する。
- [TaskRunner](https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/task-runner.md) の 1 手順と独立レビューを実行する。実際の SessionManager と KAS を使用し、追加セッション、再依頼、ツール、外部 MCP、モデルの切り替えを許可しない。インストール版固有の呼び出しを監視するため、版が異なる場合は中止する。事前確認は送信を拒否するだけでモデルの応答を生成しない。
- テキストで返った修正案が期待する 1 演算子の変更と一致してから、別ディレクトリで既知のテストを実行する。Git 連携のない標準レビューには修正案が含まれず、当初はレビューに失敗した。現在は修正前後の本文と実際のテスト結果をレビューに添付し、肯定の応答を必須にする。モデルには固定課題だけを送り、実リポジトリを操作させない。
- 期限は TaskRunner 75 秒、外側の Python 150 秒、呼び出し元 165 秒。終了時はセッションと一時領域を回収する。強制終了後は [Gitea の手順](../gitea/) に加え、該当プロセスの終了を確認してから、その実行の `/tmp/iris-kas-*` を片付ける。

## 2027-01-01 の結果

[通し検証の記録](../e2e/#2027-01-01-の実測) で実際の KAS が修正とレビューに成功した。起動から最初の依頼まで 4,849 ms、セッション終了までの合計 9,724 ms。いずれも利用枠の照会時間を除く。2 ターンの使用量は合計約 0.02956 クレジット。モデルの内部選択名は未取得。外部の固定テストと Gitea Actions の両方で 0/2 から 2/2 に改善し、Sandbox 削除後にも同じ差分を取得できた。

起動済みの KAS で別途、初回の送信を直前で保留して `TaskRunner.cancel` を実行した。4,921 ms で待機し、起動から 6,821 ms で `cancelled`。送信は 0 件で、手順のキャンセル、KAS プロセスの終了と Crew が追跡する子プロセスの終了を確認した。送信経路でも `session/prompt` を拒否する。

認証は Crew の実アカウントを使用した。GitHub の利用者はこの実行では模擬した。[非対話時の拒否とキャンセル](crew-control.md) は実 TaskRunner と合成セッションで検証し、実 KAS の強制停止時に精算・回収がどうなるかは未測定。
