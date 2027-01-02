# GitHub の取り込みと修正の転送

## SHA の対応

`Importer.Import(ctx, token, repo, base, internalRepo)` は本人のトークンで固定したベースを取得し、`Snapshot` を返す。呼び出し元はタスクと取得元リポジトリに紐づけて次の 3 つを保持する。

| フィールドと型 | 意味 |
| --- | --- |
| `GitHubSHA` | GitHub 上のベース commit。転送時の `Approval.BaseSHA` と新しい commit の親に使う |
| `InternalSHA` | 内部 Git に作った親のない commit。内部での修正の起点に使う |
| `TreeSHA` | 両 commit の共通の root tree。パス、ファイル内容、実行ビットを含む |

履歴、著者、時刻が違うため、同じ tree でも GitHub と内部の commit SHA は一般に異なる。内部 commit の著者・コミッターを `iris`、時刻を 2000-01-01 00:00:00 UTC に固定した。同じ tree の取り込みは同じ内部 SHA になる。修正の承認と CI が指す `Approval.HeadSHA` も内部 commit である。

## 取り込み

1. 管理側でタスク専用の非公開リポジトリと隔離環境を用意する。取り込んだ workflow を管理側や未隔離の Runner で実行しない。[ADR 0002](../../../docs/adr/0002-execution.md) を参照。
2. `Importer.Git` に内部 Gitea のクライアントを渡す。`Current` は本人、対象の UID、権限、停止、期限を再確認する必須の関数。本人の GitHub トークンは呼び出しごとに引数で渡す。tarball のリダイレクトは HTTPS の `codeload.github.com` に 1 回だけ許可し、認証ヘッダーは転送しない。
3. Go で新しい一時ディレクトリに展開し、通常ファイルのバイト列と Git モードを index に登録する。`gitea.Client.Init` と `Push` を使う。`CommitAll` は日時を指定できず `git add` がフィルターや除外設定を適用するため、ここでは `hash-object --no-filters`、`update-index`、`write-tree`、`commit-tree` を使う。
4. GitHub のベース commit の tree と照合し、push 直前にも再照会する。権限と対象を確認できた場合だけ内部の `main` に送る。一時ディレクトリは成功・失敗のどちらでも削除する。

ファイルは最大 10,000 件、1 件 8 MiB、合計 64 MiB。tar ヘッダーと末尾のパディングを含む展開後の上限は 96 MiB、圧縮入力は 128 MiB。リンク、デバイス、特殊なモード、`.git`、`.gitmodules` を拒否する。gitlink は通常ファイルから再現できないため、宣言がない場合も tree 照合で止まる。`export-ignore`、`export-subst`、LFS などでアーカイブの内容が元の tree と異なる場合も送らない。

## 転送

`publish.GitHub.NewTransfer(dir, snapshot, current)` は `publish.Transfer` 型を返す。`dir` は内部のベースと承認済み修正の両 commit が読める管理側専用のローカル Git とする。未信頼の作業領域や Git 設定を直接渡さない。呼び出し元は承認を照合・消費し、`current` で各書き込み前にも対象の同一性と継続可否を確認する。

1. 内部と GitHub のベース tree を照合する。内部の固定 SHA 同士で差分を取得し、変更前後の全対象を最初の送信前に検査する。上限は 100 件、各 1 MiB、送信する内容の合計 8 MiB。UTF-8 のテキストのみを扱い、実行ビットの変更、リンク、サブモジュール、保護パスへの変更を拒否する。
2. 既存 ref を検査し、本人、リポジトリ ID、書き込み権限、ベースの先端を確認する。追加・更新のみ blob を作り、削除は `sha: null` として `base_tree` に差分を適用する。承認済み tree と一致した場合だけ GitHub のベースを親に commit を作る。
3. 提出先を再確認し、`POST /git/refs` で専用 ref を新規作成する。競合時に更新や force は行わない。ref と commit を読み直して先端、親、承認済み tree を照合する。
4. 途中失敗では未参照のオブジェクトが残り得る。作成結果が不明な場合や作成後の不一致では失敗を返し、第三者の更新を消さないよう ref を残す。自動で再送・削除せず、[提出時の確認手順](../publish/README.md) に従う。

**既存の `Publish` との接続は未実装。** 現在は先にベースの ref を作るため、この転送は既存 ref として拒否する。接続には ref 作成を転送側に一本化し、GitHub に作成した commit SHA を返して、転送後の確認と Draft PR の先端照合で使う変更が必要。内部の承認 SHA は引き続き内部 Git と CI の照合に使う。
