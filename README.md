# Iris

Kubernetes 上で動くセルフホスト型の開発エージェント基盤。依頼ごとに Codex、Kiro CLI、Kiro Crew を選び、クラスタ内の Git と CI で修正を繰り返す。依頼者が確認した変更だけを、本人の権限で GitHub に提出することを目指す。

現在は [M0 技術検証](https://github.com/murasame29/iris/issues/1)。Kiro CLI、ローカル推論の Codex ACP、テスト用セッションを使う Kiro Crew で、加算の修正から Gitea Actions の再テストと差分復元まで確認した。Web UI と常駐サービスは未実装。

## 最初の動作確認

WSL2 の Ubuntu 24.04.4、Node.js 24.11.1、npm 11.6.2、Git 2.43.0 で確認した。オフラインテストには Bash、jq、flock も必要。Node.js は Linux 版を使用する。nvm を使う場合はルートで `nvm use` を実行する。

```sh
npm ci --ignore-scripts
npm run check
npm run poc:fixture
npm run poc:identity
npm run poc:ci
```

依存の取得後は上記の検証をオフラインで実行できる。[検証用リポジトリ](poc/fixture/) は毎回同じ SHA から開始する。本人権限の検証はダミーの A と B を使用する。内部 Git の検証では [加算関数](fixtures/add/add.js) の意図的な誤りで 2 件失敗し、修正後に 2 件成功する。検証ごとに一時リポジトリを作成し、終了時に削除する。

[GitHub CLI を使う通し検証](poc/identity/#github-cli-で固定ファイルを読み取る) は、検証用組織のオーナーとしてログインした WSL で `npm run poc:github:cli -- OWNER/REPO` を実行する。対象は固定の非公開サンプルだけで、GitHub への書き込みやモデル呼び出しは行わない。

[GitHub App の設定確認](poc/identity/#組織のオーナー-1-人で確認する) は、オーナー 1 人で `npm run poc:github:check -- OWNER/REPO APP_SLUG` を実行する。続けて `npm run poc:github:owner -- OWNER/REPO APP_SLUG` を実行すると、本人認可後に非公開のサンプルを読み、ローカル CI を通して差分を復元する。2 人での失効検証は別途行う。

## 検証の進み具合

| Issue | 確認できた範囲 | 残っている確認 |
| --- | --- | --- |
| [#2 本人権限](poc/identity/) | 組織オーナーの GitHub CLI で非公開サンプルを取得。失効を模擬し、[SSE 接続の終了と再接続の拒否](poc/identity/#接続中のログ配信を止める)、差分破棄を確認。[ブラウザ認可から失効測定までの手順](poc/identity/#ブラウザで認可して一度に測る) をオフラインで試験 | 検証専用の GitHub App と 2 人の本人認可で失効の反映時間を測る |
| [#3 Agent Sandbox](poc/sandbox/) | [起動前の通信制御](poc/network/)、2 Run の分離と回収、Controller の権限と Pod 定義の制限。[gVisor の実機試験](poc/sandbox/#gvisor-の検証) ではループバックだけを許可 | サポート対象のランタイムと運用環境の CNI で検証 |
| [#4 内部 Git・CI](poc/ci/) | [Gitea Actions](poc/gitea/) の失敗・成功・スキップ、ジョブ権限、成果物の権限剥奪と削除を確認。署名付き URL は削除まで再利用できた | [互換性比較](poc/gitea/compatibility.md) の GitHub 側の実測、期限切れと物理削除 |
| [#5 ハーネス](poc/harness/) | [Pod 内の Codex ACP](poc/harness/codex-local.md)、[Kiro CLI の実モデルと MCP](poc/harness/kiro-pod.md)、[Kiro Crew の再試行と再開](poc/harness/crew-exec.md) | Crew 標準の実モデル接続、許可外操作と期限切れの比較 |
| [#6 通し検証](poc/e2e/) | Kiro CLI、Codex ACP、Crew の TaskRunner と固定処理で修正・再テスト・差分復元に成功。Crew のセッションは合成。途中停止・上限停止と内部 push 直前の失効も確認 | GitHub App の実認証、Crew 標準のセッションで再現 |
| [#7 設計判断](docs/adr/0001-m0.md) | 構成案と再検討条件を記録 | #2〜#6 の結果に基づく採否と M1 着手の判断 |

[通し検証](poc/e2e/) は `npm run poc:e2e` で実行できる。途中停止は `npm run poc:e2e -- cancel`、再修正上限は `npm run poc:e2e -- exhaust` で検証する。権限剥奪は `npm run poc:e2e -- revoke` で模擬できる。

これらのコマンドと `npm run poc:sandbox`、`npm run poc:gitea` は Docker、flock、kind v0.33.0、kubectl、curl、ネットワーク接続を使う。WSL2（Linux x86_64）で指定版の kind がない場合は、公式バイナリを一時取得して SHA-256 を照合する。新規 kind ノード内に検証用の CNI 設定を追加する。同じ作業ツリーの検証は 1 件ずつ実行し、専用 kubeconfig で作った一時クラスタを終了時に削除する。追加の依存関係と強制終了時の手順は [Sandbox](poc/sandbox/#権限と片付け) と [Gitea](poc/gitea/) を参照。GitHub App への接続は [明示的な検証手順](poc/identity/) でのみ有効になる。

ローカル推論は起動済みの Ollama と指定版のモデルが必要。単独の Codex Sandbox は `npm run poc:codex-local`、内部 CI と接続する場合は `npm run poc:e2e -- success --codex-local` または `npm run poc:e2e -- success --crew-local` を使う。利用条件と検証範囲は [通し検証の手順](poc/e2e/#ローカルモデルで実行する) を参照。

[Kiro CLI を使う通し検証](poc/e2e/) は明示的に `--kiro-included-credits` を指定した場合のみモデルを呼ぶ。WSL 側で認証し、検証した修正案だけを Sandbox に渡す。Kiro Free のプラン内残量が不明または 1 クレジット未満なら停止する。依頼は 1 件まで。残量は推定値で、課金上限は CLI の外で確認する。

[Kiro 専用 Sandbox](poc/harness/kiro-pod.md) は `npm run poc:kiro-pod` で、未認証 CLI の起動と固定サンプルのテストを行う。`-- --kiro-included-credits` を加えると Kiro Free の残量を調べ、WSL 側の実モデルに Pod 内の読み取り・修正・再テストを依頼する。どちらも Pod の外向き通信を遮断する。

`npm run poc:harness` はインストール済みの CLI を一時 HOME で起動する。認証情報を渡さず、プロトコルの初期化と設定の読み戻しだけを行う。結果の見方は [ハーネスの事前検証](poc/harness/) を参照。

## 構成案

```mermaid
flowchart TB
    Web["Web UI · React + Vite"] --> API
    Chat["Slack / Discord / GitHub App"] --> SDK["Chat SDK"] --> API
    subgraph Control["管理側 · 本人確認と認可"]
        API["Hono API"] --> Task["Task / Run"]
        Task --> DB[("PostgreSQL")]
        Task --> Broker["本人の権限を再確認する窓口"]
        Task --> Controller["実行環境の管理"]
        Task --> Skills["Global / User / Repository Skills"]
    end
    Broker -->|"本人として取得"| GH["GitHub"]
    Broker -->|"検証済みのコピー"| Git["タスク専用の内部 Git"]
    Controller --> Run["Run ごとの Agent Sandbox"]
    Skills -->|"選択した版"| Run
    Run -->|"Codex / Kiro CLI / Kiro Crew"| Edit["作業差分"]
    Edit -->|"許可された変更だけを保存"| Git
    Git --> CI["Gitea Actions · 使い捨て Runner"]
    CI -->|"対象 SHA とテスト結果"| Task
    Task -->|"閲覧権限の再確認"| Review["依頼者が差分と CI を確認"]
    Review -->|"提出先・SHA を承認"| Broker
    Broker -->|"本人の権限を再確認して Push / Draft PR"| GH
```

GitHub の本人トークンを扱うのは管理側だけ。Agent と CI には別々の作業領域を払い出し、上流の認証情報を渡さない。M0 では GitHub への公開操作を実行しない。
