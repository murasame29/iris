# M1 の Task・Run API

[app.ts](./app.ts) の `createApp({ ownerId, store, authenticate, authorize, enabledHarnesses, review })` は、管理側で指定した 1 人と 1 リポジトリを対象に Hono アプリを返す。HTTP サーバーは起動しない。

## 組み込み時の条件

- `ownerId` は固定の本人 ID。管理側の `authenticate(request)` はリクエストごとにセッション等を検証し、本人 ID または `undefined` を返す。署名のないヘッダーや自己申告の ID は信用しない。本文は API が読む。
- `authorize(check)` は操作のたびに、固定リポジトリへの本人の現在のアクセス権を確認する。`check` は操作名、所有者 ID、Task ID、対象があれば Run ID を含む。Run 作成時は指定された `baseSha` が対象リポジトリで許可されたコミットかも確認する。明示的な `true` の場合だけストアを呼び出す。
- `enabledHarnesses` は管理側で許可したハーネス ID の配列。省略時と空配列ではハーネスを選ぶ Run の作成を拒否する。
- `store` には [taskStore(pool)](../../packages/tasks/store.ts) を渡す。Task ID と Run ID は各テーブルで一意のため、リポジトリや利用者の異なる環境で同じストアを共用しない。

| 操作名 | メソッドとパス | JSON 本文 | 成功 |
| --- | --- | --- | --- |
| createTask | `POST /tasks` | `{"taskId":"task.1"}` | 201 |
| getTask | `GET /tasks/:taskId` | なし | 200 |
| createRun | `POST /tasks/:taskId/runs` | `{"runId":"run_1","baseSha":"0123456789abcdef0123456789abcdef01234567"}` | 201 |
| getRun | `GET /tasks/:taskId/runs/:runId` | なし | 200 |
| getRun | `GET /tasks/:taskId/runs/:runId/review` | なし | 200 |
| getRun | `GET /tasks/:taskId/runs/:runId/events` | なし | 200 (SSE) |
| cancel | `POST /tasks/:taskId/runs/:runId/cancel` | `{}` | 204 |

ID は先頭が英数字の 1～128 文字で、以降は英数字と `._-` を許す。SHA は小文字の 16 進数 40 桁。POST は `application/json` で、表の形式は最大 1,024 バイト。余分なフィールドやクエリは拒否する。

JSON API では未認証は 401、別の本人 ID や再認可拒否は 403、入力不備は 400、参照時に対象がない場合は 404。重複や状態変更不可は 409。確認先やストアの例外は 503 とし、応答に内部エラー、所有者 ID、資格情報を含めない。

## Run のハーネス選択

表の `runId` と `baseSha` だけを指定する形式は通信試験用で、モデルを選ばない。ハーネスを使う場合は次のように `harness` と `instruction` の両方を追加する。

```json
{
  "runId": "run_2",
  "baseSha": "0123456789abcdef0123456789abcdef01234567",
  "harness": "codex-acp",
  "instruction": "加算の実装を直して既存のテストを通してください。"
}
```

- `harness` は `codex-acp`、`kiro-cli`、`kiro-crew` のいずれか。未定義の ID は 400、管理側の許可リストにない ID は 403 を返す。選択だけで外部への送信や課金を許可することはない。
- この形式の JSON は最大 16,384 バイト。指示は UTF-8 で最大 8,192 バイト。空文字列、空白だけの指示、NUL と不正な Unicode は拒否する。
- Run 作成時の `authorize` と、作成・参照の JSON 応答には選択した `harness` を追加する。指示本文はこれらにも SSE にも含めない。[ストア](../../packages/tasks/) に保存するので資格情報は入力しない。

## 成功した修正の差分と CI

管理側が `review(ref)` に [reviewStore(pool).read](../../packages/internal-git/review.ts) を設定すると、`/review` で本人の修正差分を参照できる。管理側で Git オブジェクトから生成し、信頼できる CI 記録と対応付けた差分を保存する。取得関数を設定しない場合は 404 を返す。

- 本人認証と `getRun` の認可後、成功した試行 1 または 2 について、所有者、Task、Run、試行番号、ベース SHA、修正 SHA を照合する。CI は同じ修正 SHA の全件成功、1 件以上、終了コード 0 が必要。取得後に Run を再読し、応答直前に本人と閲覧権限を確認し直す。
- JSON は `taskId`、`runId`、`attempt`、`baseSha`、`sha`、`patch` と `ci` を含む。`ci` は対象 SHA、実行・ジョブ ID、ワークフロー SHA、件数、成功件数、終了コードと結論に限定する。所有者 ID、指示、CI の生ログは返さない。閲覧だけで承認や外部送信は行わない。
- 差分が未登録の場合、成功前、試行や CI の不一致は 404。照会例外は 503 を返す。応答には `Cache-Control: no-store` を指定する。

## Run 状態の配信

`/events` は初回と変更時に `state`、`attempt`、`sha` のみを JSON で送る。生ログや追加の DB 列は含めない。受信側が読み進める間、5 秒以上の間隔で最新状態を確認する。短時間の中間状態をすべて記録する用途には使えない。

- 読み出し前と送信直前に本人確認と `getRun` の再認可を行う。接続開始時の拒否、対象不明、確認失敗には空の 204 を返す。配信開始後に確認できなくなればそのまま切断する。同じアプリで同じ Run の参照権限が失われたと検知した場合は、待機中の接続も閉じる。
- 同時に 4 接続まで。超過分は 429。接続開始から最長 60 秒で、クライアントから間隔や上限を変更できない。再接続時は認証と認可をやり直し、過去のイベントは再送しない。
- 終端状態 `succeeded`、`failed`、`cancelled` では `id: terminal` を添えて終了する。クライアントは受信時に `EventSource.close()` を呼ぶ。自動再接続で `Last-Event-ID: terminal` が来た場合も空の 204 で停止させる。
- 切断・期限到達時にはポーリングと送信を止め、認証側へ渡す `request.signal` を中断する。実行中の DB クエリや外部への認可問い合わせには、呼び出し側でもタイムアウトを設定する。同時接続数と失効通知の共有範囲は `createApp` のインスタンス単位。

## 検証範囲

リポジトリ直下で `node --test --test-isolation=none apps/api/*.test.ts` を実行する。テストは `app.request` とメモリ上のストアを使い、外部接続を行わない。

認証基盤、GitHub への再認可、実 DB への接続は呼び出し側の責務。Run 作成はキューへの登録、キャンセルはストアでの状態変更まで。[実際の DB と Sandbox をつないだ試験](../../poc/e2e/#api-から-agent-sandbox-まで) ではキャンセルと回収までを確認する。外部公開に必要なセッション管理や CSRF 対策も未接続。
