# Codex ACP とローカルモデルで加算を直す

[Issue #5](https://github.com/murasame29/iris/issues/5) の検証。WSL2 の Ollama 0.33.3 で起動済みのローカルモデルだけを使う。OpenAI API キー、ChatGPT ログイン、Kiro の利用枠は不要。

```sh
npm run poc:codex-local
```

[Sandbox の前提](../sandbox/) に加え、Linux x86_64 版 [codex-acp 2.16.1](https://github.com/agentclientprotocol/codex-acp/tree/v2.16.1) とその依存の Codex 0.178.0 を WSL の `~/.local/lib/node_modules/@agentclientprotocol/codex-acp` に用意する。2 ファイルの版を [SHA-256](kiro-pod.ts) で固定して転送し、イメージに含めない。Ollama はホストの `127.0.0.1:11434` で [Responses API](https://docs.ollama.com/api/openai-compatibility) を提供し、`qwen2.5vl:3b` の[指定ダイジェスト](codex-local.ts) が必要。モデルの取得や別プロバイダーへの切り替えは行わない。

1. 使い捨て kind のノードで [CNI による外向き通信遮断](../network/) を適用する。Kiro と共通の Node.js 用 Pod で対照先に接続できないことを先に調べる。
2. [固定 bundle](../fixture/) を復元し、SHA と 2 件の失敗を照合する。[Pod 内のプロセス](codex-worker.mjs) が空の HOME で ACP v1 を初期化し、read-only で 1 件だけ依頼する。権限要求とツール実行は拒否する。
3. Pod 内のループバックで受けた依頼から、固定の問題文と加算のソースだけを標準入出力で管理側に渡す。管理側は完全一致を確認し、独自のリクエストを組み立てる。モデルに送るのはこの本文だけ。アダプターの指示文、ツール定義、HTTP ヘッダー、履歴、任意の URL は転送しない。
4. ストリームと最終応答と ACP の回答を照合する。変更は `a - b` を `a + b` にする 1 箇所に限定し、管理側が Pod に書き戻す。テスト・Git 設定などに変更がないことを確認し、Pod と新しい clone の両方でテストする。成功、失敗のどちらでも Sandbox とクラスタを削除する。

## WSL2 での実測

固定 SHA `9f0ca5e58f04ec765c0dba574806e34e365fafe5` で 0/2 成功から 2/2 成功へ。初期化から外部再検証まで 8,930 ms。依頼 1 件、Ollama の推論 1 件、計 96 トークン。追加の HTTP 要求 1 件は Pod 内で拒否。Pod、Sandbox、PVC と専用ノードの削除を確認した。

## 推論を始める前にキャンセルする

```sh
npm run poc:codex-local -- --cancel
```

ACP の `session/prompt` に対応するプロバイダー要求を Pod 内で保留し、`session/cancel` を送る。ホスト側に推論の窓口を開かず、元の要求に対する `stopReason: cancelled` が 10 秒以内に返ったことを確認する。子プロセスの終了だけでは合格にしない。未追跡ファイルと Git 管理情報を含むツリーの検査値を比較し、親側でも元のソースを読み直す。

実測では ACP 起動から検査終了まで 2,379 ms。プロンプト 1 件、推論 0 件。変更はなく、Sandbox と専用ノードの削除を確認した。

この結果はテキストで修正案を受け取る限定的な比較に使える。任意のコードや本番の認証情報は扱わない。Codex のツールによる自律編集、外部モデルの性能、推論中のキャンセルは未検証。
