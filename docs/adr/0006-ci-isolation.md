# ADR 0006　実リポジトリの CI を Runner から隔離する

**決定（案）**　管理側が固定したワークフローで、対象 SHA の検査ごとに使い捨ての Kubernetes Job を起動する。Gitea は内部 Git として使い、実リポジトリの内部コピーでは最初の push より前に Actions を無効にする。Runner はこの経路に参加しない。

[ADR 0001 §3](0001-m0.md) の Gitea Actions による実行と結果照合を、実リポジトリについて変更する。[ADR 0002](0002-execution.md) と [ADR 0003](0003-go-controller.md) のとおり、編集用の Run には引き続き Agent Sandbox を使う。Sandbox が使えない場合に Job へ切り替えない。

**未実装。実リポジトリの実行は保留する。** 初期対象は、依存をオフラインで用意でき、管理側で入力と期待値を定義できる検査に限る。リポジトリ固有のテストを動かしただけでは提出を許可しない。

## 現状と根拠

| 検証 | 確認できたこと | 残る制約 |
| --- | --- | --- |
| [flowers の G3](../../controlplane/hack/flowers/README.md) | 加算のベースは 0/2、修正後は別 Runner で成功 | [登録用 Secret](../../controlplane/hack/flowers/ci/runner.yaml) は init コンテナだけに渡すが、[取得とテスト](../../controlplane/hack/flowers/ci/check.yaml) は Runner と同じコンテナで動く。Runner の通信遮断は未測定 |
| [kind の Gitea PoC](../../poc/gitea/) | 使い捨て Runner の権限、固定ツリー、初回通信を検査 | host モードのまま。成果物の署名付き URL は閲覧権限の剥奪後も取得に使えた |
| [ローカル Docker の分離試験](../../poc/ci/isolated.md) | 4 回とも終了コードは 0。外側の採点で誤答と余分な成功ログを検出 | 固定 2 例だけで、正答の決め打ちは識別できない。flowers の CI とは未接続 |

現行の [Gitea クライアント](../../controlplane/internal/gitea/client.go) は同じ SHA の最新 Run を選ぶ。[Check](../../controlplane/internal/gitea/check.go) は Run と単一 Job の完了・結論の一致を確認し、[Judge](../../controlplane/internal/ci/verify.go) は SHA、期待件数、TAP の合計と結論を照合する。[修正ループ](../../controlplane/internal/controller/repair_controller.go) はベースと同じ Run ID の成功も拒否する。

TAP の各集計は最初の一致を採る。別の処理が偶然出した行や、対象が作った整合する件数と正常終了でも条件を満たし得る。Gitea の `success` はジョブの結論で、指定ケースを実行した証拠にはならない。同じ SHA の過去の成功と今回の試行も、SHA だけでは区別できない。

## 脅威モデル

内部・外部、Iris 自身、Agent の修正を同じ条件で扱う。対象は任意のコードを実行し、自分のファイル、出力、終了コードを操作できるとする。管理側の認可・採点処理、固定イメージの供給元、Kubernetes の制御系、ノードとランタイムを信頼する。

| 脅威 | 防ぐことと方法 | 受け入れる限界 |
| --- | --- | --- |
| 改変されたテスト、依存、ワークフロー | 対象から実行定義・期待値・権限を選べないようにする。依存導入を含め、対象の処理は Job 内に閉じる | 自分の作業領域を壊したり、検査を失敗させたりできる |
| 偶然または意図的な成功ログ、結果の再送 | 管理側がケースごとに実測値を採点し、試行に結び付けて一度だけ受理する | 検査外の誤動作や、入力に正答を返すだけの実装は検出できない |
| 資格情報の窃取、外部送信 | 取得処理を分離し、Secret、トークン、管理側の HOME、ホストのソケットを渡さない。起動時から送受信を拒否する | 入力自体は対象に読める。ソース中の秘密を自動で除去できる保証はない。出力も同じ機密度で扱う |
| 他の Run への波及 | Agent・Runner・他試行と Pod、書き込み領域、キャッシュを共有しない。別 Run との通信を拒否する | 既定ランタイムではホストカーネルを共有する。カーネル侵害やサイドチャネルへの耐性を保証しない |
| リソース枯渇 | CPU、メモリ、PID、一時ディスク、入出力サイズ、時間、同時実行数に上限を設ける。超過時は停止する | 制限内での競合や待ち時間は残る。ノード障害中の即時回収は保証できない |

## 実行方式の比較

| 候補 | 判断 | flowers での検証範囲 |
| --- | --- | --- |
| a. CI 専用の Agent Sandbox | 期限回収を再利用できる。状態を維持する必要のない CI にも Sandbox の管理と完了通知が要る | [固定 Sandbox の試験](../../poc/network/#agent-sandbox-と-cilium-の実測) では 3 ノードで初回送信 12/12 を遮断し、明示削除と期限回収を各 3 件確認。CI 専用の構成は未測定 |
| b. 使い捨て Runner Pod にテスト用コンテナを追加 | マウントは分けられるが、[同一 Pod のネットワーク](https://kubernetes.io/docs/concepts/workloads/pods/#pod-networking) と localhost を共有する。Runner だけに Gitea 通信を許す境界にならない | G3 は同一コンテナまで。別コンテナ案は専用の検証名前空間で比較可能。テストを別 Pod に出すなら Runner と別に起動・回収が必要 |
| **c. Kubernetes Job（採用）** | 1 回の検査に終了状態と期限が対応し、Runner の登録も不要。重複起動への対処は必要 | [既定ランタイムの固定 Job](../../poc/network/#job-の終了と回収) で正常終了・取消・期限切れ後の残存 0 件。新しい入出力経路を含む通し試験はこれから行う |
| d. 追加の隔離ランタイム | Job と併用できる。[Kata](https://katacontainers.io/) は軽量 VM、[gVisor](https://gvisor.dev/docs/architecture_guide/intro/) はユーザー空間のカーネル、[EKS Nitro Sandboxes](https://docs.aws.amazon.com/eks/latest/userguide/sandboxing.html) はハードウェアによる分離を提供する | 既存の[計測時](../../poc/network/#運用候補の-cilium-での検証) は Kata・gVisor の RuntimeClass がなく、導入後の再検証が必要。[WSL2 の gVisor](../../poc/sandbox/#gvisor-の検証) は別環境。Nitro は対応する EKS 環境が必要 |

Job は生存期間を管理する。共有カーネルを許容しない実行先では、条件を満たすランタイムを別途検証するまで開始しない。指定した実行先が使えなくても制限を緩めない。

## ワークフローを誰が決めるか

1. **対象の定義を使い、修正差分だけを制限する案**では、既存の CI を流用できる。[diffpolicy](../../controlplane/internal/diffpolicy/diffpolicy.go) は `.gitea`、`.github`、`.git` 以下の変更を拒否する。ただしベースにある定義や、そこから呼ぶ変更可能なスクリプト・依存の安全性は判定できない。
2. **管理側の定義を使う案を採用する。** ベースと修正に同じ定義を使い、イメージの digest、コマンド、依存一式、ケースと期待値を固定する。内部コピーの Actions 無効化を確認できなければコードを送らない。対象のワークフローはデータとして保存し、解釈しない。

差分検査も残す。[Guarded](../../controlplane/internal/fixer/guarded.go) を内部 push 前の全修正経路に適用し、違反・検査不能なら候補を送らない。[現行の起動構成](../../controlplane/cmd/controller/main.go) は `Controlled` を直接使っており、`Guarded` は未接続である。

## 1 回の検査と結果の受け渡し

取得、内部 push、起動、入力、結果確定の直前に、本人認可、停止要求、期限、Run UID を再確認する。`pods/attach` は CI 専用の管理プロセスに CI 名前空間内だけで許可する。Run Controller に `pods/exec` は付与しない。

1. **試行を確保する。** Task、Run UID、試行番号、リポジトリ、対象 SHA、定義の digest、期限、使い捨てのランダムな nonce を記録する。`resourceVersion` による条件付き更新で起動権を一度だけ取る。
2. **入力を固定する。** 読み取り専用の取得処理が SHA とツリーを照合し、通常ファイルと検証済みの依存を上限内でまとめる。入力の digest も記録する。管理側で checkout フック、フィルター、依存スクリプトを実行しない。`.git`、取得用設定、資格情報は含めない。パス逸脱、リンク、未解決の依存は拒否する。
3. **入力待ちの Job を起動する。** CI 専用名前空間で Pod Security の [`restricted`](https://kubernetes.io/docs/concepts/security/pod-security-standards/) と Cilium の送受信既定拒否を先に有効にする。Admission でイメージ、コマンド、probe、マウント、権限、上限を固定する。非 root の単一コンテナ、読み取り専用 root、専用 `emptyDir`、ServiceAccount トークンなしとする。
4. **接続先を確かめる。** Job UID、子 Pod の所有者と UID、実効設定、通信制限を照合する。固定の起動プログラムに [attach](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_attach/) し、確認要求に返された [Pod UID](https://kubernetes.io/docs/concepts/workloads/pods/downward-api/) を再照合する。この時点では対象コードを渡さない。
5. **入力を一度だけ渡す。** 管理側が送信権を消費し、同じ接続の標準入力にソース、依存、ケースの入力、nonce を送る。起動プログラムは入力の digest を照合してから対象を実行する。期待値は Pod 外の固定テストローダーにだけ置く。
6. **管理側で採点する。** ローダーは同じ接続から上限付きの構造化応答を読み、nonce、ケース ID、順序、型、件数を検査して値を比較する。応答自体は未信頼で、Pod が申告した合否、TAP、成果物は採点に使わない。
7. **外側の観測と照合する。** Kubernetes API から同一 UID の Job・Pod の終了状態、終了コード、終了理由、再起動数を取得する。管理側が観測と採点結果からレポートを作り、条件付き更新で試行に一度だけ記録する。

nonce は取り違えと再送を防ぐ照合用で、応答の正しさを証明しない。レポートの作成と保存は管理側で完結させ、Job に署名鍵を置かない。

| 判定 | 必要な事実 |
| --- | --- |
| `passed` | 試行の識別子と nonce が一致し、期限内で有効。Job 完了、単一 Pod、再起動なし、正常終了 0、期待した全ケース（1 件以上）の応答が過不足なく一致 |
| `failed` | 同じ実行条件と完全な応答がそろい、少なくとも 1 件が誤答。これだけを自動修正の起点にする |
| `invalid` | ID・nonce の不一致、重複実行、0 件、欠落・重複・余計な出力、終了状態の矛盾。成功にも修正の根拠にもしない |
| 判定保留・中止 | API の一時障害は期限内に同じ UID を再照会する。通信断で応答を失った場合、非ゼロ終了、OOM、取消、失効、期限切れは合格させず回収する |

[Job は並列度と完了数が 1 でも重複起動し得る](https://kubernetes.io/docs/concepts/workloads/controllers/job/#handling-pod-and-container-failures)。`restartPolicy: Never`、`backoffLimit: 0` とし、別 Pod に入力を再送しない。再試行には新しい試行番号、nonce、Job、作業領域を使う。

Job の `activeDeadlineSeconds` を Run の残り時間以内に収め、終了後の TTL を設定する。停止・失効時は入力と配信を止め、UID を条件に削除する。管理側の再起動後も Job と子 Pod の消滅まで追跡する。証拠を取得する前に消えた Job を成功扱いしない。

レポートは管理側 API が取得の都度、本人の権限を再確認して返す。生ログや署名付き URL を直接配布しない。[提出時の照合](../../controlplane/internal/publish/eligible.go) と[承認](../../controlplane/internal/approval/approval.go) は、Gitea の Run ID・Job ID に代えて試行、Job UID、Pod UID とレポートを結び付け、対象 SHA、定義、件数、判定を再検証する。既存の承認は流用しない。

## 導入順と完了条件

1. **判定を分ける。** 固定サンプル用の TAP 判定と新経路を分離する。模擬試験で誤答、偽の成功、同じ SHA の古い結果、二重受理、停止後の結果を拒否し、正しい応答だけが合格する。差分違反と Actions 無効化の確認失敗では push が 0 件になる。
2. **使い捨てクラスタで接続する。** 固定課題を内部 Git から取り出し、Job への入力、管理側の採点、記録、回収まで通す。ベース失敗と修正成功を別 UID で再現する。接続断・同名再作成・重複起動でも二度目の入力と合格が 0 件になる。
3. **flowers で固定課題を通す。** 下表の全項目を、実際に有効にする Agent と CI の構成で測る。設定、イメージの digest、対象ノード、試行 ID、期待値と観測値を記録する。既存の個別 PoC の合算では完了にしない。
4. **検証した構成だけを有効にする。** [v0.4 の安全条件](../roadmap.md) として、開始直前に記録と実効設定を照合する。未測定、差異、失効、不明点が 1 つでもあれば実行を保留する。設定変更時は再検証する。外部提出には別途本人の承認が要る。

### 実リポジトリを有効にする直前のゲート

| 実測する項目 | 合格条件 |
| --- | --- |
| 起動と権限 | Agent・CI とも不許可のイメージ、コマンド、probe、追加コンテナ、Secret、投影トークンを拒否。実効設定不一致なら入力 0 件。模擬の Runner・Git・モデル・クラスタ資格情報を読み出せず、ホストのファイルやソケットにも到達できない |
| 通信と Run 間の分離 | 対象ノードすべてで応答する対照先を用意し、起動直後から DNS、外部、Gitea、Runner、管理 API、ノード、メタデータ、他 Run への禁止通信と着信が 0 件。宛先側の記録とも照合する。並行実行・再作成後も他試行のファイルが見えない |
| 改変と誤判定 | ベースに含むワークフローは起動 0 件、修正による差し替えは push 0 件。依存やテストが成功ログと終了 0 を返しても誤答は不合格。余分な行、欠落、別 UID、nonce 再送では合格・提出許可とも 0 件。正しい修正だけを新しい試行で受理する |
| 上限と回収 | 各資源の超過を制限でき、別 Run が完走する。通常終了、取消、失効、期限、重複起動、Controller 停止・再起動後に Sandbox、Job、子 Pod、作業領域の残存 0 件。停止・失効後の新規入力、結果配信、承認の再利用も 0 件 |

[標準の NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/) には配置先ノードとの通信に例外がある。既存の IPv4・TCP 8080 の測定だけで判断せず、有効な IP ファミリーとプロトコル、ノード宛ての制御を確認する。遮断を確認できない構成は有効にしない。

## 未決事項

- 最初に対応する検査の種類、依存一式の生成・更新方法、プロジェクトごとの時間・容量・同時実行上限。
- flowers でのノード宛て通信と PID 数の制限方法、`attach` の切断検知と出力の保存・削除条件。採用する構成ごとに上記ゲートで確認する。
- 共有カーネルを許容できない用途で採用するランタイムと、そこでの入出力・回収の実測。
