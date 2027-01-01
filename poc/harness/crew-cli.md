# Kiro Crew の実 CLI をオフラインで検証する

WSL2、Kiro Crew 0.17.0 同梱の Python 3.12、Linux のユーザー名前空間と `libseccomp.so.2` を使用。

```sh
crew_bin=$(dirname "$(readlink -f "$(command -v kirocrew)")")
env -i "$crew_bin/python" -I -B poc/harness/crew-cli.py
```

[実行スクリプト](crew-cli.py) はインストール済みの `kirocrew` エントリーポイントを Python の `runpy` から起動する。実測では `run task.yaml --fresh --no-test --timeout 12` が、[固定の加算関数](../../fixtures/add/add.js) の誤った演算子を指摘する 1 手順を完了した。配布物の `testing.fake_acp_backend` が返す固定応答を実行記録と会話履歴の両方で確認し、進捗ファイルの作成とソースの不変も検査する。

- 空の一時 HOME に作業先・設定・ログをまとめ、Crew の読み込み前に seccomp で子プロセスを含めて `socket` と `connect` を拒否する。
- 配布物の `docs/scripted-test-model.md` に記載されたテスト用エンジンを使う。この環境では同梱の実 KAS が優先されるため、生成と実行に共通のテスト専用 `KIROCREW_KAS_VERSION` を指定する。選択先と、OS 隔離ラッパー内の起動先が一時領域のテスト用エンジンに一致することを要求する。子プロセスはこの経路とパス解決・隔離機能確認用の固定ヘルパーだけを許可する。
- 実際の KAS やモデル、認証、Git 連携、ファイル修正、Node テストは対象外。実際のテスト失敗と再試行は[別の TaskRunner 検証](crew-exec.md)で扱う。

Crew 0.17.0 の [ACP バックエンド設定](https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/configuration.md#acp-backend) と同梱の `acp/kas_route.py` では、既定の KAS は Crew 専用のサインインを使用する。以前の設定値 `kiro` を指定しても KAS が選ばれる。Kiro CLI の残枠だけでは Crew の利用枠を確認できないため、実際の KAS に依頼する前にそのアカウントと利用上限を別途確認する。
