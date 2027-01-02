# 公開リポジトリの一時ワークスペース

[repository.ts](./repository.ts) は Linux の Git と util-linux の `prlimit` を使う。管理側が GitHub 上で公開状態、リポジトリ ID、正規の `owner/repo`、既定ブランチ、その先端の完全な SHA を確認してから呼ぶ。Git の取得だけでは GitHub の数値 ID や公開設定を検証できないため、管理側が結果の利用前にも再確認する。

```ts
const workspace = await openRepository({ id, name, branch, sha }, signal);
try {
  const source = workspace.read(path);
  const head = workspace.commit(sha, path, editedText);
  const review = workspace.review(head);
} finally {
  workspace.close();
}
```

- `https://github.com/<owner>/<repo>.git` から指定ブランチを深さ 1 で取得し、先端が管理側の SHA と一致しなければ破棄する。認証、リダイレクト、タグ、サブモジュールの取得を無効にする。Git の設定、認証情報、プロキシなどの環境変数は継承しない。
- `files` と `read` はモード `100644` の通常ファイルのうち、ASCII の制限されたパスで拡張子が `.md`、`.txt`、`.ts`、`.js` のものに限定する。隠しパス、ロックファイル、生成物、依存物、秘密情報を示す名前などは除外する。内容は NUL を含まない UTF-8 で最大 32 KiB。名前による除外では本文に含まれた秘密を検出できない。リンクやサブモジュールは読み出さず、元のツリーに残す。
- `commit` は現在の完全な SHA と、同じ 1 ファイルの全文だけを受け付ける。変更なし、初期状態への復帰、別ファイルへの切り替えを拒否する。bare リポジトリ内で親のツリーを一時インデックスに読み、対象の blob だけを置き換える。チェックアウト、対象コード、フック、フィルター、外部 diff、textconv を実行しない。
- `review` はオブジェクトを検査し、開始点から最新の内部コミットまでの変更が指定ファイルの 1 件だけであることと、新旧 blob ID を照合して unified diff を返す。CI、承認、上流への書き込みは行わない。
- 小規模なリポジトリに限定する。取得は非同期で 30 秒以内。中断時は取得用のプロセス群を止める。Git のプロセスごとに出力ファイル 1 個あたり 32 MiB、仮想メモリ 1 GiB を上限とする。これは総通信量や総ディスク使用量の保証ではない。ツリー一覧は 2 MiB かつ 8192 件以内、候補 blob の一括読出しはヘッダー込み 8 MiB 以内。候補がない場合も拒否する。
- 管理側だけが一時ディレクトリにアクセスする。取得失敗時は自動で削除し、取得成功後は呼び出し側が必ず `finally` で `close()` する。プロセスの強制終了後に残った一時領域の自動回収や再開は行わない。

`node --test --test-isolation=none packages/internal-git/repository.test.ts` は通信先だけを使い捨てのローカル Git に差し替え、実際の shallow fetch、差分の検証、取得中の中断と後始末を試験する。
