import { useId, useState } from "react";
import { ArrowUp, Box, ChevronDown, FileCode2, FolderGit2, GitBranch, Terminal } from "lucide-react";
import type { LiveConfig, LiveStart, ReviewRun } from "../../poc/web/types.ts";
import { useLocale } from "./locale.tsx";
import { flowersNotice, harnesses, short } from "./review.tsx";

export function LiveComposer({ config, run, busy, submit, onRepository }: {
  config: LiveConfig; run?: ReviewRun; busy: boolean; submit(input: LiveStart): Promise<boolean>;
  onRepository?(id: number): void;
}) {
  const { t } = useLocale();
  const caution = useId();
  const [repoId, setRepo] = useState(run ? run.repository?.id : config.repositories[0]?.id);
  const repo = config.repositories.find(r => r.id === repoId);
  const [path, setPath] = useState(run ? run.repository?.path : repo?.files[0]);
  const [text, setText] = useState("");
  const [model, setModel] = useState<LiveStart["harness"] | "">(() => {
    const initial = run?.harness ?? "ollama";
    return config.models.find(m => m === initial) ?? "";
  });
  const [restart, setRestart] = useState(false);
  const previous = run?.state === "succeeded" && !run.approved && !run.publication ? run.headSha : undefined;
  const parentSha = restart ? undefined : previous;
  const baseSha = run?.baseSha ?? repo?.sha;
  const available = !!repo && !!path && repo.files.includes(path) && repo.sha === baseSha;
  const name = run ? t("再実行", "Run again") : t("タスクを開始", "Start task");
  const kiro = model === "kiro-cli";
  const flowers = config.runtime === "flowers";
  const addition = repo?.name.toLowerCase() === "murasame29/iris" && path === "fixtures/add/add.js";

  return <form className="live-form" onSubmit={async e => {
    e.preventDefault();
    if (busy || !available || !text.trim() || !model || !config.models.includes(model)) return;
    if (await submit({ repoId: repo.id, path, baseSha, harness: model, instruction: text,
      ...(run && { taskId: run.taskId }), ...(parentSha && { parentSha }) })) setText("");
  }}>
    {run ? <div className="live-follow">
      {previous ? <label className="choice"><GitBranch />
        <select aria-label={t("編集の開始点", "Starting point")} title={parentSha ?? run.baseSha}
          value={restart ? "base" : "previous"} disabled={busy} onChange={e => setRestart(e.target.value === "base")}>
          <option value="previous">{t("前回の変更に追加", "Continue from the last edit")} · {short(previous)}</option>
          <option value="base">{t("ベースからやり直す", "Restart from the base")} · {short(run.baseSha)}</option>
        </select><ChevronDown /></label> :
        <small>{t("元のファイルから再実行", "Restart from the original file")} · {short(run.baseSha)}</small>}
      <code className="live-target" title={path}>{path}</code>
    </div> : <>
      {flowers && <div className="flowers-info">
        <strong><Box />flowers · Agent Sandbox</strong>
        {flowersNotice(t)} {config.allowDraftPR
          ? t("GitHub に提出するには、差分を確認して別途承認してください。", "Publishing to GitHub requires a separate confirmation after review.")
          : t("GitHub への書き込みはありません。", "Nothing is written to GitHub.")}
      </div>}
      <div className="live-fields">
        <label>{t("リポジトリ", "Repository")}
          <span className="choice"><FolderGit2 /><select aria-label={t("リポジトリ", "Repository")} value={repoId ?? ""}
            disabled={!config.repositories.length || busy} onChange={e => {
              const next = config.repositories.find(r => r.id === Number(e.target.value));
              if (!next) return;
              setRepo(next.id);
              setPath(next.files[0]);
              onRepository?.(next.id);
            }}>
            {config.repositories.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select><ChevronDown /></span>
        </label>
        <label>{t("ファイル", "File")}
          <span className="choice"><FileCode2 /><select aria-label={t("ファイル", "File")} value={path ?? ""}
            title={path} disabled={!repo?.files.length || busy} onChange={e => setPath(e.target.value)}>
            {repo?.files.map(file => <option key={file} value={file}>{file}</option>)}
          </select><ChevronDown /></span>
        </label>
      </div>
      {repo && <small className="live-base" title={repo.sha}><GitBranch />{repo.branch} · {short(repo.sha)}</small>}
      {flowers && available && <small className="flowers-plan" aria-live="polite">{addition ?
        t("静的検査 2 件に加え、既知の実装に限り加算試験 2 件を行います。",
          "Two static checks, plus two addition tests for recognized implementations only.") :
        t("静的検査 2 件を行います。リポジトリのコードは実行しません。",
          "Two static checks. No repository code will run.")}</small>}
    </>}
    {!available && <p role="alert">{t("このファイルは現在選択できません。リポジトリと起動設定を確認してください。",
      "This file is unavailable. Check the repository and server settings.")}</p>}
    <div className="composer">
      <textarea rows={run ? 2 : 4} dir="auto" maxLength={1000} value={text}
        aria-label={run ? t("追加指示", "Follow-up instructions") : t("依頼内容", "Task instructions")}
        placeholder={run ? t("新しい修正の指示を入力…", "Describe the next edit…") :
          t("このファイルをどう修正しますか？", "What should change in this file?")}
        onChange={e => setText(e.target.value)} />
      <div className="controls">
        <label className="choice"><Terminal /><select aria-label={t("ハーネス", "Harness")} value={model}
          disabled={!config.models.length || busy} onChange={e => setModel(config.models.find(m => m === e.target.value) ?? "")}>
          {!model && <option value="" disabled>{t("モデルを選択", "Select model")}</option>}
          {config.models.map(m => <option key={m} value={m}>{harnesses[m]}</option>)}
        </select><ChevronDown /></label>
        <button className="primary" type="submit" aria-label={name} aria-describedby={caution}
          disabled={!model || busy || !available || !text.trim()}>
          {kiro ? t("Kiro に送信して実行", "Send to Kiro and run") : name}<ArrowUp />
        </button>
      </div>
    </div>
    <small id={caution} className="live-caution" aria-live="polite">
      {config.persistent && <span>{t("指示、差分、検査結果、承認記録は flowers の PostgreSQL に保存されます。",
        "Instructions, diffs, checks and approval records are saved in PostgreSQL on flowers.")}</span>}
      {kiro && <strong>{parentSha ? t("前回の変更を含むファイル全文と指示を Kiro に送信します。",
        "Kiro receives your instructions and the full file, including the previous edit. ") :
        t("公開ファイルの全文と指示を Kiro に送信します。",
          "Kiro receives your instructions and the entire public file. ")}
        {t("計画後に編集と確認を繰り返します。1 回の実行は 240 秒以内、最大 10 回の呼び出しです。毎回、権限とクレジット残高を確認し、クレジットを消費します。",
          "Each run allows up to 10 model calls in 240 seconds for planning, editing and verification. Iris checks access and available credits before each call. Each call uses credits.")}</strong>}
      {flowers && run && <span>{t("flowers の編集用 Sandbox にファイルと置換内容を渡し、別の Sandbox で検査します。Sandbox に認証情報は渡しません。",
        "One flowers Sandbox receives the file and replacement. Another checks the edit. Neither receives credentials.")}</span>}
      {model === "ollama" && (flowers ? t("管理端末で Ollama を 1 回呼び出します。", "The management host calls Ollama once. ") :
        t("ローカルの Ollama を 1 回呼び出します。", "Ollama runs once locally. "))}
      {t("秘密情報は入力しないでください。モデルは自動で切り替わりません。",
        "Do not enter secrets. Models never switch automatically.")}
    </small>
  </form>;
}

export function LiveHelp({ flowers, persistent, allowDraftPR }: { flowers: boolean; persistent?: boolean; allowDraftPR?: boolean }) {
  const { t } = useLocale();
  return <>
    {flowers ? <>
      <p>{flowersNotice(t)}</p>
      <p>{t("通常は静的検査 2 件を行います。murasame29/iris の fixtures/add/add.js で既知の実装に一致する場合だけ、加算試験 2 件を追加します。リポジトリ全体のテストは実行しません。",
        "Iris runs two static checks. Only recognized implementations of fixtures/add/add.js in murasame29/iris also get two addition tests. The full repository test suite does not run.")}</p>
    </> : <p>{t("GitHub の公開リポジトリから選んだファイルを、指定したモデルで編集します。確認するのは静的検査と差分だけです。リポジトリのコードやテストは実行しません。",
      "The selected model edits one file from a public GitHub repository. Iris shows the diff and static checks only. It does not run the repository’s code or tests.")}</p>}
    <p>{t("Ollama はローカルで 1 回だけ実行します。Kiro CLI は公開ファイルの全文と指示を受け取り、完了条件を整理して編集と確認を繰り返します。1 回の実行は 240 秒以内で、計画と確認を含め最大 10 回呼び出します。毎回、権限とクレジット残高を確認し、クレジットを消費します。秘密情報は入力しないでください。モデルは自動で切り替わりません。",
      "Ollama runs once locally. Kiro CLI receives the entire public file and your instructions, sets acceptance criteria, then repeats editing and verification. Each run allows up to 10 calls in 240 seconds, including planning and verification. Each call checks access and the credit balance before using credits. Do not enter secrets. Models never switch automatically.")}</p>
    <p>{t("追加指示は各タスクの最新の実行から送れます。最新の変更が検査に合格し、まだ承認されていなければ、既定でその変更を引き継ぎます。元のファイルからやり直すこともできます。引き継いだ変更はモデルに送るファイルに含まれます。",
      "Send follow-ups from the latest run of a task. If the latest edit passed its checks and is still unapproved, the follow-up builds on it by default. You can also restart from the original file. The selected model receives the file with any edits you carry forward.")}</p>
    {allowDraftPR ? <p>{t("「Iris で承認」は記録だけを保存します。「GitHub に提出…」では、確認後に本人の権限で新規ブランチを公開し、Draft PR を作成します。どちらか一方を選べます。提出結果は flowers に残ります。",
      "Approve in Iris saves the review. Publish to GitHub opens a separate confirmation to push a new branch and create a draft PR as you. Choose one action per run. Publication results are saved on flowers.")}</p> :
      persistent ? <p>{t("指示、差分、検査結果、承認記録は flowers に残ります。再起動後は同じ利用者とリポジトリ、ブランチ、ベース SHA で成功した直近 20 件を閲覧できます。GitHub への書き込みはありません。",
      "Instructions, diffs, checks and approvals persist on flowers. On restart you can view the last 20 successful runs for the same user, repository, branch and base SHA. Nothing is written to GitHub.")}</p> :
    <p>{t("下書きと承認はローカルのみで、GitHub への書き込みや PR の作成はありません。書き込み権限がない場合は、差分の確認と下書きのコピーができますが、承認はできません。",
      "Drafts and approvals stay local. Iris never pushes changes or opens a pull request on GitHub. Without write access you can review the diff and copy the draft, but cannot approve it.")}</p>}
  </>;
}
