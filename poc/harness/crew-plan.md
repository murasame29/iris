# Kiro Crew の実行計画をオフラインで検証する

[共通の加算課題](../../fixtures/add/) を「`add.js` の減算を加算に直す」「既存テスト 2 件を確認する」の 2 手順に分けた。[crew-task.yaml](crew-task.yaml) は計画の検証専用。リポジトリのルートから、Kiro Crew 0.17.0 をインストールした仮想環境の Python で実行する。WSL では次のコマンドで確認した。

```sh
crew_bin=$(dirname "$(readlink -f "$(command -v kirocrew)")")
env -i "$crew_bin/python" -I -B poc/harness/crew-plan.py
```

[crew-plan.py](crew-plan.py) は一時ディレクトリに HOME、KIROCREW_HOME、作業先を切り替え、Python の監査フックでソケットと子プロセスの起動を拒否する。Crew の `decompose_yaml` と `group_parallel_tasks` を直接呼んだ実測結果は次の通り。

```text
Kiro Crew 0.17.0 | fix -> verify | force_approval=2 | unknown=refused | cycle=refused
```

修正と検証は別々の実行グループに入り、両方のタスクに承認必須の指定が残った。未定義の依存先と循環依存はそれぞれ `ValueError` になった。承認処理、修正、テスト、モデル呼び出しは実行していない。

0.17.0 の [Task Runner](https://github.com/kirodotdev/KiroCrew/blob/main/src/kiro_crew/docs/task-runner.md) では、`kirocrew run` が不正な YAML をモデルで再解釈する場合があり、正常な計画でもレビューや再試行で推論回数が増え得る。Crew の KAS は Kiro CLI のログインを引き継がない。オフライン検証では `run` を使わない。
