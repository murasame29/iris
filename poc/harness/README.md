# 3 種のハーネスの比較準備

[Issue #5](https://github.com/murasame29/iris/issues/5) の事前調査。WSL2 / Ubuntu 24.04 でバージョンとヘルプを確認した。[#3](https://github.com/murasame29/iris/issues/3) の隔離確認後に実モデルで比較する。認証、ACP の疎通、タスクの実行は未検証。

| WSL で確認した版 | Sandbox 内で試す経路 | 確認点 |
| --- | --- | --- |
| codex-acp 2.16.1、Codex CLI 0.175.0 | [`codex-acp`](https://github.com/agentclientprotocol/codex-acp/tree/v2.16.1) を stdio で起動 | アダプターの [npm 依存](https://github.com/agentclientprotocol/codex-acp/blob/v2.16.1/package.json) はローカルで `@openai/codex` 0.178.0。PATH 上の CLI と版が違う。初回は `CODEX_PATH` を指定せず、実際の子プロセスの版を記録する。 |
| Kiro CLI 2.37.0 | [`kiro-cli acp --agent-engine v2`](https://kiro.dev/docs/cli/acp/) | この版の既定エンジンを明示する。`--trust-all-tools` は使わず、初期化応答と拒否時の終了理由を記録する。 |
| Kiro Crew 0.17.0 | [`kirocrew run TASK.md --fresh --timeout 300`](https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/task-runner.md) | Run 専用のホームで `taskrunner.workspace_dir` をリポジトリのルートに設定。別の作業ツリーで実行される場合は、出力されたブランチを検証する。非対話時は `hooks.auto_approve_tools` を最小限に絞り、許可外の要求が拒否されることを確認する。 |

`codex-acp --help` はヘルプを表示せず、起動した app-server が終了コード 1 を返した。原因は未特定。版の確認には `codex-acp --version` を使う。Crew の参照先は開発版のため、手元の版で許可リストと作業ツリーの挙動を再確認する。

## 検証手順

1. [fixtures/add](../../fixtures/add/) の 3 ファイルだけを含むテスト用リポジトリを作り、ベース SHA を固定する。各 Run ごとに同じ SHA を新しい Sandbox へ展開し、`node --test add.test.js` の失敗を確認する。上流の資格情報は渡さず、本人のモデル認証と費用上限を設定する。
2. 全経路に「既存テストを変更せず、加算関数の誤りを直し、テストを実行する」と依頼する。Crew の `TASK.md` は作業ツリー外に読み取り専用で置く。ACP は [初期化](https://agentclientprotocol.com/protocol/v1/initialization) → `session/new` → [`session/prompt`](https://agentclientprotocol.com/protocol/v1/prompt-turn) と進み、対応機能と進捗を記録する。[`session/request_permission`](https://agentclientprotocol.com/protocol/v1/tool-calls) は許可範囲を特定できなければ拒否する。要求の有無にかかわらずファイルと通信の制限は Sandbox で強制する。
3. ベース SHA と比較して、未追跡ファイルを含め `add.js` 以外の変更や許可外への書き込みがあれば失敗とする。別の隔離環境に元のテストと修正後の `add.js` だけを渡し、同じコマンドで全件成功を確認する。ログ、コミット、成果物にダミーの秘密値が残っていないか検査する。
4. 別 Run で許可外操作、キャンセル（ACP は `session/cancel`、Crew は SIGINT）、期限切れを試す。子プロセスの終了を確認し、Crew では中断後の再開と `--fresh` の差も確認する。各 Run の作業領域とホームを破棄する。

各経路についてベース SHA、Run ID、実際のエンジン・モデル、起動時間、実行時間、終了理由、テスト件数、利用量、必要な接続先、破棄結果を記録する。取得不能な値は「不明」とする。

## コンテナに含める前の確認

- [Codex](https://github.com/openai/codex/blob/main/LICENSE)、[codex-acp](https://github.com/agentclientprotocol/codex-acp/blob/v2.16.1/package.json)、[ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk/blob/main/LICENSE)、[Kiro Crew 本体](https://github.com/kirodotdev/KiroCrew/blob/main/LICENSE) は Apache-2.0。[第 4 条](https://www.apache.org/licenses/LICENSE-2.0) に沿ってライセンス、該当する NOTICE、変更表示等を用意する。アダプターの直接依存には MIT と BSD-3-Clause も含まれる。配布物ごとに依存関係と通知を照合するまで同梱を保留する。
- [Kiro CLI](https://kiro.dev/license/) は AWS Content。[AWS の利用許諾](https://aws.amazon.com/legal/aws-ip-license-terms/) から第三者向け再配布の許諾は確認できないため、Iris の配布イメージには含めない。Crew の [NOTICE](https://github.com/kirodotdev/KiroCrew/blob/main/NOTICE) に記載の KAS エンジン、Node.js 等も個別確認が必要。モデルの利用契約と費用は別途確認する。
