# Iris

Kubernetes 上で動くセルフホスト型の開発エージェント基盤。依頼ごとに Codex、Kiro CLI、Kiro Crew を選び、クラスタ内の Git と CI で修正を繰り返す。依頼者が確認した変更だけを、本人の権限で GitHub に提出することを目指す。

[M0 技術検証](https://github.com/murasame29/iris/issues/1) と後続の実装を並行している。Kiro CLI、ローカル推論の Codex ACP、標準 KAS を使う Kiro Crew で、加算の修正から Gitea Actions の再テストと差分復元まで確認した。[設計方針と実行の安全条件](docs/adr/0001-m0.md) を決定した。[ローカルの Web UI](apps/web/) で GitHub の公開ファイルを選び、実モデルによる編集、追加指示、差分の確認、ローカル承認を試せる。[flowers の常駐版](apps/resident/) は Web、API、Controller、PostgreSQL をクラスタで動かし、実ファイルの編集・検査を [Agent Sandbox](poc/flowers/) で行う。本人の認証、モデル接続、一時 Git、Sandbox 操作用の kubectl は管理端末に置く。このブランチでは、Kiro CLI の反復編集と、本人が別途承認する Draft PR 提出を実装した。どちらも flowers の新イメージと管理端末の更新が必要。

**M1 の Run は [Kubernetes Agent Sandbox](poc/sandbox/) で実行する。** Run ごとに Sandbox と一時領域を分離する。修正ループでは前の Sandbox を回収してから次の試行を開始する。必要な CRD、Controller、実行条件が揃わないときは開始せず、Job への自動切り替えは行わない。[採用理由と他の選択肢](docs/adr/0002-execution.md#実行基盤の比較) を参照。

## 依頼をどこまで満たしたか確認する

[公開ファイルの編集画面](poc/web/#モデルごとの動作)で Kiro CLI を選ぶと、依頼と対象ファイルから目標と 1〜5 件の完了条件を決める。編集後に元の依頼と各条件を照合し、満たしていない点を次の編集に渡す。最大 10 回のモデル呼び出しと、実行全体で 240 秒の上限がある。途中の案を承認や提出に使うことはできない。

たとえば「README.mdに対して全行英語にして」では、[全文英訳の検査](poc/harness/english.ts)で日本語の本文が残った行や、リンク先の変化、行の欠落を探す。検査で残った行を次の編集に指定し、内容の確認は別のモデル呼び出しで行う。合格後も人が差分を確認する。現在は 1 ファイルが対象で、Ollama は 1 回だけ編集する。リポジトリ横断の作業や実リポジトリの CI 失敗後の自動再修正には未対応。

## 実装済みの範囲

- [flowers の常駐版](apps/resident/) に `npm run connect:flowers -- --context admin@flowers murasame29/iris` で接続する。Kiro CLI を使うときは末尾に `--kiro-included-credits` を付ける。編集前の検査、編集、編集後の検査を別々の Sandbox で行う。再起動後は本人と対象に一致する成功履歴を読み取り専用で表示する。
- [GitHub と実モデルを使う Web UI](poc/web/) は `npm run demo:github -- murasame29/iris` で起動する。既定はローカル Ollama。Kiro CLI を選択肢に加える場合は末尾に `--kiro-included-credits` を付ける。公開ファイルの編集と追加指示、ネットワークを遮断した Docker での静的検査、差分の確認とローカル承認ができる。
- [モデル不要の固定課題](apps/web/) は `npm run demo:web` で起動する。使い捨て PostgreSQL と通信を遮断した Docker で固定課題を実行し、[内部 Git の差分](packages/internal-git/workspace.md)、CI の結果と修正履歴を確認できる。モデルには接続しない。
- [共通実行インターフェース](packages/harness/) で Codex ACP、Kiro CLI、Kiro Crew、Ollama を選択し、期限とキャンセルを扱う。通常枠の利用を明示的に許可していない有料経路は開始しない。
- [単一ユーザー向け API](apps/api/) で Task と Run の作成・参照、停止、SSE での状態配信、成功した修正の差分と CI の取得を行う。本人確認とリポジトリ権限の照会は呼び出し側から渡す。
- [PostgreSQL](packages/tasks/) に試行の取得と結果を記録し、[Controller](apps/controller/) が実行中の権限・停止と UID による回収を扱う。同じ試行を複数のワーカーに渡しても開始できるのは 1 件だけ。
- [既存クラスタでの通し試験](poc/e2e/#api-から-agent-sandbox-まで) は固定の通信試験を実行する。本人認証と失効を模擬し、外部に API を公開しない。実リポジトリやモデルへの接続は含まない。
- [Draft PR の提出判定](packages/internal-git/) は本人の承認内容と最新の提出先・修正 SHA・CI・書き込み権限を照合する。承認は PostgreSQL で一度だけ消費する。[新規ブランチの発行と Draft PR 作成](packages/internal-git/submission.md) は管理側の実装を一時 Git と模擬 GitHub API で検証した。「Iris で承認」は記録だけを保存する。GitHub への提出には常駐版の起動時に `--allow-draft-pr` を指定し、別の確認画面で提出先と SHA を承認する必要がある。実 GitHub への提出は未検証。

## 最初の動作確認

WSL2 の Ubuntu 24.04.4、Node.js 24.11.1、npm 11.6.2、Git 2.43.0 で確認した。オフラインテストには Bash、jq、flock、Python 3.10 以上、ループバック接続も必要。Node.js は Linux 版を使用する。nvm を使う場合はルートで `nvm use` を実行する。

```sh
npm ci --ignore-scripts
npm run check
npm run poc:fixture
npm run poc:identity
npm run poc:ci
```

依存の取得後は上記の検証をオフラインで実行できる。[検証用リポジトリ](poc/fixture/) は毎回同じ SHA から開始する。本人権限の検証はダミーの A と B を使用する。内部 Git の検証では [加算関数](fixtures/add/add.js) の意図的な誤りで 2 件失敗し、修正後に 2 件成功する。検証ごとに一時リポジトリを作成し、終了時に削除する。

[GitHub App の Web 認可](poc/identity/#github-app-の-web-認可で失効を測る) は `npm run poc:github:web -- OWNER/REPO APP_SLUG A_LOGIN` で読み取り専用メンバー 1 人の検証を行う。末尾に `B_LOGIN` を指定すると、別人による取得とタスク操作の拒否も試験する。権限変更は専用の非公開リポジトリだけで行う。

[GitHub CLI を使う通し検証](poc/identity/#github-cli-で固定ファイルを読み取る) は、検証用組織のオーナーとしてログインした WSL で `npm run poc:github:cli -- OWNER/REPO` を実行する。対象は固定の非公開サンプルだけで、GitHub への書き込みやモデル呼び出しは行わない。

[GitHub App の設定確認](poc/identity/#組織のオーナー-1-人で確認する) は、オーナー 1 人で `npm run poc:github:check -- OWNER/REPO APP_SLUG` を実行する。続けて `npm run poc:github:owner -- OWNER/REPO APP_SLUG` を実行すると、Device Flow による本人認可後に非公開のサンプルを読み、ローカル CI を通して差分を復元する。2 人での失効検証は別途行う。

`npm run check` は型検査とローカル試験を実行する。実 DB 試験だけは接続先未指定でスキップする。使い捨ての実 DB で試すには [PostgreSQL の試験手順](packages/tasks/#試験) に従って `npm run test:postgres` を実行する。既存の Kubernetes クラスタを使う試験には明示的なコンテキストが必要。

## 検証の進み具合

| Issue | 確認できた範囲 | 残っている確認 |
| --- | --- | --- |
| [#2 本人権限](poc/identity/) | 一般メンバーの App 認可で取得。[Read 解除後約 680 ms で配信停止](poc/identity/#一般メンバーの実測)。[組織から外れた本人の閲覧拒否](poc/identity/#組織から外れた本人の閲覧拒否) と [待機中の SSE 接続終了](poc/identity/#接続中のログ配信を止める)・再接続拒否を確認 | 別人 B の実測は M4 で複数ユーザーを有効にする前に実施 |
| [#3 Agent Sandbox](poc/sandbox/) | [起動前の通信制御](poc/network/)、2 Run の分離と回収、Controller の権限と Pod 定義の制限。[gVisor の実機試験](poc/sandbox/#gvisor-の検証) ではループバックだけを許可。[運用候補の Cilium](poc/network/#運用候補の-cilium-での検証) と [Job の回収](poc/network/#job-の終了と回収) を 3 台で実測 | ユーザー名前空間は上限 0 で起動失敗。[運用先の Agent Sandbox 6 件で初回通信と回収を確認](poc/network/#agent-sandbox-と-cilium-の実測)。テンプレート制限が残る。[追加ランタイム](poc/sandbox/#ランタイムの選択) は任意 |
| [#4 内部 Git・CI](poc/ci/) | [Gitea Actions](poc/gitea/) の失敗・成功・スキップ、ジョブ権限、成果物の権限剥奪と削除を確認。署名付き URL は削除まで再利用できた。[分離したローカル CI](poc/ci/isolated.md) で偽の成功ログを拒否 | [互換性比較](poc/gitea/compatibility.md) の GitHub 側の実測、Runner からテスト実行の分離、期限切れと物理削除 |
| [#5 ハーネス](poc/harness/) | [Codex ACP](poc/harness/codex-local.md)、[Kiro CLI と MCP](poc/harness/kiro-pod.md)、[Kiro Crew の標準 KAS とレビュー](poc/harness/crew-live.md) を実測 | 任意の課題に対する権限・終了制御、配布条件の確認 |
| [#6 通し検証](poc/e2e/) | 3 種のハーネスで修正・再テスト・差分復元に成功。途中停止、上限停止、内部 push 直前の失効に加え、[PostgreSQL の競合・再接続](packages/tasks/#試験) も検査 | Webhook の実配信、管理プロセスの障害後に残った実行環境の照合と回収 |
| [#7 設計判断](docs/adr/0001-m0.md) | [実行環境の比較と隔離条件](docs/adr/0002-execution.md)、M1 以降の構成を決定 | 実リポジトリの実行前に隔離条件を検証 |

[通し検証](poc/e2e/) は `npm run poc:e2e` で実行できる。途中停止は `npm run poc:e2e -- cancel`、再修正上限は `npm run poc:e2e -- exhaust` で検証する。権限剥奪は `npm run poc:e2e -- revoke` で模擬できる。

これらのコマンドと `npm run poc:sandbox`、`npm run poc:gitea` は Docker、flock、kind v0.33.0、kubectl、curl、ネットワーク接続を使う。WSL2（Linux x86_64）で指定版の kind がない場合は、公式バイナリを一時取得して SHA-256 を照合する。新規 kind ノード内に検証用の CNI 設定を追加する。同じ作業ツリーの検証は 1 件ずつ実行し、専用 kubeconfig で作った一時クラスタを終了時に削除する。追加の依存関係と強制終了時の手順は [Sandbox](poc/sandbox/#権限と片付け) と [Gitea](poc/gitea/) を参照。GitHub App への接続は [明示的な検証手順](poc/identity/) でのみ有効になる。

ローカル推論は起動済みの Ollama と指定版のモデルが必要。単独の Codex Sandbox は `npm run poc:codex-local`、内部 CI と接続する場合は `npm run poc:e2e -- success --codex-local` または `npm run poc:e2e -- success --crew-local` を使う。利用条件と検証範囲は [通し検証の手順](poc/e2e/#ローカルモデルで実行する) を参照。

[Kiro Crew の通し検証](poc/harness/crew-live.md) は `npm run poc:e2e -- success --crew-included-credits` で実行する。通常枠に 20 クレジット以上の残りがある Kiro Free に限定し、修正とレビューを各 1 回まで行う。

[Kiro CLI を使う通し検証](poc/e2e/) は明示的に `--kiro-included-credits` を指定した場合のみモデルを呼ぶ。WSL 側で認証し、検証した修正案だけを Sandbox に渡す。Kiro Free のプラン内残量が不明または 1 クレジット未満なら停止する。依頼は 1 件まで。残量は推定値で、課金上限は CLI の外で確認する。

[Kiro 専用 Sandbox](poc/harness/kiro-pod.md) は `npm run poc:kiro-pod` で、未認証 CLI の起動と固定サンプルのテストを行う。`-- --kiro-included-credits` を加えると Kiro Free の残量を調べ、WSL 側の実モデルに Pod 内の読み取り・修正・再テストを依頼する。どちらも Pod の外向き通信を遮断する。

`npm run poc:harness` はインストール済みの CLI を一時 HOME で起動する。認証情報を渡さず、プロトコルの初期化と設定の読み戻しだけを行う。結果の見方は [ハーネスの事前検証](poc/harness/) を参照。

## 終了と片付け

通常のコマンドは検証後に終了し、作成した一時クラスタと作業領域を回収する。中止時は実行した端末で Ctrl+C を押す。強制終了後は [Sandbox](poc/sandbox/#権限と片付け) と [Gitea](poc/gitea/) の手順で該当クラスタだけを確認・削除する。Docker のイメージキャッシュは残る。GitHub 側の組織・App・テスト用リポジトリは自動で削除しない。一時権限と不要な認可は [本人確認の手順](poc/identity/) に従って回収する。

## 構成案

[設計判断](docs/adr/0001-m0.md) で決めた責務と資格情報の境界を示す。M0 は個別の検証用プロセスを使う。上流への公開は M3 以降に、提出先と SHA を明示して承認した場合だけ行う。

```mermaid
flowchart TB
    Web["Web UI · React + Vite"] --> API
    Chat["Slack / Discord / GitHub App"] --> SDK["Chat SDK"] --> API
    subgraph Control["管理側"]
        API["Hono API"] --> Task["Task / Run"]
        Task --> DB[("PostgreSQL · 状態、イベント、監査")]
        Task --> Auth["本人・所有者・権限の照合"]
        Task --> Profile["管理側で実行条件を確認 · RuntimeClass は任意"]
        Profile --> Controller["Agent Sandbox Controller · 制限した ServiceAccount"]
        Task --> Adapter["ハーネス接続 · モデルの認証"]
        Task --> Skills["固定した版の Skills"]
        Check["差分検査と内部保存"] -->|"保存直前の再認可"| Auth
        Auth -->|"開示の許可"| Review["本人が差分と CI を確認"]
        Review -->|"提出先・ベース SHA・修正 SHA を承認"| Publish["公開直前に本人権限と承認を照合"]
    end
    GH["GitHub · 上流"]
    Auth -->|"GitHub App 本人トークンで照会"| GH
    Publish -->|"本人として Push / Draft PR"| GH
    Auth -->|"検証済みソース"| Git["タスク専用の内部 Git"]
    Controller --> Run["Run ごとの Agent Sandbox"]
    Skills --> Run
    Adapter -->|"認証情報を除いた編集指示"| Run
    Run -->|"作業差分"| Check
    Check -->|"管理側だけが内部 push"| Git
    subgraph InternalCI["内部 CI · Gitea Actions"]
        Init["登録用 Secret は初期化時だけ使用"] --> CI["使い捨て Runner"]
        CI -->|"固定 SHA の入力"| Test["隔離したテスト環境"]
        Test -->|"実行結果"| CI
    end
    Git -->|"対象を読むジョブトークン"| CI
    CI -->|"対象 SHA、実行 ID、テスト結果"| Task
```

**内部・外部を問わず、リポジトリと Agent の生成コードはすべて未信頼として扱う。** 依存導入やテストも [隔離された専用環境](docs/adr/0002-execution.md) で行う。現在の PoC は固定サンプルに限定し、実リポジトリの実行は未検証。

[実行環境](poc/sandbox/#ランタイムの選択) は管理者の許可リストから選ぶ。既定のランタイムでも Run ごとの作業領域、通信制限、停止と回収は必須。指定した環境が使えないときに、既定の環境へ自動で切り替えない。

本人の GitHub トークンを使うのは管理側の認可・公開処理だけ。Agent と CI の作業領域を分け、上流への書き込み権限をどちらにも渡さない。モデルの接続先と実行場所は [ハーネス別の検証](poc/harness/) に記録した。
