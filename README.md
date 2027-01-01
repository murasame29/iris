# Iris

Kubernetes 上で動くセルフホスト型の開発エージェント基盤。依頼ごとに Codex、Kiro CLI、Kiro Crew を選び、クラスタ内の Git と CI で修正を繰り返す。依頼者が確認した変更だけを、本人の権限で GitHub に提出することを目指す。

現在は [M0 技術検証](https://github.com/murasame29/iris/issues/1)。ここで動かせるのは独立した検証プログラムで、Web UI や常駐サービスの提供はこれから。

## 最初の動作確認

WSL2 の Ubuntu 24.04.4、Node.js 24.11.1、npm 11.6.2、Git 2.43.0 で確認した。Node.js は Linux 版を使用する。nvm を使う場合はルートで `nvm use` を実行する。

```sh
npm ci --ignore-scripts
npm run check
npm run poc:identity
npm run poc:ci
```

依存の取得後は上記の検証をオフラインで実行できる。本人権限の検証はダミーの A と B を使用する。内部 Git の検証では [加算関数](fixtures/add/add.js) の意図的な誤りで 2 件失敗し、修正後に 2 件成功する。検証ごとに一時リポジトリを作成し、終了時に削除する。

## 検証の進み具合

| Issue | 確認できた範囲 | 残っている確認 |
| --- | --- | --- |
| [#2 本人権限](poc/identity/) | 疑似 ID による所有者の検査、失効後の配信停止・差分破棄、照会失敗時の拒否 | 検証用 GitHub App と 2 人の実アカウントでの権限剥奪 |
| [#3 Agent Sandbox](poc/sandbox/) | kind で 2 Run の作業領域と通信を分離。正常終了・キャンセル・期限切れの回収を実測 | 本番用ランタイムの分離、Controller の権限縮小 |
| [#4 内部 Git・CI](poc/ci/) | [Gitea Actions](poc/gitea/) で失敗→修正→成功。ローカルで 0 件・スキップ・古い SHA・ワークフロー改変の拒否、修正 SHA からの復元 | GitHub Actions との互換性、成果物の権限と破棄 |
| [#5 ハーネス](poc/harness/) | Codex ACP v1 初期化、Kiro Crew 設定の読み戻し、Kiro CLI の認証要求を確認 | Kiro CLI の認証後の接続、3 経路を同一タスクで実測 |
| [#6 通し検証](https://github.com/murasame29/iris/issues/6) | 共通の [テスト用ファイル](fixtures/add/) を用意 | 本人権限・Sandbox・ハーネス・内部 CI の接続、再送・停止の検証 |
| [#7 設計判断](docs/adr/0001-m0.md) | 構成案と再検討条件を記録 | #2〜#6 の結果に基づく採否と M1 着手の判断 |

`npm run poc:sandbox` と `npm run poc:gitea` は Docker、kind v0.33.0、kubectl、curl、ネットワーク接続を使う。WSL2（Linux x86_64）で指定版の kind がない場合は、公式バイナリを一時取得して SHA-256 を照合する。専用 kubeconfig で一時クラスタを作り、終了時にそのクラスタを削除する。追加の依存関係と強制終了時の手順は [Sandbox](poc/sandbox/#権限と片付け) と [Gitea](poc/gitea/) を参照。GitHub App への接続は [明示的な検証手順](poc/identity/) でのみ有効になる。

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
