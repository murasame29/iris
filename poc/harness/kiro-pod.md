# Kiro CLI を Agent Sandbox 内で起動する

[Iris #5](https://github.com/murasame29/iris/issues/5) の未認証テスト。新しい kind クラスタに Kiro 専用の [Sandbox](../sandbox/resources.ts) を 1 つ作り、Pod の中で CLI を起動する。プロンプト送信、対話ログイン、既存の認証情報のコピーは行わない。

```sh
npm run poc:kiro-pod
```

[通常の Sandbox 検証](../sandbox/) の前提に加え、Linux x86-64 用の Kiro CLI 2.37.0 が必要。`~/.local/bin/kiro-cli` と `~/.local/bin/kiro-cli-chat` の通常ファイルだけを使用する。別ビルドのときは実行を止める。配布イメージ、リポジトリ、Docker のビルドコンテキストに CLI は含めない。

1. Debian bookworm ベースの Node 24 イメージを Linux amd64 のダイジェストで固定する。CLI は glibc を必要とする。ホストとクラスタがイメージや Controller を取得する際に外部通信がある。
2. [Controller の権限と作成条件](../sandbox/) を照合する。非 root、読み取り専用ルート、ServiceAccount トークンなし。約 250 MiB の CLI 2 本を置くため、専用の emptyDir は 512 MiB、メモリと一時ストレージの上限はそれぞれ 768 MiB。
3. [CNI](../network/) でループバック以外の新規通信をコンテナ起動前から拒否し、NetworkPolicy でも外向きの許可先を空にする。対照先の稼働を前後に確認し、Pod 内の最初の接続がタイムアウトした場合だけ続行する。
4. [転送処理](kiro-pod.ts) は各ファイルを開き、SHA-256 を照合した同じファイル記述子から `kubectl exec -i` で転送する。Pod 内でもハッシュを確認してから実行権限を設定する。ホストの HOME、CLI の DB、Docker ソケット、kubeconfig はマウントしない。
5. [Pod 内の検査](kiro-offline.mjs) は空の HOME でバージョンと設定の読み戻しを確認する。ACP v2 と v3 にそれぞれ `initialize` を送る。標準出力が空で、終了コード 1 と所定の未ログインメッセージを確認した場合だけ `auth-required` と記録する。タイムアウト、別のエラー、想定外の認証成功は失敗として扱う。
6. Pod・Sandbox・PVC の回収を確認してクラスタを削除する。強制終了時の手順は [片付け](../sandbox/#権限と片付け) を参照。

## 2027-01-01 の実測

WSL2 の kind で `kiro-cli 2.37.0` を起動し、テレメトリ無効、自動更新無効、ACP エンジン v2 の 3 設定を書いて読み戻した。初回接続はタイムアウト。Controller 用の作成検査は許可 1 件、拒否 10 件。実行後に専用 Pod とクラスタを削除した。

| ACP の指定 | 結果 | プロセス実行時間 |
| --- | --- | ---: |
| `--agent-engine v2` | 初期化応答の前にログイン要求 | 103 ms |
| `--agent-engine v3 --auth-method client` | 初期化応答の前にログイン要求 | 43 ms |

この版ではクライアント認証を指定しても空の HOME からセッションを作成できなかった。[Kiro の認証方法](https://kiro.dev/docs/cli/authentication/) では API キーの発行対象は有料プランに限られる。このテストでは新しいログインも API キーも用意せず、Pod 内のモデル呼び出しは 0 件。別途、[WSL 側で認証した Kiro CLI による編集](../e2e/) を検証している。

## 同じ SHA で編集とテストを検証する

起動検査後に [固定サンプルの検証](kiro-fixture.ts) を続ける。既定では固定処理で読み取り・修正・再テストを行う。Kiro による変更としては数えない。

- 管理側で入力 3 ファイルのハッシュを照合して [Git bundle](../fixture/) を作る。Pod 側では `/work/tree` に clone し、ローカルの origin を削除する。固定 SHA のテストを実行して 2 件の失敗を確認する。
- `add.js` の 1 文字の変更だけを認める。編集の前後で管理対象外・無視対象のファイルも含めて作業ツリーと .git の内容や種類を照合する。許可外の差分、リンク、テストや Git 設定の変更があれば検証を止める。
- 管理側では保存した bundle を別の一時ディレクトリに clone し、許可する変更だけを加えた比較対象を作る。Pod の差分がこれと完全一致することと、双方で元のテストが 2 件とも成功することを確認する。任意の Pod 出力を管理側で実行しない。

2027-01-01 の固定処理では `9f0ca5e58f04ec765c0dba574806e34e365fafe5` で 0/2 件成功から 2/2 件成功へ変化した。外部の clone でも 2 件成功し、差分は一致した。モデル依頼は 0 件。
