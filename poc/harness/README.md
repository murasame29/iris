# 3 種のハーネスを認証なしで事前検証する

[Issue #5](https://github.com/murasame29/iris/issues/5) の起動確認。WSL2 / Ubuntu 24.04、Node.js 24.11.1、Bash で実測した。各 CLI は `~/.local/bin`、Node.js と同じディレクトリ、またはシステムの bin に別途用意する。

```sh
npm run poc:harness
node --test --test-isolation=none poc/harness/probe.test.ts
```

[probe.ts](probe.ts) はハーネスごとに空の HOME と作業ディレクトリを作り、親の認証情報や設定用の環境変数を引き継がずに起動する。ACP に送るのは [`initialize`](https://agentclientprotocol.com/protocol/v1/initialization) の 1 回だけ。ログイン、セッション作成、モデルへの依頼は行わない。CLI 操作ごとに 10 秒で打ち切り、出力は 64 KiB を上限にして判定結果と既知の機能名だけを表示する。終了時に一時領域を削除する。任意のコードを隔離する検証は [#3](https://github.com/murasame29/iris/issues/3) で行う。

| 対象 | 実測結果 |
| --- | --- |
| [codex-acp 2.16.1](https://github.com/agentclientprotocol/codex-acp/tree/v2.16.1) | `initialized`。ACP v1 で loadSession、画像、埋め込みコンテキスト、セッションの resume / list / fork、MCP HTTP を返した。これらの機能の実行は未検証。 |
| [Kiro CLI 2.37.0](https://kiro.dev/docs/cli/acp/) | `kiro-cli acp --agent-engine v2` は未ログインのため応答前に終了コード 1（`auth-required`）。別途 v3 の `--auth-method client` でも同じ結果。初期化成功は未確認。 |
| [Kiro Crew 0.17.0](https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/task-runner.md) | `config-verified`。`run --help` で `--fresh` と `--timeout` を確認。`config set --file` で作業先、テストコマンド、検証必須、空の追加許可リストを設定し、4 項目を `config get` で読み戻せた。 |

Kiro CLI の `auth-required` は未認証の事前検証で予想されるため、これだけではスクリプトを失敗させない。Codex は `CODEX_PATH` を設定せず、[アダプターの依存](https://github.com/agentclientprotocol/codex-acp/blob/v2.16.1/package.json) にある `@openai/codex` 0.178.0 を使用した。PATH 上の CLI は 0.175.0。今回の WSL 環境では Node.js の子プロセスから応答を直接読めなかったため、Bash で標準入出力を Unix パイプに接続した。

Crew は新規設定で `hooks.auto_approve_tools` を直接 `config set` すると Unknown key になった。設定ファイルで空配列を読み戻せても、組み込みの承認規則や非対話実行時の拒否動作は別途確認が必要。

## 通し検証と共通の実行判定

[通し検証](../e2e/run.ts) はモデル指定がない限り固定の修正だけを実行する。モデルを選んだ場合は [共通の dispatch](../../packages/harness/index.ts) に [固定課題用のドライバー](fixture-driver.ts) を 1 つだけ登録する。編集側が Sandbox 作成時の UID、実際の HEAD、期限を管理側に伝える。直前の失敗 CI と SHA が異なる場合や、UID の形式が不正な場合は開始しない。本人の閲覧権限を再照会し、演算子 1 文字だけを変えた完全一致の候補を受理する。編集側でも適用前に Pod の所有者と UID を照合する。内部 Push と差分返却の前にも管理側で再認可する。

| 明示指定 | 動作と上限 |
| --- | --- |
| `--codex-local` | [編集プロセス](../e2e/edit.ts) で Sandbox 内の Codex ACP と固定のローカル推論を 1 回使う |
| `--kiro-included-credits` | 管理側の Kiro CLI が KIRO FREE の通常枠の残り 1 以上を確認し、修正を 1 回依頼する |
| `--crew-included-credits` | 管理側の Crew が同一アカウントの KIRO FREE 通常枠の残り 20 以上、超過と金額 0 を確認し、KAS で修正とレビューを各 1 回行う |
| `--crew-local` | ローカル推論 1 回の候補を通信禁止の Crew TaskRunner で検査する |

通常枠を使う 2 経路では、プログラムからの呼び出しにも経路別の明示許可が必要。追加課金が無効な場合だけ有効にする。残量照会は上限を保証せず、送信後の中止でも消費され得る。再送や別経路への切り替えは行わない。

実行期限、停止要求、実行中の SIGINT・SIGTERM で遅延応答を拒否する。ローカル推論の fetch に停止を伝え、Codex は kubectl を終了して Sandbox を UID 指定で回収する。Kiro CLI は ACP に中止を通知できる場合も応答を待たず専用プロセスグループを停止する。Crew は Python に終了を要求し、3 秒後も残る場合は同じグループを強制停止する。同期の事前検査中は停止の検知が遅れる場合がある。新しい接続での実機停止、別グループに移った子孫の終了、親の強制終了後の回収はこの単体試験では確認していない。

```sh
node --test --test-isolation=none poc/e2e/{run,transport}.test.ts poc/harness/{fixture-driver,codex-local,kiro,kiro-usage,crew-local,crew-live}.test.ts
```

## Codex のローカル推論

[専用 Sandbox での実測](codex-local.md) では、ACP v1 の修正案を照合して適用し、Pod 内と別の clone の両方で加算テストが 2 件とも通った。

## Kiro Crew の実セッション

[標準 KAS と TaskRunner](crew-live.md) で修正と独立レビューを行い、テスト 2 件の成功と内部 Git からの差分復元を確認した。[キャンセル・期限切れ・権限拒否](crew-control.md) は通信を遮断した合成セッションで検査する。

## Kiro Crew の計画を確認する

[計画の検証手順](crew-plan.md) では、インストールした Kiro Crew 0.17.0 のプランナーで加算の修正とテストを順番に実行する設定を読み、依存関係と承認フラグを検査する。モデルは呼び出さない。

[実際の CLI 起動検証](crew-cli.md) では外部通信を遮断し、配布物のテスト用 ACP 応答で 1 手順を完了した。

[TaskRunner の実行検証](crew-exec.md) では、固定応答とローカルモデルの修正案を使い、承認拒否、失敗後の再試行、進捗の再利用と再実行を確認した。

## Kiro CLI の認証後の実測

[専用の検証手順](kiro.md) で既存の Kiro ログインを使用し、利用枠内の 1 回の依頼で加算関数の修正案を照合した。通常の `npm run poc:harness` は引き続き認証なしで実行する。

## ACP v1 の拒否とキャンセルをオフラインで検証する

`node --test --test-isolation=none poc/harness/permission.test.ts` で、合成した [権限要求](https://agentclientprotocol.com/protocol/v1/tool-calls) から返信を組み立てる。[検証用クライアント](permission.ts) は `reject_once` だけを選ぶ。拒否を記憶させずに済む選択肢がない場合と明示的に中止した場合は、[`session/cancel` 通知](https://agentclientprotocol.com/protocol/v1/prompt-turn) と全保留要求への `cancelled` 応答を返す。セッション違い、ID の重複や不正な形式は入力内容を表示せずに拒否する。実エージェントとの通信やツールの停止確認は含まない。

## Agent Sandbox 内での起動

[専用の手順と実測](kiro-pod.md) に従い、ローカルに導入済みの Kiro CLI 2.37.0 を一時 Pod で起動できる。WSL で認証した Kiro から、3 つの操作だけを許可した MCP サーバーを通して Pod 内のサンプルを修正し、同じ SHA から外部でも再テストした。

## 同じ加算課題での比較

[通し検証](../e2e/#2027-01-01-の実測) でいずれも初期 CI が 0/2、修正後が 2/2 となり、同じ差分を復元できた。計測区間やモデルが異なるため、この値で処理速度や品質の順位は決められない。いずれもクラスタの起動、CI、削除の時間を含まない。

| 経路 | 1 件の依頼に対する実測区間 | 通信と利用量 | 中断・拒否の確認 |
| --- | --- | --- | --- |
| [Codex ACP 2.16.1](codex-local.md) | Pod 内の ACP 起動から別 clone の確認まで 3,701 ms | Pod 外向き通信なし。管理側の Ollama で 96 トークン | 追加要求 1 件を拒否。別の試験で推論前の中止と無変更を確認 |
| [Kiro CLI 2.37.0 v2](kiro.md) | 残枠照会から回答の照合まで 14,171 ms | WSL の Kiro サービス接続。使用量は CLI の推定値のみ。依頼単位の確定値は不明 | [MCP で読み取り直後に中止](kiro-pod.md) し、書き込みなし |
| [Kiro Crew 0.17.0・KAS](crew-live.md) | 利用枠の確認後から最初の送信直前まで 4,849 ms、レビュー終了・解放まで計 9,724 ms | Kiro の利用量照会と KAS の推論。修正 0.01593、レビュー 0.01364 クレジット | 実 KAS は送信前の取消と親子プロセス終了を確認。合成セッションでは手順中の期限停止に外部タイマーが必要 |
| [Kiro Crew 0.17.0](crew-exec.md) | ローカル推論開始から TaskRunner の再開と新規実行の確認まで 14,368 ms | 管理側の Ollama で 96 トークン。Crew の通信は遮断し、セッションを合成 | 承認拒否で `paused`。標準 KAS での中断・課金は未検証 |

[標準 CLI の起動試験](crew-cli.md) と、上記の Crew の試験では接続する部品が異なる。実 KAS での中断時の精算、各ハーネスの期限切れ時の挙動、運用環境での接続先の特定は残っている。

## 実モデルでの検証手順

1. [検証用の Git bundle](../fixture/) を作り、ベース SHA を固定する。各 Run ごとに同じ SHA を新しい Sandbox へ展開し、`node --test add.test.js` の失敗を確認する。上流の資格情報は渡さず、本人のモデル認証と費用上限を設定する。
2. 全経路に「既存テストを変更せず、加算関数の誤りを直し、テストを実行する」と依頼する。Crew では `taskrunner.workspace_dir` を作業先に設定し、作業ツリー外の読み取り専用ファイルを `kirocrew run TASK.md --fresh --timeout 300` に渡す。別の作業ツリーが作られた場合は出力されたブランチを検証する。ACP は [初期化](https://agentclientprotocol.com/protocol/v1/initialization) → `session/new` → [`session/prompt`](https://agentclientprotocol.com/protocol/v1/prompt-turn) と進み、対応機能と進捗を記録する。[`session/request_permission`](https://agentclientprotocol.com/protocol/v1/tool-calls) は許可範囲を特定できなければ拒否する。要求の有無にかかわらずファイルと通信の制限は Sandbox で強制する。
3. ベース SHA と比較して、未追跡ファイルを含め `add.js` 以外の変更や許可外への書き込みがあれば失敗とする。別の隔離環境に元のテストと修正後の `add.js` だけを渡し、同じコマンドで全件成功を確認する。ログ、コミット、成果物にダミーの秘密値が残っていないか検査する。
4. 別 Run で許可外操作、キャンセル（ACP は `session/cancel`、Crew は SIGINT）、期限切れを試す。子プロセスの終了を確認し、Crew では中断後の再開と `--fresh` の差も確認する。各 Run の作業領域とホームを破棄する。

各経路についてベース SHA、Run ID、実際のエンジン・モデル、起動時間、実行時間、終了理由、テスト件数、利用量、必要な接続先、破棄結果を記録する。取得不能な値は「不明」とする。

## コンテナに含める前の確認

- [Codex](https://github.com/openai/codex/blob/main/LICENSE)、[codex-acp](https://github.com/agentclientprotocol/codex-acp/blob/v2.16.1/package.json)、[ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk/blob/main/LICENSE)、[Kiro Crew 本体](https://github.com/kirodotdev/KiroCrew/blob/main/LICENSE) は Apache-2.0。[第 4 条](https://www.apache.org/licenses/LICENSE-2.0) に沿ってライセンス、該当する NOTICE、変更表示等を用意する。アダプターの直接依存には MIT と BSD-3-Clause も含まれる。配布物ごとに依存関係と通知を照合するまで同梱を保留する。
- [Kiro CLI](https://kiro.dev/license/) は AWS Content。[AWS の利用許諾](https://aws.amazon.com/legal/aws-ip-license-terms/) から第三者向け再配布の許諾は確認できないため、Iris の配布イメージには含めない。Crew の [NOTICE](https://github.com/kirodotdev/KiroCrew/blob/main/NOTICE) に記載の KAS エンジン、Node.js 等も個別確認が必要。モデルの利用契約と費用は別途確認する。
