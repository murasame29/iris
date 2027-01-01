# 固定課題の内部 Git

[workspace.ts](./workspace.ts) は管理側のローカル検証用。作成した一時ディレクトリに bare リポジトリを置き、[加算課題](../../fixtures/add/) の `add.js`、`add.test.js`、`package.json` を通常ファイルとして登録する。作者と日時を固定し、[既存の fixture](../../poc/fixture/) と同じ開始 SHA `9f0ca5e58f04ec765c0dba574806e34e365fafe5` を要求する。

```ts
const workspace = createWorkspace();
try {
  const source = "export function add(a, b) {\n  return a + b;\n}\n";
  const head = workspace.commit(workspace.baseSha, source);
  const { baseSha, headSha, patch } = workspace.review(head);
} finally {
  workspace.close();
}
```

- `commit(expectedHead, source)` は最新の完全な SHA と、固定の修正版（加算）または失敗例（乗算）の全文だけを受け付ける。同じ内容の再登録は拒否する。Git の参照更新にも直前の SHA を条件として渡す。
- `review(headSha)` は開始点から最新コミットまでの unified diff を毎回 bare リポジトリから復元する。オブジェクトの整合性、ファイル名・モード・内容の ID、先端を検証する。開始点自体や古い SHA は拒否する。失敗例もレビューできるため、提出には別途 CI と本人承認の照合が必要。
- 作業ツリーやインデックスは作らない。対象コード、Git フック、外部 diff、フィルターは実行しない。外部通信、CI 起動、上流への書き込みも行わない。
- `close()` で一時領域を削除する。再度呼び出しても何もしない。呼び出し元は必ず `finally` で閉じる。管理側だけがこの一時領域を書き込む前提で、プロセス障害後の復元や永続化には対応しない。

リポジトリ直下で `node --test --test-isolation=none packages/internal-git/workspace.test.ts` を実行する。試験用の Git 操作は使い捨てのリポジトリ内に限る。
